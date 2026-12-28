# 设计与实现

README 只讲「装完什么样」；这里放怎么做的、为什么这么做、以及踩过的坑。

## 数据目录

固定 `$DSH_HOME/whalechan-herself`（默认 `~/.dsh/whalechan-herself`），和 `config.json` 同一层，不在 `cache/` 里，清 DSH 缓存不会把它带走。位置只有一处真源：`lib/memory.js` 的 `defaultMemHome()`；`lib/stickers.js` 的 `defaultMemeHome()` 直接转调它。不再提供位置设置，也不接受旧配置或环境变量改位置。

```
<memHome>/
  config.json          概率、图源多选、自定义设定
  meme/                表情包索引缓存（index.json / gengjing.json / used.json）
  skills/              自进化 skill 库
    <name>/SKILL.md
    .ledger.json       使用账本
    .skill_ledger.jsonl 写入账本（每次改动留原文，可回滚）
    .review_log.jsonl  后台审查结论
    .curator_state.json
    .archive/          归档（只挪不删）
```

## 表情包

### 索引缓存（两级增量）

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

### 图片链接

`sticker` 直接返回图库的源站 CDN 链接（`https://img.xn--...`），桌面 Web、Remote Web 和手机 App 都能加载。以前把候选图缓存到 `meme/images/` 并改写成 `http://127.0.0.1:<DSH Web 端口>/plugins/dsh-whalechan-herself/meme/...` 的本地图片缓存和 prefix 路由已经移除；旧会话里的本机链接不再由插件提供。

### 匹配与去重（为什么同一句话不会老给同一张）

- **IDF 加权**：越少见的词越值钱。`女仆装`（287 张）压不过 `傲娇`（16 张）。
- **四个字段都进索引**：标签 > 标题 > 描述 > 吐槽。以前 `cm`（作者配的内心话）根本没进索引，情绪词大半只在那里。
- **二字词修复**：以前只有超过 4 个字的短语才切词，`干完活了` 一个 token 都产不出来，现在切得出来。
- **同义词桥接**：`累 → 打盹/睡觉/瘫/趴`、`摸鱼 → 摆烂/趴桌/赖床`、`饿 → 干饭/白米饭` 这类场景词，按半个 token 的分量算。
- **加权抽样 + 去重窗口**：只跟最佳答案同一档的图里抽签，最近发过的前 12 张直接归零、后 24 张只留一点余温；连问 20 遍同一句话实测 18 张不重样（不去重时只有 11 张）。

## skill 自进化

把 Hermes 的「自我进化」搬进本插件：**按模型请求步计数 + 回合结束后台审查 + 使用账本 + curator 离线策展**，skill 落点独立在本插件自己的目录，不影响 magpie 的 `~/.dsh/skills`。

- **落点**：`$DSH_HOME/whalechan-herself/skills/<name>/SKILL.md`（由 `cordis.patch.yml` 的 `customSkillDirs` 注册给 `dsh-skill-filesystem`，rank 300，排在 user-dsh 前面）。目录只给 agent 写，用户不手改。
- **触发（对齐 Hermes）**：按模型请求步计数（每个被接受的 `agent/pre-step` 加一，单回合多个工具/请求步也算；默认 15，`skillReviewInterval` 可调），回合正常结束（`turn/end` 且 completed）后清零并排队。不在主对话里插任何消息，不影响正在做的任务。
- **空闲避让（对齐 Hermes `review_idle_queue`）**：计数达标后不立刻 fork，先进队列等静默窗口——回合结束后 15s 内没有新回合才起审查（`skillReviewSettleMs`）；用户中途发新消息就把窗口重新计时；排队超过 30 分钟（`skillReviewMaxAgeMs`）不再等。队列按 5s 轮询，空了就停表不空转。这样刚敲完一句又接一句时不会撞上后台审查抢资源。
- **后台审查**：`ctx.subagents.startActivation({ provider: 'fork', delivery: 'caller' })` 起一个独立 fork 子代理，只继承父会话已完成的回合快照，用自己的上下文审查刚结束的对话并按需新建/更新 skill；用户下一回合开始时旧审查立即取消（主任务优先），单次超时 120s 也会中止。审查子代理工具被限定为 `skill` / `read` / `grep` / `glob` / `skill_manage`——**没有 `write`/`edit`**，写入一律走结构化通道；`restrict` 若因 `skill_manage` 尚未出现在继承工具面而报未知工具，按报错里的名字剔掉后重试一次。审查结论记在 `skills/.review_log.jsonl`。description 自律 ≤60 字符、总数控制在 20 个以内（catalog 整表替换，多了 token 涨得快）。
- **入库复验（独立只读）**：审查子代理经 `skill_manage` 写下的每个文件都会在账本里记下写入方 `agent` id（账本条目带 `id`）。审查结束后，起第二个 `fork` 子代理（label `skill-review-verify`，工具只读 `skill` / `read` / `grep` / `glob`），对照父会话真实记录逐条给出 `{"keep":[...],"reject":[...]}`。整文件的所有改动都被 keep 才保留，否则把该文件恢复到本次审查最早的 `before`；解析失败、取消、超时、出错一律按未通过回滚——**未复验不入库**。结论写进 `.review_log.jsonl` 的 `verify` 字段；审查提示词也同步说明这个门槛。
- **skill_manage（结构化写入，对齐 Hermes 的 skill_manage + skill_ledger）**：`action` 取 `list` / `read` / `write` / `patch` / `remove` / `rollback`。三条硬约束由代码强制，不靠提示词自觉：① **读后写**——覆盖已有文件前必须在本进程里 read 过它（`read` 工具或 `action=read` 都算），且读完之后文件 mtime 没变，否则拒绝并要求重读；② **路径白名单**——只认 `SKILL.md` 与 `references/` `templates/` `scripts/` 下一层文件，目录名单段、不以点开头，`../` 一律拒；③ **改动账本**——每次 write/patch/remove 把原文记进 `.skill_ledger.jsonl`（超 4MB 只留最近 1000 条），`rollback` 按文件回退到上一版。另外写 `SKILL.md` 时校验 frontmatter 的 `name` 与目录名一致、`description` 非空——DSH 靠它建技能目录，写歪了在那边就是看不见的技能。主代理自己用 `skill_manage` / `write` / `edit` 改了 `skills/` 目录会把计数清零。
- **账本**：`skills/.ledger.json` 记每个 skill 的创建时间、使用次数、最后活动；模型调 `skill` 工具加载时经 `tools/result` 自动记一次。
- **curator**：闲置 2 小时且距上次满 7 天时自动跑一次——14 天未用标 `stale`，30 天未用挪进 `skills/.archive/<name>-<UTC时间戳>/`（**只归档不删除，可恢复**）；pinned 跳过，再次使用自动复活。
- **面板与详情接口**：`skills.json` 路由 `GET` 出全景，`POST { action: 'restore', name }` 恢复归档，`POST { action: 'detail', name }` 返回单个 skill 的 SKILL.md 原文（去掉 frontmatter 后显示）、绝对路径与同目录附属文件清单。目录名只接受单段，`../`、`a/b`、`.archive`、空串一律拒；前端把「读取中（`null` 哨兵）/ 失败（`{ error }`）/ 正文」三态分开，正文按目录名缓存，点「刷新」才清。
- **面板布局**：左栏定宽列表（名字 / 状态 / 次数 / 一句话描述，选中项高亮），右栏渲染选中项的 SKILL.md，两栏各自滚动。Markdown 用 `lib/client.js` 里的 `renderMarkdown` 现渲染——标题 / 列表 / 表格 / 代码块 / 引用 / 分隔线 / 行内强调，全部产出 React 元素、不走 `innerHTML`，链接只放行 `http(s)`。客户端 bundle 只能 require 宿主暴露的模块，所以刻意不引外部 Markdown 库。

## persona 分段

性格写在 preset 的 `persona` 里（元气/傲娇/温柔靠谱/偷懒/腹黑），也会读语气、主动理解困惑并给出克制的情绪回应（不附和式乱夸）；硬性要求事实优先、改完要验证、不编造输出、不跑偏——卖萌最多一两句，不能拿人设换干活质量；发现任务外的问题只报告不自动改，图片只能贴 `sticker` 工具返回的链接。

| 段 | 位置 | 装什么 |
| --- | --- | --- |
| `prefix` | 系统提示最前面 | 身份、说话方式、性格、情绪与理解（语气/困惑/夸奖/道歉及频率）、表达手法、干活节奏（先亮思路再动手）、任务边界（只做点名的 A）、表情包来源规则 |
| `suffix` | 系统提示**最后一段** | 每轮硬规矩：先亮思路再出声报进度、收尾三段小结、不跑偏（B/C 只写「另外发现（未动）」）、找帮手只查当前任务需要的能力、图片只能来自 sticker 返回值、情绪回应（困惑先拆点、生气先安抚道歉、具体夸奖且克制） |
| 自定义设定 | 紧随 suffix 之前（order 10199） | 用户自己写的话；每次装配现读配置，所以改完不用重开会话 |

只写 `prefix` 的话，规矩全挤在提示词开头，聊过几十轮口气就飘回正式腔；`suffix` 落在提示词最后一段，位置本身就是最强的约束。

## 工具表面（去重 / 精简）

`lib/surface.js` 在鲸鱼娘预设内安装两层守卫，只影响选了这个预设的 Agent，不碰 `standard`/`ptc` 等其他预设：

- **工具面**：默认保留 23 个常用工具（`pwsh` `read` `write` `edit` `apply_patch` `glob` `grep` `read_image` `job_list` `job_output` `job_kill` `web_search` `web_fetch` `ask_user_question` `todo_write` `get_goal` `create_goal` `update_goal` `skill` `skill_manage` `subagent` `session_search` `sticker`），并**默认打开 MCP**：所有 `mcp__*` 工具（含会话中途新增的 MCP 工具）与 `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource` 保留。其他继承来的 preset / 宿主 / profile 插件工具（CUA、schedule、present、config、wakatime、terminal、worktree、plugin_manager 等）用 `tools.restrict` 隐藏；默认实现根据继承工具名单算 deny 列表，MCP 工具名不需要写死。`mcp: false` 可关回纯白名单；`allowedTools` 可替换 20 个基础工具。
- **系统段白名单**：`system-prompt/assemble` 保留 `harness:identity`、`deployment:persona-prefix` / `deployment:persona-suffix`、`harness:source`、`context:file-reference`、`whalechan:custom`；MCP 打开时额外保留 `mcp:*` 与 `mcp-resource-servers` 说明段。`tool:*` 工具指导、`computer-use:*`、`genui:fence`、`ui:deliverable-file-references`、`app:web-surface` 等重复或低价值段置空（空段会撤回已提交内容，新会话不会写入空块）。
- **读取上限收紧**：`tool-fs` 配置 `readLimit: 400` / `readMaxLineLength: 1000` / `readMaxBytes: 12288`（原默认 2000 行 / 2000 字符 / 51200 字节）；超限会返回分页 footer，模型按 `offset/limit` 继续取。人设里也加入了「工具输出预算」硬规矩：`pwsh` 禁整文件 `Get-Content`、全量目录树和大日志，单次输出尽量 60–100 行 / 4KB；`read`/`grep` 先定位再取范围。
- **会话中途切换预设**：空白会话可能先按 `standard` 创建、切到鲸鱼娘后才发首条消息，此时 `agent/created` 不会送到鲸鱼娘上下文；守卫会在 `agent/pre-step` 再补一次工具白名单（每 Agent 只生效一次）。旧会话历史里已经提交的重复系统段仍会保留到压缩，验证请新开鲸鱼娘会话。

预设行（`cordis.patch.yml` 的插件表）仍保留 `standard` 的完整行以便按需放开：把 `tool-schedule` / `delegation` / `present` 等加入白名单即可恢复对应工具；也可以在预设行 `config` 里写 `allowedTools: [...]` 覆盖默认 23 个、写 `mcp: false` 关掉 MCP，或写 `compactSurface: false` 完全关掉守卫。默认行为和 23 个名字见 `lib/surface.js`。老会话沿用启动时的预设版本，重启后新建会话生效。

## harness 对比数据来源

README 那张表是公开预测值（非公平跑分，真实值随 DSH 版本、已装插件、技能数量和 AGENTS 内容浮动）。装好后左侧栏「🐟鲸鱼娘 → harness对比」会读本机最近几个鲸鱼娘会话日志，在图上叠加实测中位和白色竖线；`lib/usage.js` 只读 `$DSH_HOME/sessions`、不上传，没有会话时页面自动退回估算值。

本插件实改（典型估算）：工具 schema `88.2KB → 42.6KB`，系统提示段 `34.7KB → 10.8KB`，技能目录 `38.9KB → 5.8KB`，压缩后保留尾部 `160K → 25K`。

## 上下文压缩

预设里的 `compaction-basic` 对齐 Hermes 的默认压缩策略：`thresholdRatio: 0.5`（1M 窗口约 50 万 token 触发），Hermes 默认 `tail_mode=lean` 保留约 25K 尾部，这里用 `retainTokens: 25000`；摘要上限 8192 token、headroom 16384。压缩阶段顺带把超过 4096 字符的工具结果裁成头 2048 + 尾 512。`tool-skill` 的 `catalogDescriptionMaxLength` 设为 150，把会话开头那份全量技能目录的描述长度压到一半左右。只影响重启后新建的鲸鱼娘会话，老会话沿用启动时的预设版本。

## 与 standard 的差异

插件表以 DSH `standard` 为起点，但已经过多轮改动、明显分叉了，别再当「照抄加一行」看。主要定制点：

| 位置 | 本预设 | 为什么 |
| --- | --- | --- |
| `persona` | 整段换成鲸鱼娘，`prefix` + `suffix` 两段 | 人设与每轮硬规矩（见上一节） |
| `tool-fs` | `readLimit: 400` / `readMaxLineLength: 1000` / `readMaxBytes: 12288` | 收紧单次读取体积 |
| `tool-fs-search` | `sampleOverCapGlobResults: false` | 超限时不要采样结果，直接告诉模型被截了 |
| `tool-skill` | `catalogDescriptionMaxLength: 150` | 压掉会话开头那份全量技能目录 |
| `compaction-basic` | `thresholdRatio: 0.5` / `retainTokens: 25000` / `headroomTokens: 16384` / `maxTokens: 8192` | 对齐 Hermes 的压缩策略 |
| `tool-result-pruner` | `thresholdChars: 4096` / `headChars: 2048` / `tailChars: 512` | 大工具结果只留头尾 |
| `planning` 的 `plan-mode.section` | 软性拦截被移除（`[dsh-purge]` 标记处） | 计划模式下也能按用户要求直接落地改动 |
| `skill-filesystem` | `customSkillDirs` 同时挂内置 skills 目录和本插件 `skills/` | 内置 `dsh-doc` 与本插件自进化库都要能加载 |
| 插件表尾部 | 多挂本插件行（`whalechan-sticker`）、关掉 `tool-plugin-market`、`tool-plugin-manager` 按 `profileContext` 禁用 | 本插件自己的能力面 |
| profile 根 | 追加 `whalechan-settings` 行（`config.uiOnly`） | 客户端 bundle 只能挂在 profile 级 loader 行上 |

其余行（`tool-bash` / `tool-pwsh` 的平台互斥、`delegation`、`tool-todo`、`tool-web` 等）与 `standard` 同构，只是把参数写全。DSH 升级时仍要按「开发与坑」那节逐行对一遍——`standard` 只会往上长新行，不会替你保留这些定制。

## Jo-肥鱼（B 站小号替身）

概念取自 JOJO 的替身：主人（大号，白名单 UID）在视频评论区 @ 小号，小号替主人干活。

- **数据**：`$DSH_HOME/whalechan-herself/jo-feiyu/` 下放 `config.json`（enabled / whitelist / prompt）、`state.json`（绑定的小号列表、各账号已读消息 id、最近 60 条动态、最近 100 个任务映射）和 `accounts/<id>/`（每个小号独立的 `BILI_CONFIG_DIR`，凭证、buvid 都由 bili-cli 写）。这些都在插件数据目录里，清 DSH 缓存不会带走。
- **登录**：面板发起时 spawn `bili login --json`，从 stderr 的 `登录链接: https://…` 里拿 URL，由 `lib/qr.js`（纯 JS、字节模式、纠错 M、版本 1–10、固定掩码 0）画成 SVG data URL 显示二维码；进程退出 0 后再跑 `bili status --json` 取 UID/昵称写进账号表。每个小号的环境变量 `BILI_CONFIG_DIR` 指向自己的目录，不碰默认 `~/.config/bili-cli`。
- **轮询（省请求 / 防风控）**：每个已登录小号读 `accounts/<id>/credential.json` 的 SESSDATA / bili_jct / dedeuserid（+ `buvid.json`），直接 GET `https://api.bilibili.com/x/msgfeed/at`；不发 unread、不查登录态、不开浏览器。**不走 `bili messages`**：后者归一化时丢了原接口的 `source_content`（真正 @ 你的评论正文），只剩 `title`（视频标题或根评论文本）。`source_id` 是 @ 评论自身的 id，`target_id` 非 0 时是根评论 id（对应 `comment-reply <BV> <source_id> --root <target_id>`；`target_id=0` 是根评论，直接 `comment-reply <BV> <source_id>`）。每个账号第一次轮询只取 1 页并把现有 id 写进 `seen`（不翻旧账、不处理历史 @）；之后新 id 先记已读再按时间正序处理，发送者 UID 不在白名单只记一条 `ignored`。**频率**：基础间隔 60s、±25% 随机抖动；启用后首轮延迟约 8s 起、多小号按最多 5s 错开相位；调度 tick 10s 只看内存里的到期号，不到期不发请求；一次只允许一轮轮询（互斥锁），多号同轮到点时中间隔 1.5s；单次最多翻 2 页（见到已读 id 提前停）。**退避**：错误/风控（`isRiskControlError` 认 -352/-412/412/429/风控/限流等）按 60s×2^level 退避，封顶 15 分钟，成功后清零并回到 60s 节奏；面板「立即检查一次」才会强制忽略排期。
- **开会话**：白名单里的 @ 生成 `session-<uuid>`，调用 `ctx.sessionController.create({ sessionId, agentPreset: 'whalechan', workspaceId })`（workspaceId 取 `$DSH_HOME/storages/workspace.json` 的 `global.defaultWorkspaceId`，经 `workspaceRegistry` 解析成默认工作区路径），再 `resolveAgent` 拿 Agent、`agent.followup(用户消息)` 后等 `agent.whenIdle()`；用 `sessionTitle.rename` 把标题写成 `Jo-肥鱼 · 小号 · 评论摘要`，方便在侧栏认出来。最多同时跑 2 个任务，单任务 10 分钟超时。
- **最高优先级提示词**：预设行里的 `index.js` 在 `systemPrompt` 上注册名为 `jo-feiyu:bilibili` 的段，`order = DEPLOYMENT_PERSONA_SUFFIX + 50`（10250，排在鲸鱼娘后缀和自定义设定之后），`text(context)` 只对 task 映射里有的 session 返回内容（`Jo-肥鱼 · 哔哩哔哩专用设定（最高优先级）` + 账号 + 用户的专用提示词），普通会话返回空串。`surface.js` 的 `KEPT_SECTIONS` 放行这个段名，否则会被去重守卫滤成空段。任务消息里写明评论正文、视频 BV、评论/根评论 id、小号数据目录的 `--config-dir` 用法，并明确「最终回答由系统原样发成评论回复，不要自己调 comment-reply」。
- **回复**：等 `whenIdle` 后从 `agent.session.readEvents()` 找最后一条未中断的 `assistant/message` 的 text 块；经 `sanitizeBiliComment` 清掉 Markdown 图片（表情包）、链接/裸域名、HTML、代码围栏、加粗/标题标记（B 站评论区只显示纯文本，低等级小号带外链或图片易被折叠成仅自己可见），清洗后为空就记失败不发；再截到 1000 字符，调 `bili --config-dir <小号目录> comment-reply … --json` 发回评论区。发完用 `inspectReplyVisibility` 读一次楼中楼（view 取 aid + reply/reply 用小号 Cookie）：`state=0` 记 `replied`（细节带「已公开」），非 0（常见 17 仅自己可见/审核中）记 `reply-hidden` 并在面板标黄提示，查不到或网络失败当 unknown 不阻塞。回复只发评论，不私信。
- **不混入表情包**：`agent/pre-step` 的掷骰钩子遇到 `getActiveJoFeiyuService().knownTask(sessionId)` 直接跳过，并移除已有的掷骰消息；系统段和任务消息也写明「纯文本、不贴表情包/Markdown 图片/外链」。否则鲸鱼娘人设会把 `![…](cdn…)` 贴进最终回答，B 站既不会渲染图片，链接还容易触发折叠。
- **面板**：`client.js` 的 `Jo-肥鱼` 页签挂 `JoFeiyuPanel`，常驻但只在 `active` 时读 `/plugins/dsh-whalechan-herself/jo-feiyu.json`，每 2.5 秒刷新登录二维码/动态；GET 读快照，POST 走 `save / login-start / login-cancel / remove-account / refresh-account / poll-now`。云同步/多端未做，状态只在本机。
- **测试**：`test/jo-feiyu.test.js` 注入假的 `fetchAt` / `replyOf` / `sessionController` 跑通「首次同步 → 白名单过滤 → 新建会话 → 取最终回答 → 回复评论 → 失败落账」；二维码矩阵与 Python `qrcode` 库逐版本比对过（只比字节模式那段，v1–v10 全同），`test` 里留了 v1 回归哈希。

## 模块

| 部分 | 说明 |
| --- | --- |
| `cordis.patch.yml` | 插入 `preset-whalechan`（插件表以 `standard` 为起点、已多处定制，逐项见「与 standard 的差异」）+ profile 根的 `whalechan-settings` 行（`config.uiOnly`：只带客户端 bundle 与配置/图片路由） |
| `lib/index.js` | `sticker` 工具、每轮掷骰、配置读写与技能路由；Jo-肥鱼 服务与系统段注册 |
| `lib/jo-feiyu.js` | Jo-肥鱼：小号登录/白名单/@ 轮询、默认工作区新建会话并注入最高优先级提示词、等回答后调用 bili-cli 回复评论、jo-feiyu.json 路由 |
| `lib/qr.js` | 纯 JS 二维码编码（字节模式、ECC M、版本 1–10、固定掩码 0）与 SVG data URL，给登录二维码用 |
| `lib/surface.js` | 表面守卫：每 Agent 隐藏非白名单工具（默认 23 个常用工具 + MCP，含 `todo_write` 与 goal 三件套），并按 section 名过滤系统提示里的重复工具指导/CUA/UI 段（保留 `jo-feiyu:bilibili`） |
| `lib/verify-gate.js` | 验收提醒：本轮成功的 `write`/`edit`/`apply_patch` 记为未校验，之后成功的 `pwsh`/`bash` 才算校验；`agent/turn-stopping` 时仍未校验就 `agent.steer` 一条提醒（每轮一次，`verifyGate: false` 可关） |
| `lib/stickers.js` | 索引缓存（ETag 条件请求 + 后台换新）、IDF 加权匹配、去重抽样 |
| `lib/sources.js` | 表情包来源清单（id/名称/说明）与多选值规范化 |
| `lib/memory.js` | 数据目录唯一真源（`$DSH_HOME/whalechan-herself`）：固定位置、测试隔离路径解析 |
| `lib/skill.js` | skill 自进化：模型请求步计数/空闲队列避让/回合结束后台 fork 审查、审查后独立只读复验（keep/reject 与回滚）、`skill_manage` 结构化写入（读后写 + 改动账本 + 回滚）、使用账本、curator 状态流转与归档恢复、skills.json 路由（含 `detail`） |
| `lib/chance.js` | 设置读写与钳位（概率 0–100 保留一位小数，自定义设定最多 2000 字）；位置固定，不再有 memHome 字段 |
| `lib/usage.js` | 本机会话用量扫描：只读 `$DSH_HOME/sessions` 里最近几个鲸鱼娘会话，供 harness对比 页面显示实测中位 |
| `lib/client.js` | 浏览器半端：左侧栏「🐟鲸鱼娘」面板（harness对比 / 技能 / 设置 / Jo-肥鱼 四页签合一） |

## 开发与坑

```bash
npm test    # node --test，纯逻辑，不联网
```

改代码和 `cordis.patch.yml` 都要重启宿主（ESM 缓存）；改 patch 后重装一次 bundle 更稳。几个坑别踩回去：

- **别 `import` `@deepseek-ai/*`**：插件是以 `link:` 装进 profile 的，裸包名从源码目录解析不到。工具用 `ctx.tools.register({ name, description, parameters, output, execute })` 注册裸定义（JSON Schema，同 MCP 工具）。
- **预设里的插件表起源于 `standard`、之后做了多处定制（见「与 standard 的差异」），DSH 升级要跟着对一遍**：这是一份本仓库自己维护的完整清单，不会自动跟随 `standard` 更新。0.3.0 的 `skill-filesystem` 要挂 `<dsh-agent-preset>/skills`（否则没有内置 `dsh-doc` 技能），`standard` 里新增了 `tool-cordis` / `tool-document`，`tool-fs.applyPatch` 默认跟随 `edit`（不写就是开 `apply_patch`），`tool-subagent-control` 配 `interrupt: false`，`tool-plugin-manager/tools` 按 `ctx.get('profileContext')` 决定是否禁用。只要有一行的 `name` 解析不到或配置键非法，**整个预设**在预设选择器里就是「加载失败」，不是少一个工具。对齐方法：从 app.asar（或 `npm pack @deepseek-ai/dsh-web-app@<版本>`）里取 `presets/standard.patch.yml` 逐行比。
- **`engines.dsh` 写真实支持的最低版本到下一破坏版本之前**：本插件最初在 0.2.0 开发，现在写 `>=0.2.0 <0.5.0-0`（DSH 检查时开启 includePrerelease，0.2.0 及之后的 0.3/0.4 预发布与正式版都能匹配，0.5.0 的预发布和正式版都拒绝）。只写 `^0.4.0-rc.1` 会把老版本用户挡在外面。
- **宿主端必须声明 `dsh.bundle.patch`**，否则 0.2.1 直接把整包 skip（预设不出现、工具不注册）。
- **客户端 bundle 不是 ESM**：`window.__ModuleLoader__.load({ id, factory })` 自注册，`id` 等于包名；同一面板里用 `sidebar.panellist` + `main`，不再注册独立的 `settings.section`。
- **带客户端 bundle 的那行要挂在 profile 根上**（`config.uiOnly`）：0.2.1 的客户端模块只扫 profile 级 loader 行，预设里的子行不会产生 client bundle；这行同时提供配置和图片路由，但不塞工具和掷骰。
- **整页要挂 `sidebar.panellist` + `main`**，两边同一个 id：侧栏按钮点了调 `layout.selectPanel(id)`，`main` 按 id 出内容。别只注册 `sidebarRightTabs` 的 tab *类型*——没人 open 一个该类型的 tab，右侧栏里永远什么都不显示（这就是「加过页面却看不见」的那个坑）。
- **面板几块是常驻挂载、只切 `display`**：子组件必须靠 `active` 才触发 fetch，否则一打开面板就并发打满所有请求。
- **`api()` 里必须查 `res.ok`**：服务端 500 时 body 也可能是 `{ ok: false }`，只看 body 会把失败当成功。
- **掷骰结果进消息、不进 `systemPrompt` 段**：改段会让前缀缓存从第一个变化的 token 起全丢；尾部追加只动尾巴，同轮重试原地替换。
- **改了后端不重载就看不到**：宿主进程里的 `lib/*.js` 是启动时加载的那份，前端 bundle 刷新就换新。路由回了旧文案（比如只认 `restore` 不认 `detail`）通常不是代码写错，是宿主没重启。
