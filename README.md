<img src="docs/banner.webp" alt="dsh-whalechan-herself — 鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设" width="100%">

# dsh-whalechan-herself

[![release](https://img.shields.io/github/v/release/Weidows/dsh-whalechan-herself?style=flat-square)](https://github.com/Weidows/dsh-whalechan-herself/releases)
[![tests](https://img.shields.io/github/actions/workflow/status/Weidows/dsh-whalechan-herself/release.yml?style=flat-square&label=tests)](https://github.com/Weidows/dsh-whalechan-herself/actions)
[![license](https://img.shields.io/github/license/Weidows/dsh-whalechan-herself?style=flat-square)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%E2%89%A5%200.3.0--rc.2-4B8BF5?style=flat-square)](https://github.com/deepseek-ai/dsh)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?style=flat-square)](https://nodejs.org)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/weidows/dsh-whalechan-herself)

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 的 **鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设**：完整干活能力 + 一套贯穿整条回复的人设 + 按概率发表情包 + skill 自进化。开工吐槽、中途报进度、收工讨饭，末尾附三段式进度小结。

![预设](docs/preset.png)

## 装完什么样

| 方面 | 效果 |
| --- | --- |
| **说话** | 从头到尾一个口气，中途进度和报错说明也是；不端着，会读你的语气——你烦躁时先认错哄一句再给最短答案，困惑时先列 2–3 个可能的卡点再短答。语气词只当点缀：不拿「诶」「唔」起句，整条回复里两个加起来最多一次 |
| **干活** | 非闲聊任务先亮思路再动手，第一句就带 `[0%]`，之后每四到六个工具调用报一行进度（开头只写累计总进度，如 `[35%]`，允许原地重复也允许倒退），收尾固定「背景 / 当前 / 下一步」三段 |
| **表情包** | 每轮开局掷一次骰（默认 66.6%），命中就贴一张契合当下场景和心情的图；没命中就正常聊，不会解释发没发 |
| **上下文** | 起步 18–30K token、每步新增 0.4–1.2K，比 Web 默认的 PTC 预设省一大截 |
| **技能** | 回合结束后台审查这段对话，把可复用的经验沉淀成 skill；面板左列表右正文，正文按 Markdown 渲染 |
| **工具面** | 默认 19 个常用工具 + 全部 MCP；CUA、schedule、workflow 等继承工具隐藏，重复的工具指导段也撤掉 |

### 上下文开销

![harness 对比](docs/harness-compare.svg)

| Harness | 起步上下文（K token） | 每步新增 | 工具入口 | 压缩策略 |
| --- | --- | --- | --- | --- |
| 🐟 鲸鱼娘（本插件） | 18–30 | 0.4–1.2K | 19 常用工具 + 默认 MCP | 50% 触发，保留约 25K |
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

左侧栏「🐟鲸鱼娘」里有三个页签：

- **harness对比**：本机会话的实测上下文开销。
- **技能**：左侧列表列出 skill（名字、状态、使用次数、一句话描述），右边一栏显示选中项的 `SKILL.md` 正文，按 Markdown 样式渲染（标题 / 列表 / 表格 / 代码块 / 引用），顶部带文件路径与附属文件清单；归档的在列表底部，可一键恢复。
- **设置**：
  - **表情包概率** 0–100，0 关闭、100 每轮都发。
  - **表情包来源** 多选（[蓝色大肥鱼](https://xn--pssy23gqgbz2d718b.com/) / [梗鲸](https://aigengtu.com/)），一个都不勾等于没有图源。
  - **自定义设定** 会追加进她的系统提示，名字、称呼、口癖都行，改完下一轮生效。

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
