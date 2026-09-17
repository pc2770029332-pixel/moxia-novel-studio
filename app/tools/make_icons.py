#!/usr/bin/env python3
"""生成墨匣的主屏图标（纯标准库，不依赖 Pillow）。

用法： python3 tools/make_icons.py
输出： public/icons/*.png
"""

from __future__ import annotations

import os
import struct
import zlib

BG = (107, 79, 58)      # 墨棕
PAGE = (247, 246, 243)  # 纸白
LINE = (168, 138, 108)  # 淡墨

SS = 4  # 超采样倍数，用来做抗锯齿


def in_rrect(px: float, py: float, x0: float, y0: float, x1: float, y1: float, r: float) -> bool:
    if px < x0 or px > x1 or py < y0 or py > y1:
        return False
    cx = min(max(px, x0 + r), x1 - r)
    cy = min(max(py, y0 + r), y1 - r)
    dx = px - cx
    dy = py - cy
    return dx * dx + dy * dy <= r * r


def render(
    size: int,
    rounded: bool,
    glyph_scale: float,
    radius_ratio: float = 0.22,
    draw_bg: bool = True,
) -> bytes:
    """返回 RGBA 像素数据（已降采样）。

    radius_ratio —— 背景圆角半径占边长的比例，0.22 是常规圆角方块，0.5 就是正圆。
    draw_bg      —— False 表示**不画背景**，只留纸页图形（透明底）。
                    安卓 adaptive icon 的 foreground 要的就是这个：
                    背景由 <background> 那一层单独提供，前景必须透明。
    """
    big = size * SS
    unit = big / 100.0  # 用百分比坐标，方便缩放

    # 背景
    if rounded:
        bg = (0.0, 0.0, big, big, unit * 100 * radius_ratio)
    else:
        bg = (0.0, 0.0, big, big, 0.0)

    # 纸页：默认占画布 52% x 62%，glyph_scale 用来给 maskable 图标留安全区
    pw = unit * 52 * glyph_scale
    ph = unit * 62 * glyph_scale
    px0 = (big - pw) / 2
    py0 = (big - ph) / 2
    page = (px0, py0, px0 + pw, py0 + ph, pw * 0.11)

    # 纸页上的三行字
    lines = []
    line_h = ph * 0.075
    left = px0 + pw * 0.17
    for index, (top_ratio, width_ratio) in enumerate(
        ((0.24, 0.66), (0.45, 0.66), (0.66, 0.42))
    ):
        ly = py0 + ph * top_ratio
        lines.append((left, ly, left + pw * width_ratio, ly + line_h, line_h / 2))

    rows = []
    for y in range(big):
        row = bytearray()
        for x in range(big):
            sx = x + 0.5
            sy = y + 0.5
            if draw_bg and not in_rrect(sx, sy, *bg):
                row += b"\x00\x00\x00\x00"
                continue
            color = BG if draw_bg else None
            if in_rrect(sx, sy, *page):
                color = PAGE
                for rect in lines:
                    if in_rrect(sx, sy, *rect):
                        color = LINE
                        break
            if color is None:
                row += b"\x00\x00\x00\x00"
            else:
                row += bytes((color[0], color[1], color[2], 255))
        rows.append(row)

    # 降采样（按 alpha 预乘，避免边缘发黑）
    out = bytearray()
    for y in range(size):
        for x in range(size):
            r = g = b = a = 0
            for dy in range(SS):
                row = rows[y * SS + dy]
                base = (x * SS) * 4
                for dx in range(SS):
                    offset = base + dx * 4
                    alpha = row[offset + 3]
                    r += row[offset] * alpha
                    g += row[offset + 1] * alpha
                    b += row[offset + 2] * alpha
                    a += alpha
            total = SS * SS
            if a == 0:
                out += b"\x00\x00\x00\x00"
            else:
                out += bytes((r // a, g // a, b // a, a // total))
    return bytes(out)


def write_png(path: str, width: int, height: int, pixels: bytes) -> None:
    """写一张 RGBA PNG。宽高分开传（启动画面是长方形的）。"""
    stride = width * 4
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        raw += pixels[y * stride : (y + 1) * stride]

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", header)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    with open(path, "wb") as handle:
        handle.write(png)


def main() -> None:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, "public", "icons")
    os.makedirs(out_dir, exist_ok=True)

    jobs = [
        ("icon-192.png", 192, True, 1.0),
        ("icon-512.png", 512, True, 1.0),
        ("icon-maskable-512.png", 512, False, 0.68),
        ("apple-touch-icon.png", 180, False, 0.86),
    ]
    for name, size, rounded, glyph_scale in jobs:
        path = os.path.join(out_dir, name)
        write_png(path, size, size, render(size, rounded, glyph_scale))
        print(f"生成 {name}  {size}x{size}  {os.path.getsize(path)} 字节")


if __name__ == "__main__":
    main()
