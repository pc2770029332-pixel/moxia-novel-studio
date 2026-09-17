#!/usr/bin/env python3
"""生成墨匣安卓 App 的图标与启动画面（纯标准库，复用 make_icons.py 的画法）。

用法： python3 tools/make_android_icons.py
输出： ../../android/app/src/main/res/mipmap-*/  和  drawable*/splash.png

为什么要单独生成、而不是拿 icon-512.png 缩放：
  拉伸缩放会糊。这里**按目标尺寸重新渲染**，每个密度都是原生清晰度。

图标三种：
  ic_launcher.png            —— 安卓 7.x 及更早用的方形图标（圆角方块 + 满背景）
  ic_launcher_round.png      —— 安卓 7.1 的圆形图标（正圆 + 满背景）
  ic_launcher_foreground.png —— 安卓 8.0+ 的 adaptive icon 前景层，
                                **必须透明底**（背景由 <background> 那一层单独给）

启动画面：Capacitor 模板默认给的是「白底 + 蓝色 Capacitor logo」，
  跟墨匣毫无关系，每次打开都会闪一下。这里换成「品牌底色 + 墨匣图标」。
  ⚠️ 目录名的限定符顺序不能乱：`drawable-port-night-hdpi`（方向在 night 之前、
     night 在密度之前）。写反了安卓不会报错，只会**默默忽略**，然后一直用白底那张。
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from make_icons import BG, PAGE, SS, in_rrect, render, write_png  # noqa: E402

# 传统图标尺寸（各密度）
LAUNCHER = [
    ("mdpi", 48),
    ("hdpi", 72),
    ("xhdpi", 96),
    ("xxhdpi", 144),
    ("xxxhdpi", 192),
]

# 通知栏小图标尺寸（24dp 各密度）。放 drawable-*，**不是** mipmap-*。
STAT_ICON = [
    ("mdpi", 24),
    ("hdpi", 36),
    ("xhdpi", 48),
    ("xxhdpi", 72),
    ("xxxhdpi", 96),
]

# 通知栏图标里图形的缩放。状态栏那一条很窄，留点边。
STAT_GLYPH = 0.72

# adaptive icon 前景层尺寸（= 传统图标的 2.25 倍，安卓规范）
FOREGROUND = [
    ("mdpi", 108),
    ("hdpi", 162),
    ("xhdpi", 216),
    ("xxhdpi", 324),
    ("xxxhdpi", 432),
]

# 前景层的图形缩放。adaptive icon 的可见区是中心 66dp 的圆（画布 108dp），
# 纸页对角线 = 108 * glyph_scale * 0.809，取 0.74 让对角线 ≈ 64.7dp，刚好塞进 66dp 安全区。
FOREGROUND_GLYPH = 0.74

# 启动画面尺寸（跟 Capacitor 模板给的清单一致，横竖各五档 + 一个兜底）
SPLASH = [
    ("drawable", 480, 320),
    ("drawable-port-mdpi", 320, 480),
    ("drawable-port-hdpi", 480, 800),
    ("drawable-port-xhdpi", 720, 1280),
    ("drawable-port-xxhdpi", 960, 1600),
    ("drawable-port-xxxhdpi", 1280, 1920),
    ("drawable-land-mdpi", 480, 320),
    ("drawable-land-hdpi", 800, 480),
    ("drawable-land-xhdpi", 1280, 720),
    ("drawable-land-xxhdpi", 1600, 960),
    ("drawable-land-xxxhdpi", 1920, 1280),
]

# 启动画面的底色。白天用纸白（跟 App 浅色主题、PWA manifest 一致），
# 夜间用 App 深色主题的底色，免得深色模式下先闪一下白屏。
SPLASH_BG_DAY = PAGE              # #F7F6F3 纸白
SPLASH_BG_NIGHT = (20, 20, 18)    # #141412 跟 App 深色主题一致

# 图标占短边的比例。启动画面上的 logo 不宜太大。
SPLASH_ICON_FRAC = 0.34


def render_stat_icon(size: int) -> bytes:
    """状态栏/通知栏小图标：**纯白剪影 + 透明底**。

    规矩（不按这个做出来会很难看）：
      · 通知栏图标必须是「白色不透明区 = 可见部分」，系统自己按状态栏颜色上色。
        所以**不能**放彩色图标。
      · **不能带背景**——带背景的话整块会被涂成一个实心方块。
      · 图形只留一个圆角纸页，**不画那三行字**：24dp 上每行不到 1 像素，只会糊成一团。
    """
    big = size * SS
    unit = big / 100.0
    gw = unit * 52 * STAT_GLYPH
    gh = unit * 62 * STAT_GLYPH
    x0 = (big - gw) / 2
    y0 = (big - gh) / 2
    page = (x0, y0, x0 + gw, y0 + gh, gw * 0.11)

    rows = []
    for y in range(big):
        row = bytearray()
        for x in range(big):
            if in_rrect(x + 0.5, y + 0.5, *page):
                row += b"\xff\xff\xff\xff"
            else:
                row += b"\x00\x00\x00\x00"
        rows.append(row)

    out = bytearray()
    for y in range(size):
        for x in range(size):
            alpha = 0
            for dy in range(SS):
                row = rows[y * SS + dy]
                base = (x * SS) * 4
                for dx in range(SS):
                    alpha += row[base + dx * 4 + 3]
            total = SS * SS
            if alpha == 0:
                out += b"\x00\x00\x00\x00"
            else:
                out += bytes((255, 255, 255, alpha // total))
    return bytes(out)


def render_splash(w: int, h: int, bg: tuple, icon: bytes, icon_size: int) -> bytes:
    """把方形图标居中贴到 w×h 的纯色底上。

    不逐像素遍历整张图（最大的 1920×1280 要跑 240 万次，太慢），
    而是**先拼一行、再按行复制**：图标带之外的行直接重复同一份 bytes。
    """
    bgpx = bytes(bg)
    bg_row = bgpx * w
    ox = (w - icon_size) // 2
    oy = (h - icon_size) // 2
    rows = []
    for y in range(h):
        if oy <= y < oy + icon_size:
            base = (y - oy) * icon_size * 4
            mid = bytearray()
            for x in range(icon_size):
                o = base + x * 4
                a = icon[o + 3]
                if a == 0:
                    mid += bgpx
                elif a == 255:
                    mid += bytes((icon[o], icon[o + 1], icon[o + 2]))
                else:
                    k = a / 255.0
                    mid += bytes(
                        (
                            int(icon[o] * k + bg[0] * (1 - k)),
                            int(icon[o + 1] * k + bg[1] * (1 - k)),
                            int(icon[o + 2] * k + bg[2] * (1 - k)),
                        )
                    )
            rows.append(bgpx * ox + bytes(mid) + bgpx * (w - ox - icon_size))
        else:
            rows.append(bg_row)
    return b"".join(rows)


def main() -> None:
    here = os.path.dirname(os.path.abspath(__file__))
    res = os.path.normpath(os.path.join(here, "..", "..", "android", "app", "src", "main", "res"))
    if not os.path.isdir(res):
        raise SystemExit(f"没找到安卓资源目录：{res}\n先跑 npx cap add android 生成 android 工程。")

    # ---------- 图标 ----------
    jobs = []
    for density, size in LAUNCHER:
        jobs.append(
            (f"mipmap-{density}", "ic_launcher.png", size, dict(rounded=True, glyph_scale=1.0))
        )
        jobs.append(
            (
                f"mipmap-{density}",
                "ic_launcher_round.png",
                size,
                # radius_ratio=0.5 → 正圆
                dict(rounded=True, glyph_scale=1.0, radius_ratio=0.5),
            )
        )
    for density, size in FOREGROUND:
        jobs.append(
            (
                f"mipmap-{density}",
                "ic_launcher_foreground.png",
                size,
                # 透明底：背景交给 adaptive icon 的 <background> 层
                dict(rounded=False, glyph_scale=FOREGROUND_GLYPH, draw_bg=False),
            )
        )

    for folder, name, size, kwargs in jobs:
        out_dir = os.path.join(res, folder)
        os.makedirs(out_dir, exist_ok=True)
        path = os.path.join(out_dir, name)
        write_png(path, size, size, render(size, **kwargs))
        print(f"  {folder}/{name}  {size}x{size}  {os.path.getsize(path)} 字节")

    # ---------- 通知栏小图标（前台服务要用）----------
    # ⚠️ 文件名必须和 `foregroundService.ts` 里的 SMALL_ICON 一致（不含扩展名）。
    for density, size in STAT_ICON:
        out_dir = os.path.join(res, f"drawable-{density}")
        os.makedirs(out_dir, exist_ok=True)
        path = os.path.join(out_dir, "ic_stat_moxia.png")
        write_png(path, size, size, render_stat_icon(size))
        print(f"  drawable-{density}/ic_stat_moxia.png  {size}x{size}  {os.path.getsize(path)} 字节")

    # ---------- 启动画面 ----------
    # 同一个图标尺寸只渲染一次（白天/夜间共用），省掉重复计算
    icon_cache: dict[int, bytes] = {}

    def icon_of(size: int) -> bytes:
        if size not in icon_cache:
            icon_cache[size] = render(size, rounded=True, glyph_scale=1.0)
        return icon_cache[size]

    made = 0
    for variant, bg in (("", SPLASH_BG_DAY), ("-night", SPLASH_BG_NIGHT)):
        for folder, w, h in SPLASH:
            # 限定符顺序：方向 → night → 密度
            if variant:
                if folder == "drawable":
                    target = "drawable-night"
                else:
                    head, _, tail = folder.rpartition("-")
                    target = f"{head}-night-{tail}"
            else:
                target = folder
            size = int(min(w, h) * SPLASH_ICON_FRAC)
            out_dir = os.path.join(res, target)
            os.makedirs(out_dir, exist_ok=True)
            path = os.path.join(out_dir, "splash.png")
            write_png(path, w, h, render_splash(w, h, bg, icon_of(size), size))
            made += 1
    print(f"\n  启动画面 {made} 个（白天 {len(SPLASH)} + 夜间 {len(SPLASH)}）")
    print(f"  通知栏小图标 {len(STAT_ICON)} 个（ic_stat_moxia）")
    print(f"\n共 {len(jobs)} 个图标 + {made} 张启动图 + {len(STAT_ICON)} 个通知图标，已写入 {res}")


if __name__ == "__main__":
    main()
