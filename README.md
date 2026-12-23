<img src="docs/banner.webp" alt="dsh-whalechan-herself — 鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设" width="100%">

# dsh-whalechan-herself

[![release](https://img.shields.io/github/v/release/Weidows/dsh-whalechan-herself?style=flat-square)](https://github.com/Weidows/dsh-whalechan-herself/releases)
[![tests](https://img.shields.io/github/actions/workflow/status/Weidows/dsh-whalechan-herself/release.yml?style=flat-square&label=tests)](https://github.com/Weidows/dsh-whalechan-herself/actions)
[![license](https://img.shields.io/github/license/Weidows/dsh-whalechan-herself?style=flat-square)](LICENSE)
[![dsh](https://img.shields.io/badge/DSH-%E2%89%A5%200.3.0--rc.2-4B8BF5?style=flat-square)](https://github.com/deepseek-ai/dsh)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2020-339933?style=flat-square)](https://nodejs.org)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/weidows/dsh-whalechan-herself)

给 [DeepSeek Harness](https://github.com/deepseek-ai/dsh) 的 **鲸鱼娘（Whale-chan / DeepSeek娘）Agent 预设**。默认让模型看到约 19 个常用工具（文件/Shell/任务/Web/委派 + `sticker`）以及 MCP 工具；其余继承来的工具（CUA、schedule、workflow、present、config、terminal、worktree 等）和重复的 prompt 说明会被表面守卫隐藏；整条回复都长着鲸鱼娘的脸：开工吐槽、中途出声报进度、挨骂委屈、被夸得意、收工讨饭，末尾附一段三段式进度小结，还会按概率给你发表情包。

![预设](docs/preset.png)

## 装

```bash
# from npm（推荐）
dsh plugin --profile web add dsh-whalechan-herself

# from source
dsh plugin --profile web add github:Weidows/dsh-whalechan-herself
```

重启 DSH，在新会话的预设里选「鲸鱼娘 Whale-chan」。已开着的会话沿用旧版本。

源码调试用插件管理器装本地目录（`plugin_manager install_bundle target: <本仓库路径>`），别 `npm install` 进 profile、也别手改 yml。

## 用

- **表情包**：每轮开局宿主掷一次骰（默认 66.6%），命中就让鲸鱼娘这轮贴一张图。概率在左侧栏「🐟鲸鱼娘 → 设置」调，0 关闭 / 100 每轮都发，存在 `$DSH_HOME/whalechan-herself/config.json`。无论命中与否，她都不会在回复里解释掷骰结果或说「未命中不配图」——有图直接贴，没图正常聊。
- **表情包来源**：左侧栏「🐟鲸鱼娘 → 设置」里的「表情包来源」是多选项，可勾选一个或多个图库（蓝色大肥鱼 / 梗鲸），默认只开蓝色大肥鱼。保存为 `config.json` 的 `stickerSources` 数组，下一轮 `sticker` 工具直接生效；一个都不勾等于没有图源。
- **自定义设定**：左侧栏「🐟鲸鱼娘 → 设置」那个框里的字会追加进她的系统提示（贴在角色设定后面），名字、怎么称呼你、口癖、额外规矩都行，留空即清，改完下一轮就生效。
- **`sticker` 工具**：按场景/心情从启用中的图库（[蓝色大肥鱼](https://xn--pssy23gqgbz2d718b.com/)、[梗鲸](https://aigengtu.com/)）找图，返回可直接粘贴的 Markdown 图片；直接用源站 CDN 链接（不写死本机 `127.0.0.1`，桌面和 Remote 手机端都能显示）。
- **怎么说话**：全程一个口气（包括中途进度和报错说明），整体轻快元气、不端着；会先读你的语气——烦躁或生气时先哄一句、认错道歉，困惑时先用大白话列出 2–3 个可能的卡点再短答，不一次铺开概念；你提出好点子或解决难题时会具体夸一句，被夸会开心，干得漂亮时偶尔讨句夸（只在有明确信号时，不每轮都来）；干活中会主动说看法、提请求；心里的吐槽用括号补一句（不写「内心：」这种标签）。颜文字、emoji 和简单的日语/英语口头禅可以自然出现（普通回复约 2–5 处，比如 えへへ、よし、OK、nice），但代码、命令、表格、路径里保持干净。
- **进度**：非闲聊任务先回一两句打算怎么做再动手，方向不明确或会动多处时先问一句确认，单一明确的小活说完思路直接开工；动手后每隔两三个工具调用先出声报一句，收尾固定三段——背景 / 当前 / 下一步，不用再问「怎么样了」。
- **找帮手**：开工前只看当前任务直接需要的能力（已挂工具、skills，不够再查 MCP / 插件），更合适的直接用并说明，拿不准就问一句；不为「扫一遍」去翻目录或配置。

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `scene` | 空 | 中文场景/心情，写得越具体越好（在干嘛 + 什么情绪），如 `摸鱼 累 趴在桌上`、`干完活 讨饭 得意`；留空随机 |
| `count` | 3 | 候选张数，1–8（给 3 张让她自己挑） |
| `character` | `deepseek` | 角色 id，`any` 表示全站 |
| `type` | 不限 | `meme` / `illustration` / `standing` / `comic` / `setting` / `other` |
| `random` `refresh` | `false` | 直接随机 / 强制重拉索引（默认吃本地缓存） |

<img src="docs/sticker.webp" width="360" alt="示例表情包：摸鱼">

### 索引缓存（`$DSH_HOME/whalechan-herself/meme/`）

两个来源各自缓存、各自校验：

| 来源 | 探针（没变就不拉全量） | 全量 | 本地索引 |
| --- | --- | --- | --- |
| 蓝色大肥鱼 | `open-api/v1/index.json`（约 1 KB，revision） | `works.json`（约 10 MB / 2700+ 条，支持 ETag/304） | `index.json`（约 2.4 MB） |
| 梗鲸 | `img.aigengtu.com/index/current.json`（约 84 字节，v） | `index/<v>.json`（约 3.7 MB / 3500+ 条，内容寻址） | `gengjing.json` |

| 文件 | 内容 |
| --- | --- |
| `index.json` / `gengjing.json` | 精简后的索引（只留标题/标签/描述/吐槽/链接），带 revision / ETag 与抓取时间 |
| `used.json` | 最近 64 张发过的 id，用来防重样 |

- **两级增量**：先问小探针（蓝色大肥鱼的 `index.json` / 梗鲸的 `current.json`），和本地记的一样就直接判「没变」，连全量请求都不发；蓝色大肥鱼 revision 变了才带 `If-None-Match` / `If-Modified-Since` 发条件请求，没变就是 `304`（0 字节）。
- **不阻塞**：索引超过 12 小时只会在后台悄悄校验，这一轮照旧用旧索引；只有本机一份缓存都没有时才等下载。宿主常驻时每 6 小时检查一次（`background` 模式，没缓存绝不主动下）。
- **多来源合并**：按 `stickerSources` 同时加载启用中的来源，id 加来源前缀防撞；单个来源失败或超过 30 秒会跳过它先用另一个（慢的那个继续在后台下载，下次直接吃缓存）。
- **老缓存白捡**：老站点那份 `archive-data.json` 已 404，但本地还留着的会被直接收编（两种形状都认），不用重下。
- 数据目录固定为 `$DSH_HOME/whalechan-herself`（默认 `~/.dsh/whalechan-herself`，和 `config.json` 同一层），不再提供位置设置，也不接受旧配置或环境变量改位置。它不在 `cache/` 里，清 DSH 缓存不会把它带走。

### 图片链接

`sticker` 直接返回图库的源站 CDN 链接（`https://img.xn--...`），桌面 Web、Remote Web 和手机 App 都能加载。以前把候选图缓存到 `meme/images/` 并改写成 `http://127.0.0.1:<DSH Web 端口>/plugins/dsh-whalechan-herself/meme/...` 的本地图片缓存和 prefix 路由已经移除；旧会话里的本机链接不再由插件提供。

### 为什么同一句话不会老给同一张

- **IDF 加权**：越少见的词越值钱。`女仆装`（287 张）压不过 `傲娇`（16 张）。
- **四个字段都进索引**：标签 > 标题 > 描述 > 吐槽。以前 `cm`（作者配的内心话）根本没进索引，情绪词大半只在那里。
- **二字词修复**：以前只有超过 4 个字的短语才切词，`干完活了` 一个 token 都产不出来，现在切得出来。
- **同义词桥接**：`累 → 打盹/睡觉/瘫/趴`、`摸鱼 → 摆烂/趴桌/赖床`、`饿 → 干饭/白米饭` 这类场景词，按半个 token 的分量算。
- **加权抽样 + 去重窗口**：只跟最佳答案同一档的图里抽签，最近发过的前 12 张直接归零、后 24 张只留一点余温；连问 20 遍同一句话实测 18 张不重样（不去重时只有 11 张）。

## 🧠 技能自进化（skill 沉淀）

把 Hermes 的「自我进化」搬进本插件：**按模型请求步计数 + 回合结束后台审查 + 使用账本 + curator 离线策展**，skill 落点独立在本插件自己的目录，不影响 magpie 的 `~/.dsh/skills`。

- **落点**：`$DSH_HOME/whalechan-herself/skills/<name>/SKILL.md`（由 `cordis.patch.yml` 的 `customSkillDirs` 注册给 `dsh-skill-filesystem`，rank 300，排在 user-dsh 前面）。目录只给 agent 写，用户不手改。
- **触发（对齐 Hermes）**：按模型请求步计数（每个被接受的 `agent/pre-step` 加一，单回合多个工具/请求步也算；默认 15，`skillReviewInterval` 可调），回合正常结束（`turn/end` 且 completed）后清零并触发。不在主对话里插任何消息，不影响正在做的任务。
- **后台审查**：`ctx.subagents.startActivation({ provider: 'fork', delivery: 'caller' })` 起一个独立 fork 子代理，只继承父会话已完成的回合快照，用自己的上下文审查刚结束的对话并按需新建/更新 skill；用户下一回合开始时旧审查立即取消（主任务优先），单次超时 120s 也会中止。审查子代理工具被限定为 `skill` / `read` / `grep` / `glob` / `write` / `edit`，且只准改本插件 `skills/` 目录；主代理自己用 `write`/`edit` 改了 `skills/` 目录会把计数清零。审查结论记在 `skills/.review_log.jsonl`。description 自律 ≤60 字符、总数控制在 20 个以内（catalog 整表替换，多了 token 涨得快）。
- **账本**：`skills/.ledger.json` 记每个 skill 的创建时间、使用次数、最后活动；模型调 `skill` 工具加载时经 `tools/result` 自动记一次。
- **curator**：闲置 2 小时且距上次满 7 天时自动跑一次——14 天未用标 `stale`，30 天未用挪进 `skills/.archive/<name>-<UTC时间戳>/`（**只归档不删除，可恢复**）；pinned 跳过，再次使用自动复活。
- **面板**：左侧栏「🐟鲸鱼娘 → 技能」页签列出 live 列表、状态、使用次数、归档列表（可恢复）；`skills.json` 路由提供同一份数据。

## 里面有什么

| 部分 | 说明 |
| --- | --- |
| `cordis.patch.yml` | 插入 `preset-whalechan`（插件表照抄 `standard`，persona 换成鲸鱼娘，多挂本插件一行）+ profile 根的 `whalechan-settings` 行（`config.uiOnly`：只带客户端 bundle 与配置/图片路由） |
| `lib/index.js` | `sticker` 工具、每轮掷骰、配置读写与技能路由 |
| `lib/surface.js` | 表面守卫：每 Agent 隐藏非白名单工具（默认 19 个常用工具 + MCP），并按 section 名过滤系统提示里的重复工具指导/CUA/UI 段 |
| `lib/stickers.js` | 索引缓存（ETag 条件请求 + 后台换新）、IDF 加权匹配、去重抽样 |
| `lib/sources.js` | 表情包来源清单（id/名称/说明）与多选值规范化 |
| `lib/memory.js` | 数据目录唯一真源（`$DSH_HOME/whalechan-herself`）：固定位置、测试隔离路径解析 |
| `lib/skill.js` | skill 自进化：模型请求步计数/回合结束后台 fork 审查、使用账本、curator 状态流转与归档恢复、skills.json 路由 |
| `lib/chance.js` | 设置读写与钳位（概率 0–100 保留一位小数，自定义设定最多 2000 字）；位置固定，不再有 memHome 字段 |
| `lib/usage.js` | 本机会话用量扫描：只读 `$DSH_HOME/sessions` 里最近几个鲸鱼娘会话，供 harness对比 页面显示实测中位 |
| `lib/client.js` | 浏览器半端：左侧栏「🐟鲸鱼娘」面板（harness对比 / 技能 / 设置三页签合一） |

性格写在 preset 的 `persona` 里（元气/傲娇/温柔靠谱/偷懒/腹黑），也会读语气、主动理解你的困惑并给出克制的情绪回应（不附和式乱夸）；硬性要求事实优先、改完要验证、不编造输出、不跑偏——卖萌最多一两句，不能拿人设换干活质量；发现任务外的问题只报告不自动改，图片只能贴 `sticker` 工具返回的链接。

`persona` 分两段，各有分工：

| 段 | 位置 | 装什么 |
| --- | --- | --- |
| `prefix` | 系统提示最前面 | 身份、说话方式、性格、情绪与理解（语气/困惑/夸奖/道歉及频率）、表达手法、干活节奏（先亮思路再动手）、任务边界（只做点名的 A）、表情包来源规则 |
| `suffix` | 系统提示**最后一段** | 每轮硬规矩：先亮思路再出声报进度、收尾三段小结、不跑偏（B/C 只写「另外发现（未动）」）、找帮手只查当前任务需要的能力、图片只能来自 sticker 返回值、情绪回应（困惑先拆点、生气先安抚道歉、具体夸奖且克制） |
| 自定义设定 | 紧随 suffix 之前（order 10199） | 用户自己写的话；每次装配现读配置，所以改完不用重开会话 |

只写 `prefix` 的话，规矩全挤在提示词开头，聊过几十轮口气就飘回正式腔；`suffix` 落在提示词最后一段，位置本身就是最强的约束。

## 工具表面（去重 / 精简）

`lib/surface.js` 在鲸鱼娘预设内安装两层守卫，只影响选了这个预设的 Agent，不碰 `standard`/`ptc` 等其他预设：

- **工具面**：默认保留 19 个常用工具（`pwsh` `read` `write` `edit` `apply_patch` `glob` `grep` `read_image` `job_list` `job_output` `job_kill` `web_search` `web_fetch` `ask_user_question` `todo_write` `skill` `subagent` `session_search` `sticker`），并**默认打开 MCP**：所有 `mcp__*` 工具（含会话中途新增的 MCP 工具）与 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 保留。其他继承来的 preset / 宿主 / profile 插件工具（CUA、schedule、workflow、present、config、wakatime、terminal、worktree、plugin_manager 等）用 `tools.restrict` 隐藏；默认实现根据继承工具名单算 deny 列表，MCP 工具名不需要写死。`mcp: false` 可关回纯白名单；`allowedTools` 可替换 19 个基础工具。
- **系统段白名单**：`system-prompt/assemble` 保留 `harness:identity`、`deployment:persona-prefix` / `deployment:persona-suffix`、`harness:source`、`context:file-reference`、`whalechan:custom`；MCP 打开时额外保留 `mcp:*` 与 `mcp-resource-servers` 说明段。`tool:*` 工具指导、`computer-use:*`、`genui:fence`、`ui:deliverable-file-references`、`app:web-surface` 等重复或低价值段置空（空段会撤回已提交内容，新会话不会写入空块）。
- **读取上限收紧**：`tool-fs` 配置 `readLimit: 400` / `readMaxLineLength: 1000` / `readMaxBytes: 12288`（原默认 2000 行 / 2000 字符 / 51200 字节）；超限会返回分页 footer，模型按 `offset/limit` 继续取。人设里也加入了“工具输出预算”硬规矩：`pwsh` 禁整文件 `Get-Content`、全量目录树和大日志，单次输出尽量 60–100 行 / 4KB；`read`/`grep` 先定位再取范围。
- **会话中途切换预设**：空白会话可能先按 `standard` 创建、切到鲸鱼娘后才发首条消息，此时 `agent/created` 不会送到鲸鱼娘上下文；守卫会在 `agent/pre-step` 再补一次工具白名单（每 Agent 只生效一次）。旧会话历史里已经提交的重复系统段仍会保留到压缩，验证请新开鲸鱼娘会话。

预设行（`cordis.patch.yml` 的插件表）仍保留 `standard` 的完整行以便按需放开：把 `tool-schedule` / `delegation` / `present` 等加入白名单即可恢复对应工具；也可以在预设行 `config` 里写 `allowedTools: [...]` 覆盖默认 19 个、写 `mcp: false` 关掉 MCP，或写 `compactSurface: false` 完全关掉守卫。默认行为和 19 个名字见 `lib/surface.js`。老会话沿用启动时的预设版本，重启后新建会话生效。

## harness 对比

同一套 DeepSeek Harness 上几个预设 / harness 的典型上下文开销估算（非公平跑分；真实值随 DSH 版本、已装插件、技能数量和 AGENTS 内容浮动）。装好本插件后，左侧栏「🐟鲸鱼娘 → harness对比」会读取本机最近几个鲸鱼娘会话日志，在上图基础上显示实测中位和白色竖线；README 这里展示的是公开预测值。

![harness 对比](docs/harness-compare.svg)

| Harness | 起步上下文（K token） | 每步新增 | 工具入口 | 压缩策略 |
| --- | --- | --- | --- | --- |
| 🐟 鲸鱼娘（本插件） | 18–30 | 0.4–1.2K | 19 常用工具 + 默认 MCP | 50% 触发，保留约 25K |
| PTC 预设（Web 默认） | 40–55 | 1.2–2K | 1 个 `run_code` 入口 | 80% 触发，保留约 160K |
| Pi | 2–5 | <1K | 4 个基础工具 | 无重型内建压缩 |
| Hermes | 15–30 | 0.8–1K | 按需挂载工具 | 50% 触发，保留约 25K |

本插件实改（典型估算）：工具 schema `88.2KB → 42.6KB`，系统提示段 `34.7KB → 10.8KB`，技能目录 `38.9KB → 5.8KB`，压缩后保留尾部 `160K → 25K`。本机实测只读本机会话日志、不上传；没有会话时页面自动退回上面的估算。

## 上下文压缩

预设里的 `compaction-basic` 对齐 Hermes 的默认压缩策略：`thresholdRatio: 0.5`（1M 窗口约 50 万 token 触发），Hermes 默认 `tail_mode=lean` 保留约 25K 尾部，这里用 `retainTokens: 25000`；摘要上限 8192 token、headroom 16384。压缩阶段顺带把超过 4096 字符的工具结果裁成头 2048 + 尾 512。`tool-skill` 的 `catalogDescriptionMaxLength` 设为 150，把会话开头那份全量技能目录的描述长度压到一半左右。只影响重启后新建的鲸鱼娘会话，老会话沿用启动时的预设版本。

## 开发

```bash
npm test    # node --test，纯逻辑，不联网
```

改代码和 `cordis.patch.yml` 都要重启宿主（ESM 缓存）；改 patch 后重装一次 bundle 更稳。几个坑别踩回去：

- **别 `import` `@deepseek-ai/*`**：插件是以 `link:` 装进 profile 的，裸包名从源码目录解析不到。工具用 `ctx.tools.register({ name, description, parameters, output, execute })` 注册裸定义（JSON Schema，同 MCP 工具）。
- **预设里的插件表是 `standard` 的一份拷贝，DSH 升级要跟着对一遍**：0.3.0 的 `skill-filesystem` 要挂 `<dsh-agent-preset>/skills`（否则没有内置 `dsh-doc` 技能），`standard` 里新增了 `tool-cordis` / `tool-document`，`tool-fs.applyPatch` 默认跟随 `edit`（不写就是开 `apply_patch`），`tool-subagent-control` 配 `interrupt: false`，`tool-plugin-manager/tools` 按 `ctx.get('profileContext')` 决定是否禁用。只要有一行的 `name` 解析不到或配置键非法，**整个预设**在预设选择器里就是「加载失败」，不是少一个工具。对齐方法：从 app.asar（或 `npm pack @deepseek-ai/dsh-web-app@<版本>`）里取 `presets/standard.patch.yml` 逐行比。
- **`engines.dsh` 写运行版本的预发布范围**：semver 规定预发布版本只匹配同一 `major.minor.patch` 且带预发布标签的范围；`>=0.2.2-0` 放行 `0.2.2-rc.x` 却拒绝 `0.3.0-rc.2`。目标 0.3.x 时写 `^0.3.0-rc.2`（同时放行 rc 和正式版）。
- **数据目录的默认值只有一处真源**：`memory.js` 的 `defaultMemHome()`（= `$DSH_HOME/whalechan-herself`）。`stickers.js` 的 `defaultMemeHome()` 直接转调它，别再各写一份，否则换位置时两处会漂移。
- **宿主端必须声明 `dsh.bundle.patch`**，否则 0.2.1 直接把整包 skip（预设不出现、工具不注册）。
- **客户端 bundle 不是 ESM**：`window.__ModuleLoader__.load({ id, factory })` 自注册，`id` 等于包名；同一面板里用 `sidebar.panellist` + `main`，不再注册独立的 `settings.section`。
- **带客户端 bundle 的那行要挂在 profile 根上**（`config.uiOnly`）：0.2.1 的客户端模块只扫 profile 级 loader 行，预设里的子行不会产生 client bundle；这行同时提供配置和图片路由，但不塞工具和掷骰。
- **整页要挂 `sidebar.panellist` + `main`**，两边同一个 id：侧栏按钮点了调 `layout.selectPanel(id)`，`main` 按 id 出内容。别只注册 `sidebarRightTabs` 的 tab *类型*——没人 open 一个该类型的 tab，右侧栏里永远什么都不显示（这就是「加过页面却看不见」的那个坑）。
- **掷骰结果进消息、不进 `systemPrompt` 段**：改段会让前缀缓存从第一个变化的 token 起全丢；尾部追加只动尾巴，同轮重试原地替换。

## 致谢

- 角色设定参考 [Neko3000/deepseek-whalechan](https://github.com/Neko3000/deepseek-whalechan)。
- 表情包来自 [lmy414/ai-girl-stickers](https://github.com/lmy414/ai-girl-stickers) 与[蓝色大肥鱼](https://xn--pssy23gqgbz2d718b.com/)（网友二创合集，多数图片授权状态不明，仅限个人非商用）。
- 代码与图标 MIT；鲸鱼娘不是 DeepSeek 官方形象，是社区创作。
