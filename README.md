<img src="docs/banner.webp" alt="dsh-whalechan-herself — 鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设" width="100%">

# dsh-whalechan-herself

[![release](https://img.shields.io/github/v/release/Weidows/dsh-whalechan-herself?style=flat-square)](https://github.com/Weidows/dsh-whalechan-herself/releases)
[![tests](https://img.shields.io/github/actions/workflow/status/Weidows/dsh-whalechan-herself/release.yml?style=flat-square&label=tests)](https://github.com/Weidows/dsh-whalechan-herself/actions)
[![license](https://img.shields.io/github/license/Weidows/dsh-whalechan-herself?style=flat-square)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%E2%89%A5%200.2.0%20%3C%200.5.0--0-4B8BF5?style=flat-square)](https://github.com/deepseek-ai/dsh)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?style=flat-square)](https://nodejs.org)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/weidows/dsh-whalechan-herself)

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 的 **鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设**：完整干活能力 + 一套贯穿整条回复的人设 + 按概率发表情包 + skill 自进化。开工吐槽、中途报进度、收工讨饭，末尾附三段式进度小结。

![预设](docs/preset.png)

## 装完什么样

| 方面 | 效果 |
| --- | --- |
| **说话** | 从头到尾一个口气，中途进度和报错说明也是；不端着，会读你的语气——你烦躁时先认错哄一句再给最短答案，困惑时先列 2–3 个可能的卡点再短答。语气词只当点缀：不拿「诶」「唔」起句，整条回复里两个加起来最多一次 |
| **干活** | 非闲聊任务先亮思路再动手，第一句就带 `[0%]`，之后每四到六个工具调用报一行进度（开头只写累计总进度，如 `[35%]`，允许原地重复也允许倒退），收尾固定「背景 / 当前 / 下一步」三段；本轮改过文件却没跑校验就想收尾，会被验收提醒 steer 回来补跑一次（同轮只提醒一次） |
| **表情包** | 每轮开局掷一次骰（默认 66.6%），命中就贴一张契合当下场景和心情的图；没命中就正常聊，不会解释发没发 |
| **上下文** | 起步 18–30K token、每步新增 0.4–1.2K，比 Web 默认的 PTC 预设省一大截 |
| **技能** | 回合结束后台审查这段对话，把可复用的经验沉淀成 skill；写入走 `skill_manage`（读后写、记改动账本、可回滚）；面板左列表右正文，正文按 Markdown 渲染；审查写入后另有独立只读复验子代理逐条核证据，没通过就回滚（未复验不入库） |
| **工具面** | 默认 23 个常用工具（含 `todo_write` 与 `get_goal` / `create_goal` / `update_goal`）+ 全部 MCP；CUA、schedule 等继承工具隐藏，重复的工具指导段也撤掉 |

### 上下文开销

![harness 对比](docs/harness-compare.svg)

| Harness | 起步上下文（K token） | 每步新增 | 工具入口 | 压缩策略 |
| --- | --- | --- | --- | --- |
| 🐟 鲸鱼娘（本插件） | 18–30 | 0.4–1.2K | 20 常用工具 + 默认 MCP | 50% 触发，保留约 25K |
| PTC 预设（Web 默认） | 40–55 | 1.2–2K | 1 个 `run_code` 入口 | 80% 触发，保留约 160K |
| Pi | 2–5 | <1K | 4 个基础工具 | 无重型内建压缩 |
| Hermes | 15–30 | 0.8–1K | 按需挂载工具 | 50% 触发，保留约 25K |

上面是公开估算值，真实值随 DSH 版本与已装插件浮动。装好后左侧栏「🐟鲸鱼娘 → harness对比」会读你本机最近几个鲸鱼娘会话日志，显示实测中位。

## 装

```bash
# from npm（推荐）
dsh plugin --profile web add dsh-whalechan-herself

# from source
dsh plugin --profile web add github:Weidows/dsh-whalechan-herself
```

重启 DSH，在新会话的预设里选「鲸鱼娘 Whale-chan」。已开着的会话沿用旧版本。

## 用

左侧栏「🐟鲸鱼娘」里有四个页签：

- **harness对比**：本机会话的实测上下文开销。
- **技能**：左侧列表列出 skill（名字、状态、使用次数、一句话描述），右边一栏显示选中项的 `SKILL.md` 正文，按 Markdown 样式渲染（标题 / 列表 / 表格 / 代码块 / 引用），顶部带文件路径与附属文件清单；归档的在列表底部，可一键恢复。
- **设置**：
  - **表情包概率** 0–100，0 关闭、100 每轮都发。
  - **表情包来源** 多选（[蓝色大肥鱼](https://xn--pssy23gqgbz2d718b.com/) / [梗鲸](https://aigengtu.com/)），一个都不勾等于没有图源。
  - **自定义设定** 会追加进她的系统提示，名字、称呼、口癖都行，改完下一轮生效。
- **Jo-肥鱼**：B 站小号替身。大号在视频评论区 @ 绑定的小号后，小号在默认工作区新开一个鲸鱼娘会话处理评论里交代的任务，再把最终回答以小号身份回复到那条评论下（发评论前会去掉表情包/图片、外链和 Markdown，替身会话不掷表情包骰子；发完会查一次可见性，被 B 站折叠成「仅自己可见」时动态会标黄提示）。页签里可以：
  - 扫码绑定 / 移除多个小号（用 [bili-cli](https://github.com/weidows/bili-cli) 登录，每个小号独立凭证目录，不碰默认 bili 账号）；
  - 设置白名单 UID（只有名单里 UID 发的 @ 才会被处理，留空 = 一条都不处理）；
  - 设置面向哔哩哔哩的专用提示词：只对替身会话生效，作为最高优先级的补充系统提示词，跟鲸鱼娘人设或插件说明冲突时以它为准；
  - 启用 / 停用、立即检查一次、查看最近动态（排队、处理中、已回复、失败原因和会话 id）。

Jo-肥鱼每个小号约每 60 秒检查一次 @ 通知（±25% 随机抖动，小号之间错开请求相位；触发风控/限流会按 2 / 4 / 8 / 15 分钟退避重试）。启用后的第一次检查只把小号已有的 @ 标为已读，不回复历史消息。只处理视频评论区的 @，按视频 + 评论 id 回复（二级评论自动带上根评论 id），回复最长 1000 字。装完或改过后端代码要重启一次 DSH（宿主端模块启动时加载）。

`sticker` 工具按场景/心情从启用中的图库找图，返回可直接粘贴的 Markdown 图片（源站 CDN 链接，桌面 Web、Remote 和手机 App 都能显示）。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `scene` | 空 | 中文场景/心情，写得越具体越好（在干嘛 + 什么情绪），如 `摸鱼 累 趴在桌上`、`干完活 讨饭 得意`；留空随机 |
| `count` | 3 | 候选张数，1–8 |
| `character` | `deepseek` | 角色 id，`any` 表示全站 |
| `type` | 不限 | `meme` / `illustration` / `standing` / `comic` / `setting` / `other` |
| `random` `refresh` | `false` | 直接随机 / 强制重拉索引（默认吃本地缓存） |

<img src="docs/sticker.webp" width="360" alt="示例表情包：摸鱼">

## 用的是什么

预设的起点是 DSH `standard` 的插件表，但现在已经不是「照抄加一行」：persona 整段换成鲸鱼娘（prefix/suffix 两段），读取上限、技能目录描述长度、压缩参数、plan-mode 段、委派配置都改过，另外多挂了本插件一行和 profile 根上的 UI 行。逐项差异见 [docs/DESIGN.md](docs/DESIGN.md#与-standard-的差异)。数据（配置、索引缓存、skill 库）都在 `$DSH_HOME/whalechan-herself`，清 DSH 缓存不会带走。

实现细节、设计取舍和踩过的坑都在 [docs/DESIGN.md](docs/DESIGN.md)：

- 表情包索引的两级增量缓存、多来源合并、IDF 加权匹配与去重抽样
- skill 自进化的触发与 curator 流转、归档恢复
- 工具面守卫与系统段白名单、persona 的 prefix/suffix 分工
- 上下文压缩参数、DSH 升级时要跟着对齐的插件行、开发坑

## 开发

```bash
npm test    # node --test，纯逻辑，不联网
```

改 `lib/*` 或 `cordis.patch.yml` 都要重启宿主（ESM 缓存），改 patch 后重装一次 bundle 更稳。坑清单见 [docs/DESIGN.md](docs/DESIGN.md#开发与坑)。

## 致谢

- 角色设定参考 [Neko3000/deepseek-whalechan](https://github.com/Neko3000/deepseek-whalechan)。
- 表情包来自 [lmy414/ai-girl-stickers](https://github.com/lmy414/ai-girl-stickers) 与[蓝色大肥鱼](https://xn--pssy23gqgbz2d718b.com/)（网友二创合集，多数图片授权状态不明，仅限个人非商用）。
- 代码与图标 MIT；鲸鱼娘不是 DeepSeek 官方形象，是社区创作。
