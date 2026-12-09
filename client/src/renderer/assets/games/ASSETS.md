# 小游戏美术与音效资产清单（ASSETS）

> 本文件位于 `ridgericetalk-win/src/renderer/assets/` 下，是 task-77「小游戏资产生产」的交付说明。
> **所有 SVG / WAV 均由本仓脚本本地生成，不依赖任何第三方素材包，可离线逐字节重跑**；许可全部落在 CC0 1.0 / SIL OFL 1.1 白名单内。
> 设计依据：根仓 `文档/设计/DES-20261030-小游戏UI与音效升级.md`（§3 视觉、§6 音效）；预览图在根仓 `文档/设计/资产候选/`。

---

## 1. 体积与许可总览

| 资产组 | 路径 | 文件数 | 体积 | 许可 | 是否需署名 | 生成脚本 |
| --- | --- | ---: | ---: | --- | --- | --- |
| 日麻牌面 | `games/riichi/*.svg` | 38 | 51,512 B（约 50.3 KB） | CC0 1.0（RidgeRiceTalk 自绘贡献） | 否（本项目自有） | `dev-scripts/test/gen_game_assets.py riichi` |
| 扑克牌面 | `games/poker/*.svg` | 55 | 114,961 B（约 112.3 KB） | CC0 1.0（自绘） | 否（本项目自有） | `dev-scripts/test/gen_game_assets.py poker` |
| 象棋/五子棋/飞行棋棋子 | `games/boards/{xiangqi,gomoku,ludo}/*.svg` | 20 | 19,662 B（约 19.2 KB） | CC0 1.0（自绘） | 否（本项目自有） | `dev-scripts/test/gen_game_assets.py boards` |
| 国际象棋棋子 | `games/boards/chess/*.svg` | 12 | 9,226 B（约 9.0 KB） | CC0 1.0（自绘） | 否（本项目自有） | `dev-scripts/test/gen_game_assets.py chess` |
| 字体子集 | `fonts/LXGWWenKai-Regular.rrt-subset.woff2` + `fonts/OFL-LXGWWenKai-Regular.rrt-subset.txt` | 2 | 168,380 B + 5,171 B | SIL OFL 1.1（含 Reserved Font Name 附加许可，见 §7） | **是**：保留版权与 OFL 全文（已随包携带） | `dev-scripts/test/gen_game_font.py` + `fonts/` 内 OFL 原文 |
| 音效 | `sounds/games/**/*.wav` + `sounds/games/manifest.json` | 40（39 WAV + 1 manifest） | 223,058 B（约 217.8 KB） | CC0 1.0（脚本合成，零采样素材） | 否（本项目自有） | `dev-scripts/test/gen_minigame_sfx.py` |

**合计：约 592.0 KB（578.1 KiB），168 个文件**（125 张游戏 SVG + `ASSETS.md` + 2 个字体文件 + 39 个 WAV + `manifest.json`）。
> 口径说明：**文件数 168 含本文件 `ASSETS.md` 自身；字节数 591,970 B 不含它**（本文件约 27 KB，以 `ls -l` 实测为准），两者差一个说明文件，复算时别对不上。
> 其中三块可分别复算：`games/**/*.svg` 195,361 B + `sounds/games` 223,058 B + `fonts` 173,551 B = 591,970 B。
> 许可自查口径：逐文件检查 `src/renderer/assets` 下 `*.svg` 的文本来源说明；**任何第三方棋子来源关键词或 CC 署名关键词命中 `.svg` 即视为违规**（说明残留旧素材或描摹来源），期望 0 命中。
预算对照：单 SVG < 6 KB（实测最大 4,007 B `poker/5C.svg`）、日麻单一分组 < 60 KB（实测 51.5 KB）、单 WAV ≤ 40 KB（实测最大 12,844 B）、WAV 合计 ≤ 250 KB（实测 213,684 B）、字体 ≤ 600 KB（实测 168,380 B）——**全部达标**。

**许可结论**：本批资产零第三方版权素材（无雀魂/手机斗地主/FluffyStuff/Kenney 成品），因此**不产生任何署名义务之外的许可风险**；唯一需要随包保留的是 LXGW WenKai 的 OFL 文本（已在 `fonts/` 内，且各 SVG 内嵌字形轮廓、运行时不加载字体文件）。

**BGM**：用户已拍板**不做 BGM**，本目录不含也不会生成任何背景音乐；`sounds/games/ui/*.wav` 仅为界面音效。

---

## 2. 日麻牌面（`games/riichi/`，38 个）

- 风格：雀魂式明快扁平矢量，象牙渐变牌体 + 粗描边，萬=「数字+漢字」、筒=圆点排布、索=竹节、風牌/三元牌粗描边大字；赤宝牌用**粉底 + 红字/红点**双通道区分；牌背为青绿斜纹 + 菱形徽记（与扑克牌背的深蓝斜纹明确区分）。
- 规格：统一 `viewBox="0 0 60 80"`，牌体内缩 2px 留外阴影/选中上浮余量；单文件 1.7–3.6 KB；三档尺寸（手牌 58×77 / 副露 44×59 / 牌河 34×45）及 28px 极小幅实测可辨（见 `preview-riichi.png` 第 ④ 区）。
- 小尺寸策略：8索/9索/發/中/白在 28px 档已通过「加粗点/竹节/大字」保证可辨，**暂不生成 `*.small.svg` 变体**（避免突破 60 KB 组预算）；若后续真机 125% DPI 下仍需加强，按 Lead 批复的方案追加 `*.small.svg`，原名不动。

| 牌码 | 文件 | 牌名 | 尺寸 |
| --- | --- | --- | --- |
| 1m–9m | `1m.svg` … `9m.svg` | 一萬–九萬 | 60×80 |
| 0m | `0m.svg` | 赤五萬 | 60×80 |
| 1p–9p | `1p.svg` … `9p.svg` | 一筒–九筒 | 60×80 |
| 0p | `0p.svg` | 赤五筒 | 60×80 |
| 1s–9s | `1s.svg` … `9s.svg` | 一索–九索 | 60×80 |
| 0s | `0s.svg` | 赤五索 | 60×80 |
| 1z | `1z.svg` | 東 | 60×80 |
| 2z | `2z.svg` | 南 | 60×80 |
| 3z | `3z.svg` | 西 | 60×80 |
| 4z | `4z.svg` | 北 | 60×80 |
| 5z | `5z.svg` | 白（空白牌面 + 牌框，无字形） | 60×80 |
| 6z | `6z.svg` | 發（绿） | 60×80 |
| 7z | `7z.svg` | 中（红） | 60×80 |
| — | `back.svg` | 牌背 | 60×80 |

> 牌码与服务端 `ridgericetalk/server/features/minigames/riichi/core` 完全一致：`1m–9m`/`1p–9p`/`1s–9s`/`1z–7z`（東南西北白發中）/赤宝 `0m 0p 0s`。**三元牌顺序 5z=白、6z=發、7z=中，已逐一核对，未反。**

---

## 3. 扑克牌（`games/poker/`，55 个）

- 规格：统一 `viewBox="0 0 60 84"`，圆角牌体 + 白内衬；数字牌 A/2–10 走标准点位（含 10 的 5×2 点位），J/Q/K 大字 + 花色 + 细内框，大小王「大/小 + 王 + 菱形装饰」，牌背深蓝斜纹。
- **四色语义（色盲友好）**：`S` 黑桃 `#1f2326`、`H` 红桃 `#c0392b`、`D` 方块 `#2e6fb5`、`C` 梅花 `#1c7a45`；红黑不靠颜色单通道区分（四色 + 角标点数本身）。
- 三档尺寸不糊：出牌区 54×76 / 手牌 48×67 / 底牌与缩略 36×50 / 极小 28×39，全部矢量，无位图、无 `srcset`。

**命名规则（一次定死，组件侧按名取图，勿改）**：`<点数><花色>.svg`

- 点数：`A` `2` `3` `4` `5` `6` `7` `8` `9` `10` `J` `Q` `K`（`10` 为两字符，无前导零）
- 花色：`S`=黑桃 `H`=红桃 `D`=方块 `C`=梅花（大写）
- 52 张全名：`AS 2S 3S 4S 5S 6S 7S 8S 9S 10S JS QS KS` / `AH 2H … KH` / `AD 2D … KD` / `AC 2C … KC`
- 大小王：`red-joker.svg`（大王）、`black-joker.svg`（小王）；牌背：`back.svg`

> **文件数说明**：52 张 + 2 王 + 1 牌背 = **55 个**。口头「54 张」指 52+2 王（不含牌背），交付以本文件为准。

---

## 4. 棋子（`games/boards/`，32 个）

| 目录 | 文件 | 数量 | 说明 |
| --- | --- | ---: | --- |
| `boards/xiangqi/` | `red-{jiang,shi,xiang,ju,ma,pao,bing}.svg`、`black-{jiang,shi,xiang,ju,ma,pao,bing}.svg` | 14 | 64×64；字面 帥仕相俥傌炮兵 / 將士象車馬砲卒；象牙径向底 + 双环，红 `#b3271c`、黑 `#20272b`。**按角色去重**：盘中 32 子复用这 14 个文件 |
| `boards/gomoku/` | `black.svg`、`white.svg` | 2 | 48×48；径向球 + 高光，压线居中由组件定位 |
| `boards/ludo/` | `red.svg`、`blue.svg`、`green.svg`、`yellow.svg` | 4 | 48×48；色圆 + 白色纸飞机，28/40/56px 三档 |
| `boards/chess/` | `{w,b}-{k,q,r,b,n,p}.svg` | 12 | 64×64；**国际象棋**（task-91 新增）。白 `#fffdf6→#e2d4b6` + 深棕描边 `#5f5140`；黑 `#3d454d→#14181c` + 米色描边 `#d3c8b4`；王=十字冠、后=尖冠、车=城垛、象=尖帽+十字、马=侧面马头（右向，耳/鬃/鼻）、兵=圆头。原创几何剪影（CC0），**未描摹任何第三方棋子或商业素材** |

> 棋盘线、九宫、楚河汉界、五子棋网格、飞行棋路线、国际象棋 8×8 格**由组件层 CSS/SVG 绘制**，资源只含棋子本体，便于主题换色与缩放。
> **旧素材已移除**：`assets/pieces/chess/*.svg`（第三方署名棋子，12 个）与署名说明文件已由 task-81 删除；组件统一改用本批 `boards/chess/` 自绘 SVG，仓库内不再保留旧目录。国际象棋 12 子角色一一对应（`w/b` + `k/q/r/b/n/p`）。

**国际象棋风格基线（Lead 2026-10-30 批准，附三条约束）**：
1. **24px 档可辨标准**：王冠锯齿、马耳/鬃在 24px 渲染下须 ≥2px 可见，禁止糊成团块。几何核对（64 单位 ×0.375）：王冠内外峰高差 7.4 单位 → 2.8px、马耳三角高 5.8 单位 → 2.2px、**鬃毛做成 3 段轮廓锯齿（每段宽约 6 单位 → 2.25px，不是细线，保证缩到 24px 仍成锯齿而非糊块）**、后冠珠直径 5.6 单位 → 2.1px，均达标；实测图见 `文档/设计/资产候选/check-chess-24px.png`（195,771 B：24px 原始渲染 + 8× 像素放大 + 深浅木色底对比）与 `preview-chess.png`（200,297 B）。
2. **透明底 + 轻投影**：SVG 无背景矩形（棋盘底色由组件 CSS 决定）；自带 `<ellipse fill-opacity=".3">` 投影，深色格（`#7d5c33` 侧）与浅色格（`#dfcda6` 侧）都要验，不能只验一边。棋盘木纹**只用 CSS 渐变/纹理**，不引位图。
3. **只交付静态棋子**：选中环、可走点、可吃/将军/最后一步高亮等**状态样式由 client-review 用组件 token 实现**，不要画进 SVG（可选仅允许 hover 微光，由组件用 CSS filter 加）。

---

## 5. 音效（`sounds/games/`，39 WAV + manifest）

### 5.1 规格

- 统一 **16 kHz / 16-bit / mono**，峰值归一化 **−3.0 dBFS**（0.708），无削波、无 DC 偏移；时长 28–400 ms（均值约 170 ms）。
- 单文件最大 12,844 B（`riichi/riichi.wav`），合计 **213,684 B**。
- 脚本二次运行**字节级幂等**（生成结果 sha256 前缀 `a4ce327b362b799a`，可安全重跑）。
- **采样率取舍（为何不是 44.1 kHz）**：硬预算 250 KB 下，44.1 kHz 只能给平均约 73 ms/音，尾音（击掌、和了、炸弹）会被硬切；16 kHz 让平均时长翻倍到约 137 ms 且 SFX 主体频带 < 4 kHz，听感损失极小；`decodeAudioData` 对不同采样率混用无兼容问题。**统一 16 kHz，不做混合采样。**
- 播放侧（组件层，本批不改代码）：建议 `AudioContext` 预解码 + 并发池，事件到发声延迟预算 < 50 ms；分组音量与静音沿用现有 `eventSounds` 的 localStorage 前缀 `rrt.eventSounds.` 体系扩展。

### 5.2 事件 → 文件 → 触发时机

| 事件 | 文件 | 分组 | 建议音量 | 时长 | 触发时机 |
| --- | --- | --- | ---: | ---: | --- |
| `riichi.deal` | `riichi/deal.wav` | table | 70 | 275 ms | 配牌完成、四家手牌落位的瞬间 |
| `riichi.draw` | `riichi/draw.wav` | table | 55 | 40 ms | 自家摸牌入手 |
| `riichi.discard` | `riichi/discard.wav` | table | 70 | 100 ms | 任意玩家舍牌落桌 |
| `riichi.call` | `riichi/call.wav` | voice | 85 | 210 ms | 鸣牌成功（吃/碰/杠，含「碰！」短促提示） |
| `riichi.riichi` | `riichi/riichi.wav` | voice | 90 | 400 ms | 宣言立直（舍牌横置 + 千点棒放下） |
| `riichi.riichi-stick` | `riichi/riichi-stick.wav` | table | 60 | 75 ms | 立直棒落桌 |
| `riichi.win` | `riichi/win.wav` | result | 95 | 395 ms | 自摸和了（牌型确认后、结算前） |
| `riichi.ron` | `riichi/ron.wav` | result | 85 | 330 ms | 荣和、放铳者亮牌 |
| `riichi.draw-game` | `riichi/draw-game.wav` | result | 60 | 200 ms | 流局（荒牌/九种九牌/四风连打） |
| `riichi.score` | `riichi/score.wav` | ui | 40 | 100 ms | 点数结算滚动（默认关闭，避免长音干扰） |
| `riichi.warn` | `riichi/warn.wav` | voice | 65 | 55 ms | 非法操作 / 振听提示 |
| `riichi.turn` | `riichi/turn.wav` | voice | 70 | 170 ms | 轮到自己手番开始 |
| `ddz.deal` | `doudizhu/deal.wav` | table | 70 | 200 ms | 发牌完成（17/17/17 + 3 底牌） |
| `ddz.bid` | `doudizhu/bid.wav` | ui | 55 | 60 ms | 叫地主/抢地主操作确认 |
| `ddz.landlord` | `doudizhu/landlord.wav` | voice | 85 | 270 ms | 地主确定 + 底牌翻开并入 |
| `ddz.play-single` | `doudizhu/play-single.wav` | table | 65 | 60 ms | 单张出牌 |
| `ddz.play-pair` | `doudizhu/play-pair.wav` | table | 70 | 130 ms | 对子出牌 |
| `ddz.play-straight` | `doudizhu/play-straight.wav` | table | 75 | 160 ms | 顺子/连对/飞机等长牌型 |
| `ddz.play-bomb` | `doudizhu/play-bomb.wav` | result | 95 | 220 ms | 炸弹 / 王炸 |
| `ddz.pass` | `doudizhu/pass.wav` | ui | 45 | 120 ms | 不出 |
| `ddz.report` | `doudizhu/report.wav` | voice | 80 | 185 ms | 报单/报双（剩 1–2 张提示） |
| `ddz.multiplier` | `doudizhu/multiplier.wav` | result | 80 | 120 ms | 倍数变化（炸弹/春天/明牌） |
| `ddz.win` | `doudizhu/win.wav` | result | 95 | 386 ms | 胜利结算 |
| `ddz.lose` | `doudizhu/lose.wav` | result | 85 | 380 ms | 失败结算 |
| `ddz.tick` | `doudizhu/tick.wav` | voice | 50 | 45 ms | 倒计时最后 10 秒每秒 tick（音量随剩余秒数递减） |
| `xq.select` | `xiangqi/select.wav` | ui | 30 | 28 ms | 选中棋子（默认关闭） |
| `xq.hover` | `xiangqi/hover.wav` | ui | 25 | 50 ms | 悬停合法落点（默认关闭） |
| `xq.move` | `xiangqi/move.wav` | table | 75 | 100 ms | 走子落点确认 |
| `xq.capture` | `xiangqi/capture.wav` | table | 85 | 140 ms | 吃子 |
| `xq.check` | `xiangqi/check.wav` | voice | 90 | 235 ms | 将军 |
| `xq.checkmate` | `xiangqi/checkmate.wav` | result | 90 | 400 ms | 将死 / 困毙终局 |
| `xq.draw` | `xiangqi/draw.wav` | result | 60 | 240 ms | 和棋 / 长将判和 |
| `xq.illegal` | `xiangqi/illegal.wav` | ui | 45 | 110 ms | 非法走法被拒 |
| `xq.undo` | `xiangqi/undo.wav` | ui | 50 | 50 ms | 悔棋 |
| `xq.resign` | `xiangqi/resign.wav` | result | 70 | 200 ms | 认输 |
| `ui.click` | `ui/click.wav` | ui | 55 | 35 ms | 通用按钮点击（斗地主 `hint` 提示复用此音） |
| `ui.panel-open` | `ui/panel-open.wav` | ui | 50 | 90 ms | 面板展开 |
| `ui.panel-close` | `ui/panel-close.wav` | ui | 50 | 90 ms | 面板收起 |
| `ui.error` | `ui/error.wav` | ui | 60 | 170 ms | 通用错误提示 |

> 事件名与 `DES-20261030-小游戏UI与音效升级.md` §6.3 事件表一一对应；斗地主 `hint`（提示）不单独占用文件，映射到 `ui.click`。
>
> **⚠ 事件 key 与文件路径前缀不同，接代码时别混**（manifest 实测结构）：
> - manifest 嵌套路径是**全名**：`games.doudizhu.<event>` / `games.xiangqi.<event>` / `games.riichi.<event>` / `games.ui.<event>`（对象键为短事件名，如 `deal`、`play-bomb`）；
> - 每个事件对象的 `key` 字段是**带游戏前缀的复合 key**：`ddz.deal`、`ddz.play-bomb`、`xq.move`、`xq.select`、`riichi.deal`、`ui.click`（斗地主 `ddz.*`、象棋 `xq.*` 为缩写，日麻/UI 用全名）；
> - `file` 字段是**相对路径**：`doudizhu/deal.wav`、`xiangqi/move.wav`（路径前缀用全名）。
> 即：**遍历用 `games.<game>` 嵌套 + `event.key` 作为设置项 id，加载用 `event.file`**；不要用路径前缀反推 key，两者故意不同（key 短、路径可读）。

### 5.3 `manifest.json`（version 2）

- 顶层：`version` `generator` `sampleRate` `format` `channels` `bitsPerSample` `peakDbfs` `master`(80) `groups` `priority` `totalBytes` `games`
- `groups`：`ui` 60 / `table` 80 / `voice` 70 / `result` 90（默认音量百分比）
- `priority`：`result` 100 > `voice` 80 > `table` 60 > `ui` 30（并发池挤占时按此降级/丢弃）
- 每个事件：`{ key, file, group, volume, defaultOn, bytes, durationMs }`，组件侧可直接遍历生成设置项。

---

## 6. 预览图与自查

根仓 `文档/设计/资产候选/`：

| 文件 | 体积（PNG，实际以磁盘为准） | 内容 |
| --- | ---: | --- |
| `preview-riichi.png` / `.html` | 310,534 B | 手牌 14 张、赤宝 vs 普通 5、牌河 12 张、牌背 + 四档尺寸（含 28px 复杂牌） |
| `preview-poker.png` / `.html` | 325,061 B | 17 张手牌、四个 9 炸弹、底牌/牌背、大小王特写 + 四档尺寸 |
| `preview-boards.png` / `.html` | **462,919 B** | 象棋初始局面 32 子（14 文件复用）、五子棋五连、飞行棋 4 色 |
| `preview-chess.png` / `.html` | **200,297 B** | 国际象棋 12 子白/黑各 72/48/32/24px 四档 + 8×8 木纹棋盘实景（task-91） |
| `check-chess-24px.png` / `.html` | 195,771 B | 24px 档可读性实测：24px 原始渲染 + 8× 像素放大 + 深浅木色底对比（Lead 三条约束的验证图） |
| `preview-audio.html` | 11,454 B | 39 个音效逐个试听（manifest 内联，file:// 双击即可播放） |

> 预览图体积随重渲染变化，**以 `ls -l` 实测为准**；交付回报中的数字如与磁盘不一致一律以磁盘为准（本轮 `preview-boards.png` 曾误报 464,819 B，实际 462,919 B，已按实测更正）。

自查结论（dark 主题下目视）：牌面接触清晰、赤宝双通道可辨、四色扑克无歧义、象棋红黑字面区分明显、28px 极小档可读；亮色主题下牌面为浅色实体 + 深色描边，同样成立（桌面背景切浅毡即可，组件层负责）。

---

## 7. 字体与 OFL 附加许可（必须随包保留）

- 字体：**LXGW WenKai（霞鹜文楷）Regular**，来源 <https://github.com/lxgw/LxgwWenKai>，许可 **SIL Open Font License 1.1**。
- 用法：仅用于**把所需字形轮廓烘焙进 SVG**；`fonts/*.woff2` 是同一子集的 web font 交付物，供原型/预览页 `@font-face` 使用，**运行时游戏 SVG 不加载字体文件**。
- 子集：773 字符（ASCII 0x20–0x7E + 647 个 CJK，覆盖各游戏术语与牌面字），woff2 **168,380 B**；OFL 全文本地副本 `fonts/OFL-LXGWWenKai-Regular.rrt-subset.txt`（5,171 B）。
- **Reserved Font Name 附加许可原文**（`fonts/OFL-*.txt` 第 1 行，摘录）：

> Copyright 2021-2026 LXGW (https://github.com/lxgw/LxgwWenKai), with Reserved Font Name '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW'. **[ADDITIONAL PERMISSION]** The Reserved Font Names '霞鹜', '霞鶩', '落霞孤鹜', '落霞孤鶩' and 'LXGW' may continue to be used in Modified Versions recompiled from the Original Version, without modifications to the font source code; or in Modified Versions subsetted or converted to other formats (e.g., WOFF/WOFF2) solely for web font delivery, provided such Modified Versions are not made available as installable desktop fonts (e.g., on mainstream platforms like Google Fonts, or third-party non-commercial platforms recognized by the author @lxgw; other web font platforms please contact the author @lxgw for confirmation).

**结论**：本项目仅在应用内以 web font 方式打包子集、**未作为可安装桌面字体单独分发**，符合该附加许可，因此**保留原名 `LXGW WenKai` 不改名**；OFL 全文随 `fonts/` 一同入包，满足署名/许可保留义务。

---

## 8. 已评估但未采用的第三方素材

| 候选 | URL | 许可 | 实测体积 | 未采用原因 |
| --- | --- | --- | --- | --- |
| FluffyStuff/riichi-mahjong-tiles | <https://github.com/FluffyStuff/riichi-mahjong-tiles> | CC0 1.0（public domain，README + LICENSE.md 均声明） | 40 个 Inkscape 细描 SVG，仓库 813 KB，单文件中位数约 6 KB | 写实插画风与「雀魂式明快二次元」错配；单文件体积与 <6 KB 预算冲突。**许可本身合规，仅风格不符** |
| Kenney Playing Cards Pack | <https://kenney.nl/assets/playing-cards-pack> | CC0 | 270 文件 | 像素风，与手机端拟真绿呢桌面不搭；改为自绘矢量 |
| Kenney Casino Audio | <https://kenney.nl/assets/casino-audio> | CC0 | 50 文件 | 未采用成品采样，音效全部脚本合成；保留作为未来「洗牌/筹码」细节音备选 |
| lichess-org/chessground | <https://github.com/lichess-org/chessground> | GPL-3.0 | — | **许可不在白名单**，直接排除 |
| Noto Sans Symbols 2 | Google Fonts | OFL-1.1 | — | 仅作麻将 Unicode 兜底方案，最终未使用（改为烘培字形） |

> 原则：**只借鉴交互/信息层级/动效节奏，不复制任何商业产品（雀魂、手机斗地主等）的牌面、UI 图、音效**；本批全部资源为自绘或脚本合成。

---

## 9. 脚本与重跑

```bash
PY="C:/Users/32063/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe"
# 1) 生成全部矢量（纯 stdlib，无需 fontTools；可选 --svgo 压缩）
"$PY" dev-scripts/test/gen_game_assets.py riichi poker boards chess \
  --svgo "C:/Users/32063/AppData/Local/Temp/svgotool/node_modules/.bin/svgo.cmd"
# 注：--svgo 依赖 node 在 PATH 中（svgo.cmd 内部调 node）；报 "'node' 不是内部或外部命令" 时
#     先 export PATH="/c/Users/32063/infra/node-v24.10.0-win-x64:$PATH" 再重跑。
#     不传 --svgo 也可用，只是体积约为压缩后的 1.11 倍。
# 2) 生成 39 个音效 + manifest（纯 stdlib，带预算校验）
"$PY" dev-scripts/test/gen_minigame_sfx.py --check
# 3) 需要更新字形表时（一次性，依赖 fontTools，字体源不入库）
"$PY" dev-scripts/test/gen_game_glyphs.py --font <LXGWWenKai-Regular.ttf>
```

- **依赖情况（可离线重跑，无需第三方包）**：
  - `gen_minigame_sfx.py`：**纯标准库**（`argparse/json/math/random/struct/sys/wave/pathlib`），任何 Python 3.9+ 机器直接跑，不需要 `pip install`；
  - `gen_game_assets.py`：同样纯标准库（`json/os/sys/re/subprocess/tempfile/shutil`），字形轮廓读自已入库的 `dev-scripts/test/game_glyphs.json`，**不需要字体文件、不需要 fontTools**；`--svgo` 只是可选压缩步骤，不传则输出未压缩（体积约大 3–4 倍，仍可用）；
  - 只有「重新烘焙字形表」才需要 `fontTools + brotli`（一次性操作，产物 `game_glyphs.json` 已入库，日常重跑不需要）。
- **幂等校验（可复现口径）**：39 个 WAV 按相对路径字典序拼接后取 sha256，当前基线
  ```
  9bccd03c110b508fe34200523893de06b9336af14a5ae4a69f36ea2b4b83c4f4
  ```
  复现命令：
  ```bash
  cd ridgericetalk-win/src/renderer/assets/sounds/games
  python -c "import hashlib,glob;x=hashlib.sha256();[x.update(open(f,'rb').read()) for f in sorted(glob.glob('*/*.wav'))];print(x.hexdigest())"
  ```
  （此前记录的 `a4ce327b…` 来自早期重渲染前的一版文件且未注明算法，**已作废**，以本条为准。）矢量在 svgo 确定性压缩下亦稳定。
- `assets/games/` 为纯新增目录；本次未改动 `package.json`、`CHANGELOG.md`、`src/renderer/components/**`、`stores/**`、`App.tsx`、`shared/**`，不进入 1.9.2 冻结窗口的交叉范围。

---

## 10. 组件接入约定（供 task-78/79/80/81）

- 取图：`import tileUrl from "../assets/games/riichi/1m.svg"`（Vite 默认 `?url`，构建后带 hash）或 `new URL("../assets/games/riichi/1m.svg", import.meta.url).href`；**不要拼接运行时字符串路径**，否则打包后 hash 路径失效。
- 尺寸：SVG 内已有 `width/height`，组件侧用 CSS `width` 覆盖即可等比缩放；牌面比例 日麻 3:4、扑克 5:7、象棋/国际象棋/五子棋/飞行棋 1:1。
- 音效：读取 `sounds/games/manifest.json` 生成设置项；别在组件里硬编码音量，统一读 `rrt.eventSounds.*`；`defaultOn:false` 的 3 个（日麻 `score`、象棋 `select`/`hover`）默认关闭。
- 国际象棋接入（task-81 已完成）：`ChessLocalGame.tsx` 的 12 条 `new URL` 已指向 `games/boards/chess/{w,b}-{k,q,r,b,n,p}.svg`；旧 `assets/pieces/chess/` 与第三方署名文件已删除，全仓不再引用旧素材。

### 10.1 音效加载（Vite 正确姿势，task-78 直接照抄）

```ts
// ① manifest 走静态 JSON import（Vite 原生支持，不要运行时 fetch）
import manifest from '../assets/sounds/games/manifest.json'

// ② 39 个 WAV 用 eager ?url&no-inline glob：生成独立文件 URL，绝不把字节内联进 JS
const SOUND_URLS = import.meta.glob('../assets/sounds/games/**/*.wav', {
  query: '?url&no-inline',
  import: 'default',
  eager: true,
}) as Record<string, string>

// ③ 唯一入口，杜绝散落拼接；file 直接传 manifest 里的 event.file（如 'doudizhu/deal.wav'）
export function soundUrl(file: string): string | undefined {
  const url = SOUND_URLS[`../assets/sounds/games/${file}`]
  if (!url && import.meta.env.DEV) console.warn('[gameAudio] 未打包的音频路径:', file)
  return url
}
```

**四条注意事项（踩了就是发布包静默 404）**：

1. **禁止 `new URL(\`../assets/sounds/games/${file}\`, import.meta.url)`**：模板字符串是运行时动态 URL，Vite 无法静态分析，`vite build` 后 39 个 wav 不会进 `dist`/asar。dev 模式却能响，最容易被误判成「音量没配」。正确写法只有上面的 `import.meta.glob`（或静态 `import url from '.../deal.wav'` 逐条导入）。
2. **glob 的 key 带模块相对前缀** `../assets/sounds/games/…`，拼 `${file}` 时必须前缀完全一致；建议只保留 `soundUrl()` 一个拼接点，改路径时只改一处。`soundUrl` 返回 `undefined` 时**不要抛错中断对局**，静默跳过播放（dev 下 `console.warn` 即可）。
3. **必须 `no-inline`，也不要自己写 `?inline`**：光写 `?url` 还不够——Vite 的 `assetsInlineLimit`（默认 4096 B）会把小文件转成 base64 data URI 内联进 JS。39 个 WAV 里多数只有 1–3 KB（如 `ui/click.wav`、`riichi/draw.wav`），会被内联 → `dist/*.wav` 数量与字节数都对不上打包验收（39 个 / 213,684 B），也失去浏览器音频缓存。所以 query 必须写 **`'?url&no-inline'`**（`no-inline` 强制走文件输出）。反方向的 `?inline` 更不能加：213 KB → 约 285 KB bundle。
4. **出包后文件名会变，验收别查原路径**：`?url` 走 Vite 资源管线，`dist` 与 `app.asar` 内实际是 `assets/<name>-<hash>.wav`，`sounds/games/<game>/<event>.wav` 的目录层级会被抹平；但 `import.meta.glob` 的 **key 仍是源码路径**（`../assets/sounds/games/doudizhu/deal.wav`），运行时只认 URL 表，不要拿 key 去拼 dist 路径。**dev 能响不算过**，验收口径：`find dist -name '*.wav' | wc -l` = **39**；wav 字节合计 = **213,684 B**；运行时 `fetch(SOUND_URLS[key])` 全部 200；`resources/app.asar` 内枚举 `dist/assets/**/*.wav` 仍为 39 个。

补充约定：进牌桌/小游戏面板时对 39 个 URL 一次性 `decodeAudioData` 预载（总量 213 KB，无需按游戏懒加载）；`defaultOn:false` 的 3 条也照常预载、只是不播；解码完成前不要置「音效就绪」标志，避免首个事件丢帧。

**已落地实现（task-78，客户端 `9dea15e`）**：`src/renderer/lib/audioManager.ts` —— 静态 manifest import + `?url&no-inline` glob + `soundUrlForEvent(key)` 唯一入口；WebAudio `master → group → voice` 增益树；首次播放 `fetch → decodeAudioData` 缓存；同 key 200ms 去重、并发 ≤6 按 `manifest.priority` 丢低优先级；设置存 `rrt.gameAudio.settings` / `rrt.gameAudio.events`；缺少 AudioContext / 解码失败 / play 抛错一律静默。**打包验收仍以第 4 条的 39 个 / 213,684 B / fetch 全 200 为准。**

---

## 11. 音效缺口清单（未覆盖游戏 → 复用映射，task-91 附）

本批 39 个 WAV 只覆盖 **日麻 / 斗地主 / 象棋 / 通用 UI**；其余小游戏**不新增 wav**（新增音频需 Lead 拍板），按下列映射复用现有事件，组件层用 `soundUrlForEvent` 的 key 直接调，不改 manifest：

| 游戏 | 需要的事件 | 复用映射（manifest key） | 说明 |
| --- | --- | --- | --- |
| 五子棋（gobang / tictactoe） | 落子 / 吃子（无）/ 胜利 / 失败 / 非法点 | `xq.move` / `xq.win` / `xq.lose`（若缺则 `riichi.draw-game`）/ `xq.illegal` | 落子音沿用棋子木质敲击；胜利用 `xq.checkmate` 拉长版更稳 |
| 国际象棋（chess） | 落子 / 吃子 / 将军 / 将死 / 悔棋 / 非法 | `xq.move` / `xq.capture` / `xq.check` / `xq.checkmate` / `xq.undo` / `xq.illegal` | 12 子自绘资产同批交付，音效沿用象棋组即听感一致 |
| 2048 | 合并 / 无效移动 / 新块 / 达成 2048 / 失败 | `ui.click`（合并轻） / `ui.error` / `ui.panel-open` / `xq.checkmate` / `xq.resign` | 合并音建议用 `ui.click` 变调（组件层 `playbackRate` 1.06 递增），不新增文件 |
| 飞行棋（ludo） | 掷骰 / 移动 / 吃子 / 进家 / 胜利 | `ui.click` / `xq.move` / `xq.capture` / `riichi.score` / `xq.checkmate` | 掷骰若需要「骰子撞击」质感，优先用 `ui.click` + 短延迟二次触发 |
| 狼人杀（werewolf） | 入夜 / 天亮 / 投票 / 死亡 / 胜利 | `ui.panel-open` / `ui.panel-close` / `ui.click` / `xq.resign` / `xq.checkmate` | 严肃氛围场景，分组音量建议降到 `table` 组 60–70 |

> 结论：**其余游戏零新增音频文件**即可接入（复用 39 个中的 14 个）。
>
> **已知缺口（登记为 1.9.3 候选，不新开任务）**：飞行棋「掷骰撞击/进家」、狼人杀「入夜/天亮/死亡」若在真机上复用仍觉得不对味，可在 1.9.3 补一个**专属音效包**（每款 2–3 个，按同管线合成、预算内追加，单文件 ≤40KB）。**Lead 2026-10-30 决策：本轮（1.9.2/资产批次）只用 `ui.*` / `xq.*` 复用，零新增文件**，把预算留给日麻/斗地主/象棋这三款对标主战场。
