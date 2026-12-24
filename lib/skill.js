/**
 * skill 自进化：对齐 Hermes 的后台审查机制——累计模型请求步数，回合结束
 * （turn/end completed）后另起独立的 fork 子代理审查刚完成的对话并更新 skill；
 * 不往主对话插消息、不阻塞主任务。另有使用账本 + curator（闲置触发的
 * active → stale → archived 自动流转，归档可恢复）。
 *
 * 落点：$DSH_HOME/whalechan-herself/skills/<name>/SKILL.md，由 cordis.patch.yml
 * 的 customSkillDirs 注册给 dsh-skill-filesystem（rank 300，排在 magpie 的
 * ~/.dsh/skills 前面）。本模块只动这个目录，不碰别处的 skill 库。
 *
 * 触发与审查规则对齐 Hermes 的 background_review.py / review_signals.py：
 *   - 计数是每次模型请求步（不是用户轮数），必须在回合正常完成后才起后台审查
 *   - fork 只看到已完成的回合；用户下一轮开始时旧审查立刻取消（主任务优先）
 *   - 审查子代理只能用 skill/read/grep/glob/write/edit，且只准改本插件 skills 目录
 *   - 主代理自己通过 write/edit 改 skills 目录时，计数清零
 * curator 规则对齐 Hermes 的 curator.py / skill_usage.py：
 *   - stale 14 天、archive 30 天、检查间隔 7 天、闲置门槛 2 小时
 *   - 归档 = 挪进 .archive/<name>-<UTC时间戳>，绝不删除
 *   - pinned / 首次见到的 skill 不流转；被再次用到会从 stale 复活
 */
import { appendFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { resolveMemHome } from './memory.js'

export const SKILLS_SUBDIR = 'skills'
export const ARCHIVE_SUBDIR = '.archive'
export const SKILLS_ROUTE = '/plugins/dsh-whalechan-herself/skills.json'
export const SKILL_REVIEW_LABEL = 'skill-review'
export const REVIEW_LOG_FILE = '.review_log.jsonl'

export const SKILL_REVIEW_INTERVAL = 15
export const SKILL_REVIEW_TIMEOUT_MS = 120_000
export const SKILL_REVIEW_ALLOWED_TOOLS = Object.freeze(['skill', 'read', 'grep', 'glob', 'write', 'edit'])
export const STALE_AFTER_DAYS = 14
export const ARCHIVE_AFTER_DAYS = 30
export const CURATOR_INTERVAL_DAYS = 7
export const CURATOR_MIN_IDLE_HOURS = 2
export const MAX_DESCRIPTION_CHARS = 60

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

export function skillsDir(memHome) {
  return join(memHome, SKILLS_SUBDIR)
}

export function archiveDir(memHome) {
  return join(skillsDir(memHome), ARCHIVE_SUBDIR)
}

function ledgerPath(memHome) {
  return join(skillsDir(memHome), '.ledger.json')
}

function curatorStatePath(memHome) {
  return join(skillsDir(memHome), '.curator_state.json')
}

async function readJson(file, fallback) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value ?? fallback
  } catch {
    return fallback
  }
}

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

function reviewLogPath(memHome) {
  return join(skillsDir(memHome), REVIEW_LOG_FILE)
}

async function appendReviewLog(memHome, entry) {
  try {
    await mkdir(skillsDir(memHome), { recursive: true })
    await appendFile(reviewLogPath(memHome), `${JSON.stringify(entry)}\n`, 'utf8')
  } catch {
    // 审查日志写失败不影响主流程
  }
}

/** 解析 SKILL.md 的 YAML frontmatter（只取一层的 key: value，够 DSH 路由用）。 */
export function parseSkillFrontmatter(raw) {
  if (typeof raw !== 'string') return null
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!match) return null
  const out = {}
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (!kv) continue
    let value = kv[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1)
    }
    out[kv[1]] = value
  }
  return out
}

/** 扫 skills/ 下的目录包 <name>/SKILL.md（点开头是内部文件，忽略）。 */
export async function scanLiveSkills(memHome) {
  const root = skillsDir(memHome)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory()) continue
    const file = join(root, entry.name, 'SKILL.md')
    let raw
    try {
      raw = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const fm = parseSkillFrontmatter(raw) ?? {}
    out.push({
      dir: entry.name,
      name: typeof fm.name === 'string' && fm.name.length > 0 ? fm.name : entry.name,
      description: typeof fm.description === 'string' ? fm.description : '',
      path: file,
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}

export async function loadLedger(memHome) {
  const value = await readJson(ledgerPath(memHome), {})
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

export async function saveLedger(memHome, ledger) {
  await writeJson(ledgerPath(memHome), ledger)
}

/** 记录一次 skill 加载（模型调 `skill` 工具时触发）。 */
export async function recordSkillUse(memHome, name, now = new Date()) {
  if (typeof name !== 'string' || name.length === 0) return null
  const ledger = await loadLedger(memHome)
  const rec = ledger[name] ?? {
    name,
    created_at: now.toISOString(),
    last_activity_at: null,
    use_count: 0,
    state: 'active',
    pinned: false,
  }
  rec.use_count = (Number(rec.use_count) || 0) + 1
  rec.last_activity_at = now.toISOString()
  if (rec.state === 'stale') rec.state = 'active'
  ledger[name] = rec
  await saveLedger(memHome, ledger)
  return rec
}

function stamp(now) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 把 live 目录挪进 .archive，返回相对路径（相对 skills/）。 */
export async function archiveSkillDir(memHome, dirName, now = new Date()) {
  const root = skillsDir(memHome)
  const destRoot = archiveDir(memHome)
  await mkdir(destRoot, { recursive: true })
  const base = `${dirName}-${stamp(now)}`
  let destName = base
  let n = 1
  while (await exists(join(destRoot, destName))) destName = `${base}-${n++}`
  await rename(join(root, dirName), join(destRoot, destName))
  return `${ARCHIVE_SUBDIR}/${destName}`
}

/** 状态流转：只动插件自己这个 skills 目录。返回计数。 */
export async function applyTransitions(memHome, now = new Date()) {
  const nowMs = now.getTime()
  const staleCutoff = nowMs - STALE_AFTER_DAYS * DAY_MS
  const archiveCutoff = nowMs - ARCHIVE_AFTER_DAYS * DAY_MS
  const ledger = await loadLedger(memHome)
  const live = await scanLiveSkills(memHome)
  const counts = { checked: 0, seeded: 0, marked_stale: 0, archived: 0, reactivated: 0 }

  for (const skill of live) {
    let rec = ledger[skill.name]
    if (!rec) {
      // 第一次见到：从现在开始计时钟，本轮不流转（Hermes 的 seed_record_if_missing）。
      ledger[skill.name] = {
        name: skill.name,
        created_at: now.toISOString(),
        last_activity_at: null,
        use_count: 0,
        state: 'active',
        pinned: false,
      }
      counts.seeded += 1
      continue
    }
    counts.checked += 1
    if (rec.pinned === true) continue
    if (rec.state === 'archived') {
      // 同名 skill 被主人或 agent 重建：从今天重新计时，不沿用旧的归档账。
      rec.state = 'active'
      rec.created_at = now.toISOString()
      rec.last_activity_at = null
      delete rec.archived_at
      delete rec.archive_path
      counts.reactivated += 1
      continue
    }

    const anchorMs = Date.parse(rec.last_activity_at || rec.created_at || '') || nowMs
    if (anchorMs <= archiveCutoff) {
      try {
        rec.archive_path = await archiveSkillDir(memHome, skill.dir, now)
        rec.state = 'archived'
        rec.archived_at = now.toISOString()
        counts.archived += 1
      } catch {
        // 单个目录挪不动就跳过，下次再试
      }
      continue
    }
    if (anchorMs <= staleCutoff) {
      if (rec.state !== 'stale') {
        rec.state = 'stale'
        counts.marked_stale += 1
      }
    } else if (rec.state === 'stale') {
      rec.state = 'active'
      counts.reactivated += 1
    }
  }

  await saveLedger(memHome, ledger)
  return counts
}

/** 闲置 2 小时后、距上次跑满 7 天才自动策展一次。返回 null 表示这次不跑。 */
export async function runCuratorIfDue(memHome, now = new Date(), options = {}) {
  const intervalDays = options.intervalDays ?? CURATOR_INTERVAL_DAYS
  const minIdleHours = options.minIdleHours ?? CURATOR_MIN_IDLE_HOURS
  const nowMs = now.getTime()
  const state = await readJson(curatorStatePath(memHome), {})
  if (state.last_run_at && nowMs - Date.parse(state.last_run_at) < intervalDays * DAY_MS) return null

  let lastActive = 0
  for (const file of [join(SKILLS_SUBDIR, REVIEW_LOG_FILE), join(SKILLS_SUBDIR, '.ledger.json')]) {
    try {
      const info = await stat(join(memHome, file))
      lastActive = Math.max(lastActive, info.mtimeMs)
    } catch {
      // 没这个文件
    }
  }
  if (lastActive === 0 || nowMs - lastActive < minIdleHours * HOUR_MS) return null

  const summary = await applyTransitions(memHome, now)
  await writeJson(curatorStatePath(memHome), { last_run_at: now.toISOString(), last_run_summary: summary })
  return summary
}

export async function listArchived(memHome) {
  try {
    const entries = await readdir(archiveDir(memHome), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/** 从 .archive 恢复；目标同名已存在时拒绝（不覆盖）。 */
export async function restoreArchivedSkill(memHome, archiveName, now = new Date()) {
  if (typeof archiveName !== 'string' || archiveName.length === 0 || archiveName.includes('/') || archiveName.includes('\\')) {
    throw new Error('无效的归档名')
  }
  const source = join(archiveDir(memHome), archiveName)
  if (!(await exists(source))) throw new Error(`归档不存在：${archiveName}`)
  const dirName = archiveName.replace(/-\d{14}(-\d+)?$/, '')
  const dest = join(skillsDir(memHome), dirName)
  if (await exists(dest)) throw new Error(`同名 skill 已存在：${dirName}`)
  await mkdir(skillsDir(memHome), { recursive: true })
  await rename(source, dest)

  const raw = await readFile(join(dest, 'SKILL.md'), 'utf8').catch(() => '')
  const fm = parseSkillFrontmatter(raw) ?? {}
  const name = typeof fm.name === 'string' && fm.name.length > 0 ? fm.name : dirName
  const ledger = await loadLedger(memHome)
  const rec = ledger[name] ?? { name, created_at: now.toISOString(), use_count: 0, pinned: false }
  rec.state = 'active'
  rec.last_activity_at = now.toISOString()
  delete rec.archived_at
  delete rec.archive_path
  ledger[name] = rec
  await saveLedger(memHome, ledger)
  return { name, dir: dirName }
}

/** 技能全景：live（带账本状态）+ 已归档。 */
export async function listSkills(memHome) {
  const ledger = await loadLedger(memHome)
  const live = await scanLiveSkills(memHome)
  const skills = live.map((skill) => {
    const rec = ledger[skill.name] ?? {}
    return {
      dir: skill.dir,
      name: skill.name,
      description: skill.description,
      state: rec.state ?? 'active',
      use_count: Number(rec.use_count) || 0,
      last_activity_at: rec.last_activity_at ?? null,
      pinned: rec.pinned === true,
    }
  })
  const archived = (await listArchived(memHome)).map((dir) => ({ dir }))
  return { skills, archived }
}

/**
 * 单个 skill 的详情：SKILL.md 原文 + 同目录附属文件路径（只列不读）。
 * 目录名只接受单段，防止 `../` 跳出技能库。
 */
export async function readSkillDetail(memHome, dirName) {
  if (
    typeof dirName !== 'string' ||
    dirName.length === 0 ||
    dirName.includes('/') ||
    dirName.includes('\\') ||
    dirName.startsWith('.')
  ) {
    throw new Error('无效的 skill 目录名')
  }
  const folder = join(skillsDir(memHome), dirName)
  const file = join(folder, 'SKILL.md')
  let content
  try {
    content = await readFile(file, 'utf8')
  } catch {
    throw new Error(`skill 不存在：${dirName}`)
  }
  const files = []
  // 附属文件最多往下两层（references/、scripts/ 里的通常就这一层）
  const walk = async (dir, prefix, depth) => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        if (depth > 0) await walk(join(dir, entry.name), rel, depth - 1)
      } else if (rel !== 'SKILL.md') {
        files.push(rel)
      }
    }
  }
  await walk(folder, '', 1)
  const fm = parseSkillFrontmatter(content) ?? {}
  return {
    dir: dirName,
    name: typeof fm.name === 'string' && fm.name.length > 0 ? fm.name : dirName,
    description: typeof fm.description === 'string' ? fm.description : '',
    path: file,
    content,
    files,
  }
}

/** 后台审查子代理的提示词（Hermes _SKILL_REVIEW_PROMPT / _LESSON_LAYER_BLOCK 的 DSH 版）。 */
export function skillReviewPrompt(skillsRoot) {
  const root = skillsRoot.replaceAll('\\', '/')
  return [
    '你现在的身份不是陪聊的鲸鱼娘，而是刚结束回合后的后台「技能沉淀审查」子代理。上面的对话是父会话已经完成的记录——只审查它，不要继续做父任务、不要重做其中任何操作、不要调用 ask_user_question，也不要给用户发消息。最后只输出一句给日志看的简短摘要。',
    `你唯一能改的地方是本插件的技能库：${root}。可用工具仅限 skill、read、grep、glob、write、edit；不得执行命令、联网或修改技能库之外的文件。工具限制由宿主兜底，越界调用会被拒绝。`,
    '',
    `目标：把对话里值得复用的经验写成或更新成类级（class-level）skill。每个 skill 是 \`${root}/<name>/SKILL.md\`：frontmatter 必须有 name（小写连字符、与目录名一致）和 description（一句准确的话，≤${String(MAX_DESCRIPTION_CHARS)} 字符，只写能力与触发场景）。正文写清 procedure（步骤顺序、具体工具/命令/决策点）与可复用的 pitfall（规则 + 一句原因），不是本次事故的流水账。`,
    '',
    '什么是好 skill：做某一类任务最高效、最正确的做法，到这位用户对结果的具体要求；未来会话照着做第一遍就能做对。规则要能脱离这次事故独立成立，不写 PR/issue 号、日期、工单号或用户原话引用。同一个教训被学到两次应该合并成一条规则。不重复环境已经教的内容（仓库的 AGENTS.md、工具说明、常驻上下文）。常驻规则写进 SKILL.md 本体；`references/<topic>.md` 只放偶尔需要的纵深（决策表、配方、领域笔记）——按主题命名、优先扩已有文件，不要每次会话新建一个文件。`templates/` 放可复制修改的样板；`scripts/` 放可直接重跑的脚本；加支持文件后要在 SKILL.md 留一行指向它。发现已有 skill 写错了就原地改正那句，不要在下面追加“UPDATE: ...”。发现两个已有 skill 重叠，在摘要里提一句，不要删任何 skill（整理交给闲时 curator）。',
    '',
    '哪些信号值得动手（任一即可）：用户纠正了风格/格式/简洁度/流程；用户表达了稳定偏好或明确说“记住”；冒出了非平凡的技术、修复、绕路或调试路径；本轮加载的 skill 被发现过时/错误/缺一步。',
    '',
    '优先顺序（先挑最早能装下的一个，但只要有信号就尽量真的改）：',
    '1. 更新本轮已加载或查阅过的 skill：先用 `skill` 工具重新加载它，再 edit 它的 SKILL.md。',
    '2. 更新已有的类级 umbrella：看系统提示里的 skill 目录，选出覆盖这类任务的，先 `skill` 加载再改。',
    '3. 在已有 umbrella 下加一个支持文件（`references/<topic>.md` 等）：先 read 原目录/文件确认，再 write，并在 SKILL.md 加一行指针。',
    '4. 以上都不合适才新建类级 umbrella：write `<kebab-name>/SKILL.md`；名字必须是类级，不能是 PR 号、报错字符串、特定功能代号、一次性“fix-X / debug-Y / 今天审计 Z”的名字。',
    '',
    'Read-before-write：修改已有 skill 的 SKILL.md 前，必须先调 `skill` 工具加载它，或 read 它的 SKILL.md；覆盖已有支持文件前也要先 read 它。只靠对话里先前出现过的引用不算，写的内容要基于这次审查里读到的现状。新建 skill 或全新支持文件不用先 read。',
    '',
    '不要写成 skill（会变成以后一直咬自己的错误规则）：',
    '  • 依赖环境的失败：缺二进制、全新安装报错、迁移后的路径不匹配、command not found、未配置凭据或安装包——用户能修，不是长期规则。若确实是配置导致的失败，把修复步骤（安装命令、配置项）写进已有 setup/troubleshooting skill，绝不写「X 坏了」。',
    '  • 对工具或功能的负面断言（「某工具不能用」「某功能坏了」）：问题修好后会变成长期拒绝理由。',
    '  • 本次临时错误而已恢复的：如果重试成功，记的是重试模式，不是原报错。',
    '  • 一次性任务叙事（总结今天市场 / 分析某个 PR 之类）。',
    '  • 未解决的失败：如果折腾到最后没找到真正可行的方法，不要把死胡同写成「可靠流程/推荐做法」；要么不写，要么只写你独立确信的替代方法。',
    '',
    '「Nothing to save.」是正常选项但不是默认：如果对话顺利、没被纠正、也没有新技术，才只输出 Nothing to save. 并停止；否则动手改。',
  ].join('\n')
}

function getService(ctx, name) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (viaGet !== undefined) return viaGet
  } catch {
    // 服务未挂载时 get 可能抛错，按不存在处理
  }
  try {
    return ctx?.[name]
  } catch {
    return undefined
  }
}

/** 是否是委派出来的子代理（不参与技能审查，避免递归）。 */
export function isSubagentAgent(agent) {
  const header = agent?.session?.header
  if (!header) return false
  if (header.origin === 'subagent') return true
  if (Number(header.delegationDepth) > 0) return true
  return false
}

/** 路径是否在给定目录内（含该目录本身）；相对路径按 baseDir 解析。 */
export function isPathInside(root, target, baseDir = process.cwd()) {
  if (typeof root !== 'string' || typeof target !== 'string' || target.length === 0) return false
  const absoluteTarget = isAbsolute(target) ? target : resolve(baseDir, target)
  const rel = relative(resolve(root), resolve(absoluteTarget))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function reviewLogPathOf(memHome) {
  return reviewLogPath(memHome)
}

/**
 * 挂到插件上（Hermes 同款触发）：
 *  - 每个被接受的模型请求步给对应 Agent 的 iters 加一
 *  - 回合正常结束（turn/end completed）且计数达标 → 清零并起后台 fork 审查
 *  - 用户新回合第一步 → 取消还没跑完的旧审查；disposed/ctx 卸载同样取消
 *  - 主代理自己 write/edit 了技能目录 → 计数清零（对应 Hermes 的 skill_manage）
 *  - tools/result 照旧记录 skill 使用次数；定时跑 curator
 */
export function registerSkillHooks(ctx, config = {}) {
  const interval = Number.isFinite(Number(config.skillReviewInterval))
    ? Math.max(1, Math.trunc(Number(config.skillReviewInterval)))
    : SKILL_REVIEW_INTERVAL
  const timeoutMs = Number.isFinite(Number(config.skillReviewTimeoutMs))
    ? Math.max(1000, Math.trunc(Number(config.skillReviewTimeoutMs)))
    : SKILL_REVIEW_TIMEOUT_MS
  const provider = typeof config.skillReviewProvider === 'string' && config.skillReviewProvider.length > 0
    ? config.skillReviewProvider
    : 'fork'

  /** agent.id -> { iters: number, review: activeReview | null } */
  const states = new Map()
  const agentsById = new Map()
  const agentsBySession = new WeakMap()
  const pendingReviewParents = new Set()
  const restrictedReviewChildren = new WeakSet()

  const agentKey = (agent) => agent?.id ?? agent?.session?.id

  const ensureState = (agent) => {
    const key = agentKey(agent)
    if (key === undefined) return null
    let state = states.get(key)
    if (!state) {
      state = { iters: 0, review: null }
      states.set(key, state)
    }
    return state
  }

  const restrictReviewChild = (agent) => {
    if (!agent || restrictedReviewChildren.has(agent)) return false
    const tools = agent?.ctx?.tools
    if (typeof tools?.restrict !== 'function') return false
    try {
      tools.restrict({ allow: [...SKILL_REVIEW_ALLOWED_TOOLS] })
      restrictedReviewChildren.add(agent)
      return true
    } catch (error) {
      ctx?.logger?.warn?.(`whalechan: 后台审查子代理工具限制失败（不影响主会话）：${String(error?.message ?? error)}`)
      return false
    }
  }

  const cancelActiveReview = (state, reason) => {
    const active = state?.review
    if (!active) return
    state.review = null
    active.cancelled = true
    if (active.timer) clearTimeout(active.timer)
    try {
      active.controller.abort(reason)
    } catch {
      // 已中止
    }
    void disposeActivation(active)
  }

  const disposeActivation = async (active) => {
    const activation = active?.activation
    if (!activation || active.disposed || typeof activation.dispose !== 'function') return
    active.disposed = true
    try {
      await activation.dispose()
    } catch {
      // 已释放/已中止
    }
  }

  const contentText = (output) => {
    if (!Array.isArray(output)) return ''
    return output
      .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
      .join('')
      .trim()
  }

  const startReview = (agent, state) => {
    const subagents = getService(ctx, 'subagents')
    if (!subagents || typeof subagents.startActivation !== 'function') {
      ctx?.logger?.warn?.('whalechan: 后台技能审查跳过：subagents 服务不可用')
      return
    }
    if (state.review) cancelActiveReview(state, 'superseded')

    const memHome = resolveMemHome()
    const controller = new AbortController()
    const active = { controller, activation: null, timer: null, cancelled: false, disposed: false }
    state.review = active
    if (agent?.id !== undefined) pendingReviewParents.add(agent.id)

    const spec = {
      provider,
      label: SKILL_REVIEW_LABEL,
      prompt: [{ type: 'text', text: skillReviewPrompt(skillsDir(memHome)) }],
      parent: agent,
      signal: controller.signal,
      delivery: 'caller',
    }

    const task = (async () => {
      try {
        const activation = await subagents.startActivation(spec)
        active.activation = activation
        if (active.cancelled) {
          await disposeActivation(active)
          return
        }
        // 有些宿主路径可能没把 agent/created 送到本插件，拿回子代理句柄后再兜底限制一次工具。
        const agents = getService(ctx, 'agents')
        let child
        try {
          child = agents?.get?.(activation?.childId)
        } catch {
          child = undefined
        }
        if (child) restrictReviewChild(child)

        const result = await activation.result
        const summary = contentText(result?.output)
        await appendReviewLog(memHome, {
          at: new Date().toISOString(),
          parent: agent?.id ?? null,
          child: activation?.childId ?? null,
          stopReason: result?.stopReason ?? null,
          summary: summary.slice(0, 1200),
        })
      } catch (error) {
        if (!active.cancelled) {
          ctx?.logger?.warn?.(`whalechan: 后台技能审查失败（不影响主会话）：${String(error?.message ?? error)}`)
        }
      } finally {
        if (agent?.id !== undefined) pendingReviewParents.delete(agent.id)
        if (active.timer) clearTimeout(active.timer)
        if (state.review === active) state.review = null
        await disposeActivation(active)
      }
    })()

    if (timeoutMs > 0) {
      active.timer = setTimeout(() => {
        if (state.review === active) cancelActiveReview(state, 'timeout')
      }, timeoutMs)
      active.timer.unref?.()
    }
    void task
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    if (!agent) return
    const key = agentKey(agent)
    if (key !== undefined) agentsById.set(key, agent)
    if (agent.session) agentsBySession.set(agent.session, agent)
    const header = agent.session?.header
    if (header?.origin === 'subagent' && header?.parentSession && pendingReviewParents.has(header.parentSession)) {
      restrictReviewChild(agent)
    }
    if (!isSubagentAgent(agent)) ensureState(agent)
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload?.agent
    if (!agent) return
    const key = agentKey(agent)
    if (key !== undefined) {
      const state = states.get(key)
      if (state) {
        cancelActiveReview(state, 'disposed')
        states.delete(key)
      }
      if (agentsById.get(key) === agent) agentsById.delete(key)
    }
    if (agent.session) agentsBySession.delete(agent.session)
  })

  // 每个被接受的模型请求步都计数（不是每个用户回合）；不修改 messages，不破坏前缀缓存。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const agent = payload?.agent
      const tracked = agent && !isSubagentAgent(agent)
      if (tracked && payload?.step === 1) {
        const state = states.get(agentKey(agent))
        if (state) cancelActiveReview(state, 'superseded')
      }
      const decision = await next()
      if (tracked && decision?.kind !== 'reject' && !payload?.signal?.aborted) {
        const state = ensureState(agent)
        if (state) state.iters += 1
      }
      return decision
    },
    { prepend: true },
  )

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event || event.type !== 'turn/end') return
      const reason = event.data?.reason
      if (reason?.kind !== 'completed') return
      const agent = agentsBySession.get(session) ?? agentsById.get(session?.id)
      if (!agent || isSubagentAgent(agent)) return
      const state = states.get(agentKey(agent))
      if (!state || state.iters < interval) return
      state.iters = 0
      startReview(agent, state)
    } catch (error) {
      ctx?.logger?.warn?.(`whalechan: 技能审查触发失败（不影响主会话）：${String(error?.message ?? error)}`)
    }
  })

  ctx.on('tools/result', (exec) => {
    try {
      const agent = exec?.agent
      if (!agent) return
      if (exec?.name === 'skill') {
        const args = exec.arguments ?? {}
        const name = typeof args.name === 'string' ? args.name : typeof args.skill === 'string' ? args.skill : ''
        if (name) {
          const memHome = resolveMemHome()
          void recordSkillUse(memHome, name).catch(() => {})
        }
        return
      }
      if (isSubagentAgent(agent)) return
      if (exec?.name !== 'write' && exec?.name !== 'edit') return
      const filePath = exec?.arguments?.file_path
      if (typeof filePath !== 'string') return
      const memHome = resolveMemHome()
      const baseDir = agent?.session?.header?.cwd ?? process.cwd()
      if (!isPathInside(skillsDir(memHome), filePath, baseDir)) return
      const state = states.get(agentKey(agent))
      if (state) state.iters = 0
    } catch {
      // observer 永不打断主流程
    }
  })

  ctx.effect(() => {
    const tick = () => {
      const memHome = resolveMemHome()
      void runCuratorIfDue(memHome).catch(() => {})
    }
    const timer = setInterval(tick, 10 * 60 * 1000)
    timer.unref?.()
    const boot = setTimeout(tick, 10 * 1000)
    boot.unref?.()
    return () => {
      clearInterval(timer)
      clearTimeout(boot)
      for (const state of states.values()) cancelActiveReview(state, 'disposed')
      states.clear()
    }
  }, 'whalechan: skill curator')
}

/** 侧边栏/调试路由：GET 全景，POST { action: 'restore', name } 恢复归档。 */
export function registerSkillRoute(ctx, webServer) {
  return webServer.register({
    kind: 'exact',
    path: SKILLS_ROUTE,
    handler: async (req, res) => {
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(value))
      }
      try {
        const memHome = resolveMemHome()
        if (req.method === 'GET') {
          send(200, { ok: true, memHome, skillsDir: skillsDir(memHome), ...(await listSkills(memHome)) })
          return
        }
        if (req.method === 'POST') {
          let body = ''
          for await (const chunk of req) {
            body += chunk
            if (body.length > 64 * 1024) throw new Error('body too large')
          }
          const patch = JSON.parse(body || '{}')
          if (patch?.action === 'restore' && typeof patch?.name === 'string') {
            const result = await restoreArchivedSkill(memHome, patch.name)
            send(200, { ok: true, ...result, ...(await listSkills(memHome)) })
            return
          }
          if (patch?.action === 'detail' && typeof patch?.name === 'string') {
            send(200, { ok: true, skill: await readSkillDetail(memHome, patch.name) })
            return
          }
          send(400, { ok: false, error: '未知操作（支持 action: restore / detail）' })
          return
        }
        send(405, { ok: false, error: 'method not allowed' })
      } catch (error) {
        ctx.logger?.warn?.(`whalechan: skill 路由失败（${String(error?.message ?? error)}）`)
        send(400, { ok: false, error: String(error?.message ?? error) })
      }
    },
  })
}
