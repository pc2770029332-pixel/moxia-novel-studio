# skills/ —— 写作纪律层

给国内模型补"手艺"，不补"知识"。做法是**按环节只挂该环节用得上的 2-3 个文件**，
而不是把几十条规则拼成一段超长 system —— 规则一多就互相稀释，弱模型只记住最后一段。

## 一、按环节挂载（`src/skill_router.py` 的 ROUTES）

| 环节 | 挂载文件 | 预算 | 解决什么问题 |
|---|---|---:|---|
| 背景设定 | `world/rule_system.md` | 1400 | 力量/规则没代价、没上限，写到 30 章必崩 |
| 卷规划 | `structure/volume_beats.md` | 1600 | 卷=章节合集、没有处境变化、阶段不递进 |
| 章节细纲 | `structure/scene_beats.md`<br>`structure/chapter_ending.md` | 2400 | 细纲写成了正文（形容词/心理），章末没钩子 |
| 主笔写作 | `prose/anti_ai_voice.md`<br>`prose/dialogue.md`<br>+ 本书风格卡 | 4200 + 900 | AI 腔、情绪直报、对话像念设定 |
| 润色修改 | 上面三个 + `structure/chapter_ending.md` | 4200 + 900 | 润色越改越长、章末总结句、钩子被抹平 |
| 连续性记忆 / 归档 | 不挂 | — | 这两步是结构化抽取，加纪律纯属浪费上下文 |

注入位置是 **system 末尾**（不是 user）：模型对末尾指令服从度最高，纪律必须是最后说的话。
`skills/style/style_card.md` 只是模板与蒸馏方法；**真正的卡是每本书目录下的 `style-card.md`**，
引擎读到才注入，没有就跳过。

## 二、开关与调参

```bash
# 全局关掉纪律层（A/B 对照用），不用改代码
NOVELFORGE_SKILLS=0 python -m src.run

# 换 skills 目录
NOVELFORGE_SKILLS_DIR=/path/to/skills python -m src.run
```

代码里的可调项（`src/skill_router.py`）：

- `ROUTES`：哪个环节挂哪些文件、预算多少字。
- `STYLE_STEPS` / `STYLE_BUDGET`：风格卡注入哪几步、多少字。
- `BANNED_PER_1K_MAX`（2.0）、`AVG_LEN_MAX`（34）、`SHORT_RATIO_MIN`（0.10）、
  `DIALOGUE_RATIO_MIN`（0.08）、`TAIL_MAX_CHARS`（30）：体检阈值。
- `_BANNED`：AI 腔的正则清单。加一条就多一个可统计特征，别加语义判断不了的东西。

skill 文件是**热加载**的（按 mtime 缓存）：改完下一章生效，重启都不用。文件缺失或读失败
一律降级为"只用原提示词"，纪律层挂了不能把整章生成拖死。

## 三、和提示词面板的关系

`prompts.json` 管的是"这个环节说什么"（业务提示词，可在网页里改、会持久化）；
skills 管的是"这个环节怎么写"（纪律，是文件，不进 prompts.json）。

两者在作品目录的 `prompts-<指纹>.md` 快照里**合并呈现**（快照记的是实际生效的 system），
所以事后翻"这一章到底用了哪版口径"，一处就能看全。每章回执 `receipts/NNN.json` 里另有
`skills` 字段，记这一章挂了哪些文件、各多少字 —— 用来回答"为什么后半本文风变了"。

## 四、A/B 与验收（别靠感觉）

```bash
# 逐章体检（只读，不写文件）
python tools/skill_lint.py --project data/小说创作/旧稿

# 两组对照：A=没挂 skill，B=挂了的
python tools/skill_lint.py --compare data/小说创作/旧稿 data/小说创作/新稿

# 只体检一段文本
python tools/skill_lint.py --file draft.md
```

判断口径（写死在这里，避免每次换标准）：

- **AI 腔密度** ≤ 2/千字（`banned_per_1k`）
- **平均句长** 10–34 字；**短句（≤8 字）占比** ≥ 10%
- **对话占比** ≥ 8%
- **章末最后一句**不是总结/顿悟；长度 ≤ 30 字

这四条过了才算"纪律层起作用了"；单看一两章"好像顺了"不算。

引擎在每章润色后自动跑一次体检，命中就发 warn 事件并在 `receipts/NNN-lint.json` 留档。
**只提示、不改稿、不阻断**：稿子已经写完，拦下来等于白花一次钱。

## 五、加一个新 skill 的四条规矩

1. 一个文件只管一件事，标题写清"这一条解决什么病"。
2. 每条规则必须是**可判定**的：能指出哪句话违反了。写"文笔要细腻"等于没写。
3. 每条硬规则配一条 ❌ 反例 → ✅ 改法。模型学例子比学形容词快。
4. 结尾给自检清单（3–6 条），让模型自己过一遍；这比在开头强调十遍"务必"有效。

加完在 `ROUTES` 里挂上，跑 `python tools/test_skills.py` 确认预算没被撑爆。