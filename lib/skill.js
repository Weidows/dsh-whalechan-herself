/**
 * skill 自进化：对齐 Hermes 的后台审查机制——累计模型请求步数，回合结束
 * （turn/end completed）后另起独立的 fork 子代理审查刚完成的对话并更新 skill；
 * 不往主对话插消息、不阻塞主任务。另有使用账本 + curator（闲置触发的
 * active → stale → archived 自动流转，归档可恢复）。
 *
 * 写入走 `skill_manage` 工具，不给审查子代理 write/edit：
 *   - 覆盖已有文件前必须先 read 过它，且读完之后文件没再变（mtime 比对）
 *   - 每次改动把原文记进 .skill_ledger.jsonl，可按文件回滚
 *   - 只认 SKILL.md 与 references/ templates/ scripts/ 下的路径
 *
 * 起审查前先入空闲队列（对齐 Hermes review_idle_queue.py）：回合结束后静默
 * 15s 才 fork，期间用户开新回合就把静默窗口重新计时，超过 30 分钟不再等。
 *
 * 落点：$DSH_HOME/whalechan-herself/skills/<name>/SKILL.md，由 cordis.patch.yml
 * 的 customSkillDirs 注册给 dsh-skill-filesystem（rank 300，排在 magpie 的
 * ~/.dsh/skills 前面）。本模块只动这个目录，不碰别处的 skill 库。
 *
 * 触发与审查规则对齐 Hermes 的 background_review.py / review_signals.py：
 *   - 计数是每次模型请求步（不是用户轮数），必须在回合正常完成后才起后台审查
 *   - fork 只看到已完成的回合；用户下一轮开始时旧审查立刻取消（主任务优先）
 *   - 审查子代理只能用 skill/read/grep/glob/skill_manage，写入一律经结构化工具
 *   - 主代理自己通过 skill_manage / write / edit 改 skills 目录时，计数清零
 * curator 规则对齐 Hermes 的 curator.py / skill_usage.py：
 *   - stale 14 天、archive 30 天、检查间隔 7 天、闲置门槛 2 小时
 *   - 归档 = 挪进 .archive/<name>-<UTC时间戳>，绝不删除
 *   - pinned / 首次见到的 skill 不流转；被再次用到会从 stale 复活
 */
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { resolveMemHome } from './memory.js'
import { unknownAllowedNames } from './surface.js'

export const SKILLS_SUBDIR = 'skills'
export const ARCHIVE_SUBDIR = '.archive'
export const SKILLS_ROUTE = '/plugins/dsh-whalechan-herself/skills.json'
export const SKILL_REVIEW_LABEL = 'skill-review'
export const SKILL_VERIFY_LABEL = 'skill-review-verify'
export const REVIEW_LOG_FILE = '.review_log.jsonl'

export const SKILL_REVIEW_INTERVAL = 15
export const SKILL_REVIEW_TIMEOUT_MS = 120_000
export const SKILL_MANAGE_TOOL = 'skill_manage'
export const SKILL_REVIEW_ALLOWED_TOOLS = Object.freeze(['skill', 'read', 'grep', 'glob', SKILL_MANAGE_TOOL])
/** 独立复验子代理只读：不改库，只对审查留下的账本改动给 keep/reject。 */
export const SKILL_VERIFY_ALLOWED_TOOLS = Object.freeze(['skill', 'read', 'grep', 'glob'])
export const REVIEW_IDLE_SETTLE_MS = 15_000
export const REVIEW_IDLE_MAX_AGE_MS = 30 * 60 * 1000
export const REVIEW_IDLE_POLL_MS = 5_000
export const WRITE_LEDGER_FILE = '.skill_ledger.jsonl'
export const WRITE_LEDGER_MAX_BYTES = 4 * 1024 * 1024
export const WRITE_LEDGER_KEEP_LINES = 1000
export const SKILL_MANAGE_MAX_CONTENT = 512 * 1024
export const SKILL_SUPPORT_DIRS = Object.freeze(['references', 'templates', 'scripts'])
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
    `你唯一能改的地方是本插件的技能库：${root}。可用工具仅限 skill、read、grep、glob、skill_manage；不得执行命令、联网或修改技能库之外的文件。写入必须用 skill_manage（action: write / patch / remove / rollback），它只认 SKILL.md 与 references/ templates/ scripts/ 下的文件。工具限制由宿主兜底，越界调用会被拒绝。`,
    '',
    `目标：把对话里值得复用的经验写成或更新成类级（class-level）skill。每个 skill 是 \`${root}/<name>/SKILL.md\`：frontmatter 必须有 name（小写连字符、与目录名一致）和 description（一句准确的话，≤${String(MAX_DESCRIPTION_CHARS)} 字符，只写能力与触发场景）。正文写清 procedure（步骤顺序、具体工具/命令/决策点）与可复用的 pitfall（规则 + 一句原因），不是本次事故的流水账。`,
    '',
    '什么是好 skill：做某一类任务最高效、最正确的做法，到这位用户对结果的具体要求；未来会话照着做第一遍就能做对。规则要能脱离这次事故独立成立，不写 PR/issue 号、日期、工单号或用户原话引用。同一个教训被学到两次应该合并成一条规则。不重复环境已经教的内容（仓库的 AGENTS.md、工具说明、常驻上下文）。常驻规则写进 SKILL.md 本体；`references/<topic>.md` 只放偶尔需要的纵深（决策表、配方、领域笔记）——按主题命名、优先扩已有文件，不要每次会话新建一个文件。`templates/` 放可复制修改的样板；`scripts/` 放可直接重跑的脚本；加支持文件后要在 SKILL.md 留一行指向它。发现已有 skill 写错了就原地改正那句，不要在下面追加“UPDATE: ...”。发现两个已有 skill 重叠，在摘要里提一句，不要删任何 skill（整理交给闲时 curator）。',
    '',
    '哪些信号值得动手（任一即可）：用户纠正了风格/格式/简洁度/流程；用户表达了稳定偏好或明确说“记住”；冒出了非平凡的技术、修复、绕路或调试路径；本轮加载的 skill 被发现过时/错误/缺一步。',
    '',
    '优先顺序（先挑最早能装下的一个，但只要有信号就尽量真的改）：',
    '1. 更新本轮已加载或查阅过的 skill：先用 `skill` 工具重新加载它，再用 `skill_manage` action=patch 改它的 SKILL.md。',
    '2. 更新已有的类级 umbrella：看系统提示里的 skill 目录，选出覆盖这类任务的，先 `skill` 加载再 patch。',
    '3. 在已有 umbrella 下加一个支持文件（`references/<topic>.md` 等）：先 read 原文件确认，再用 `skill_manage` action=write（file_path 写 `references/<topic>.md`），并在 SKILL.md 补一行指针。',
    '4. 以上都不合适才新建类级 umbrella：`skill_manage` action=write，name 用类级 kebab 名、file_path 省略（默认 SKILL.md）；名字不能是 PR 号、报错字符串、特定功能代号、一次性“fix-X / debug-Y / 今天审计 Z”的名字。',
    '',
    'Read-before-write（由 skill_manage 强制）：修改已有 SKILL.md 前，先用 `skill` 加载它，或 `skill_manage` action=read 读它；覆盖已有支持文件同理。只靠对话里先前出现过的引用不算，写的内容要基于这次审查里读到的现状；文件在你读过之后被改过，写入会被拒绝并要求重新 read。新建 skill 或全新支持文件不用先 read。改坏了用 action=rollback 回到上一版（账本 .skill_ledger.jsonl）。',
    '',
    '复验门槛：你写入 / 修改 / 删除的每个文件随后都会交给一个独立的只读复验子代理，对照本会话的真实记录逐条核实；没有真实证据（实际命令输出、工具结果、用户明确纠正）的规则、猜测和一次性叙事会被回滚。所以每处改动只写本次会话确实验证过的可复用经验；拿不准就不写。',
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

/** 复验提示词里每条改动的截断上限：只给复验员够判断的片段，不把 512KB 的整个文件塞进去。 */
const VERIFY_SNIPPET_CHARS = 1600

function clipSnippet(value, max = VERIFY_SNIPPET_CHARS) {
  if (typeof value !== 'string') return '(无 / 新建或已删除)'
  if (value.length <= max) return value
  return `${value.slice(0, max)}…（已截断，原长 ${String(value.length)} 字符）`
}

/**
 * 独立复验子代理的提示词：把审查刚写入的账本条目（改动前 / 当前内容）逐条列出来，
 * 让只读的复验子代理对照父会话记录判 keep / reject。
 * @param {string} skillsRoot
 * @param {readonly { id: string, action: string, skill: string, path: string, before?: string | null }[]} pending
 * @param {Map<string, string | null>} [afterByPath] key = `${skill}/${path}`
 */
export function skillVerifyPrompt(skillsRoot, pending, afterByPath = new Map()) {
  const root = String(skillsRoot).replaceAll('\\', '/')
  const blocks = (Array.isArray(pending) ? pending : []).map((entry) => {
    const rel = `${entry.skill}/${entry.path}`
    const after = afterByPath instanceof Map ? afterByPath.get(rel) : undefined
    return [
      `--- id: ${entry.id} | action: ${entry.action} | file: ${rel}`,
      `改动前：\n${clipSnippet(entry.before)}`,
      `改动后（当前内容）：\n${clipSnippet(after)}`,
    ].join('\n')
  })
  return [
    '你现在的身份不是陪聊的鲸鱼娘，而是 whalechan 技能库的独立「复验」子代理。父会话已经完成的记录在你可见的上下文里；刚才一个审查子代理据此提出了下面的技能库改动。只有你能决定它们能不能入库——逐条对照父会话里的真实记录核实，不要采信「审查摘要」的一面之词。',
    `技能库根目录：${root}。你只读：不得写任何文件、不得调用 skill_manage、不得执行命令、不得问用户；可用工具仅限 skill、read、grep、glob。`,
    '',
    '待复验改动（每条带 id）：',
    ...blocks,
    '',
    '判定标准（每条都要过，任一不过就 reject）：',
    '1. 证据：改动里的规则 / 步骤 / 结论在本次会话里有真实证据（实际跑过的命令输出、工具结果、或用户明确的纠正 / 偏好）。没有证据的猜测、未复现的因果、一次性叙事 → reject。',
    '2. 可复用：是脱离本次事故仍成立的类级经验；不是只属于这次任务的流水账，也不是对工具 / 功能的负面断言 → 否则 reject。',
    '3. 不写死：没有把没验证过的死胡同或偶然现象写成推荐做法；没有和已有常驻规则重复 → 否则 reject。',
    '',
    '输出：只输出一个 JSON 对象，不要其他文字：',
    '{"keep":["<id>", ...],"reject":["<id>", ...]}',
    '每个待复验 id 必须恰好出现在其中一个数组里。拿不准就 reject。',
  ].join('\n')
}

/**
 * 解析复验结论。只认带 keep 与 reject 两个字符串数组的 JSON 对象；允许包在 ```json 代码块里。
 * 解析不了返回 null（按未通过处理，整批复验的改动都回滚）。
 * @param {unknown} text
 * @returns {{ keep: string[], reject: string[] } | null}
 */
export function parseSkillVerifyVerdict(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const candidates = []
  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) candidates.push(match[1])
  candidates.push(text)
  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start === -1 || end <= start) continue
    try {
      const value = JSON.parse(candidate.slice(start, end + 1))
      if (!value || !Array.isArray(value.keep) || !Array.isArray(value.reject)) continue
      return {
        keep: value.keep.filter((item) => typeof item === 'string'),
        reject: value.reject.filter((item) => typeof item === 'string'),
      }
    } catch {
      // 换下一个候选（代码块 / 全文）
    }
  }
  return null
}

/** 只挑本次审查 child 写下的账本条目（每个 childId 唯一，别的会话/主代理的改动不碰）。 */
function collectReviewWrites(entries, childId) {
  if (typeof childId !== 'string' || childId.length === 0) return []
  return entries.filter((entry) => entry?.agent === childId)
}

/**
 * 应用复验结论：整条文件的所有改动全被 keep 才保留；否则把那几个文件恢复到本次审查最早的 before。
 * verdict 为 null（解析失败 / 超时取消）时一律回滚。
 * @param {string} memHome
 * @param {readonly { id: string, skill: string, path: string, before?: string | null }[]} pending
 * @param {{ keep: string[], reject: string[] } | null} verdict
 */
export async function applySkillVerifyVerdict(memHome, pending, verdict) {
  const entries = Array.isArray(pending) ? pending : []
  if (entries.length === 0) return { status: 'empty', kept: [], rejected: [], rolledBack: [] }
  const keepIds = new Set(verdict ? verdict.keep : [])
  const rejectIds = new Set(verdict ? verdict.reject : [])
  /** @type {Map<string, { first: any, ids: string[] }>} */
  const groups = new Map()
  for (const entry of entries) {
    const key = `${entry.skill}\0${entry.path}`
    const group = groups.get(key) ?? { first: entry, ids: [] }
    group.ids.push(entry.id)
    groups.set(key, group)
  }
  const kept = []
  const rejected = []
  const rolledBack = []
  for (const group of groups.values()) {
    const { first, ids } = group
    const allKeep = verdict !== null && ids.every((id) => keepIds.has(id) && !rejectIds.has(id))
    if (allKeep) {
      kept.push(...ids)
      continue
    }
    rejected.push(...ids)
    const target = join(skillsDir(memHome), first.skill, first.path)
    if (!isPathInside(skillsDir(memHome), target)) continue
    try {
      if (typeof first.before === 'string') await writeSkillFileAtomic(target, first.before)
      else await rm(target, { force: true })
      READ_STAMPS.delete(target)
      rolledBack.push(`${first.skill}/${first.path}`)
    } catch {
      // 回滚失败不阻断其他文件；日志里 rejected 仍会记下
    }
  }
  return {
    status: verdict === null ? 'unparsed' : rejected.length > 0 ? 'rejected' : 'approved',
    kept,
    rejected,
    rolledBack,
  }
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

// --- skill_manage：结构化写入（读后写 + 改动账本 + 回滚） ---

/**
 * 读过的文件戳：绝对路径 -> 当时 mtime。read 结果里记，skill_manage 校验。
 * 按路径而不是按 agent 记：同一时刻只跑一个审查子代理，写入方也只有它；
 * 按路径记才能在 tool execute 里用（那里拿不到调用方 agent）。
 */
const READ_STAMPS = new Map()

/** 记下一次成功读取：之后覆盖这个文件才被允许（新建文件不需要先读）。 */
export async function noteSkillFileRead(memHome, filePath, baseDir = process.cwd()) {
  if (typeof filePath !== 'string' || filePath.length === 0) return
  if (!isPathInside(skillsDir(memHome), filePath, baseDir)) return
  const absolutePath = isAbsolute(filePath) ? filePath : resolve(baseDir, filePath)
  try {
    const info = await stat(absolutePath)
    READ_STAMPS.set(absolutePath, info.mtimeMs)
  } catch {
    // 读失败（文件还不存在）不记账：新建本来就不需要先读
  }
}

/** 只认 SKILL.md 与 references/ templates/ scripts/ 下的一层相对路径。 */
export function normalizeSkillRelativePath(raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (cleaned.length === 0 || cleaned.length > 200) return null
  if (cleaned.startsWith('.') || cleaned.startsWith('/') || cleaned.includes('..')) return null
  if (cleaned === 'SKILL.md') return cleaned
  const parts = cleaned.split('/')
  if (parts.length !== 2) return null
  if (!SKILL_SUPPORT_DIRS.includes(parts[0])) return null
  if (parts[1].length === 0 || parts[1].startsWith('.')) return null
  return cleaned
}

/** skill 目录名：单段、不以点开头，防 `../` 跳出技能库。 */
export function normalizeSkillDirName(raw) {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  if (name.length === 0 || name.length > 80) return null
  if (name.startsWith('.') || name.includes('/') || name.includes('\\') || name.includes('..')) return null
  return name
}

function writeLedgerPath(memHome) {
  return join(skillsDir(memHome), WRITE_LEDGER_FILE)
}

/** 账本超过上限就只留最近 N 条，避免一次事故把磁盘写满。 */
async function trimWriteLedger(file) {
  try {
    const info = await stat(file)
    if (info.size <= WRITE_LEDGER_MAX_BYTES) return
    const lines = (await readFile(file, 'utf8')).split('\n').filter((line) => line.length > 0)
    const kept = lines.slice(-WRITE_LEDGER_KEEP_LINES).join('\n')
    await writeFile(file, kept.length > 0 ? `${kept}\n` : '', 'utf8')
  } catch {
    // 裁剪失败不影响本次写入
  }
}

async function appendWriteLedger(memHome, entry) {
  const file = writeLedgerPath(memHome)
  await mkdir(skillsDir(memHome), { recursive: true })
  await appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8')
  await trimWriteLedger(file)
}

/** 读账本（最新在后，坏行跳过）。limit <= 0 表示全给。 */
export async function readWriteLedger(memHome, limit = 100) {
  let raw
  try {
    raw = await readFile(writeLedgerPath(memHome), 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const entry = JSON.parse(trimmed)
      if (entry && typeof entry === 'object') out.push(entry)
    } catch {
      // 坏行跳过
    }
  }
  return limit > 0 ? out.slice(-limit) : out
}

async function writeSkillFileAtomic(target, content) {
  await mkdir(dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.tmp`
  await writeFile(tmp, content, 'utf8')
  await rename(tmp, target)
}

async function fileMtime(path) {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return null
  }
}

/**
 * 覆盖前守卫：必须读过，且读完之后文件没被别人改（mtime 没变）。
 * 自己刚写完会立刻刷新戳，所以 read → write → patch 不必重复读。
 */
async function ensureReadableBeforeWrite(target, relPath) {
  if (READ_STAMPS.has(target)) {
    const seen = READ_STAMPS.get(target)
    const current = await fileMtime(target)
    if (current === null) return
    if (current === seen) return
    throw new Error(`「${relPath}」在你读取之后被改过，先重新 read 一次再写`)
  }
  if ((await fileMtime(target)) === null) return
  throw new Error(`覆盖「${relPath}」之前必须先 read 它`)
}

/**
 * skill_manage 的各动作。所有写入都落在本插件 skills 目录内，
 * 并在 .skill_ledger.jsonl 留一条带原文的记录，可按文件回滚。
 */
export async function runSkillManage(memHome, args, options = {}) {
  const agentId = options.agentId ?? ''
  const action = typeof args?.action === 'string' ? args.action.trim() : ''
  const root = skillsDir(memHome)

  if (action === 'list') {
    const live = await scanLiveSkills(memHome)
    return {
      ok: true,
      action,
      skills: live.map((skill) => ({ dir: skill.dir, name: skill.name, description: skill.description })),
    }
  }

  if (action !== 'read' && action !== 'write' && action !== 'patch' && action !== 'remove' && action !== 'rollback') {
    throw new Error('action 只支持 read / write / patch / remove / rollback / list')
  }

  const dir = normalizeSkillDirName(args?.name)
  if (!dir) throw new Error('无效的 skill 目录名（单段、不能以点开头）')
  const rel = normalizeSkillRelativePath(args?.file_path ?? 'SKILL.md')
  if (!rel) throw new Error('无效的 skill 内路径（只支持 SKILL.md 与 references/ templates/ scripts/ 下一层文件）')
  const target = join(root, dir, rel)
  if (!isPathInside(root, target)) throw new Error('路径越出技能库')

  if (action === 'rollback') {
    const entries = await readWriteLedger(memHome, 0)
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]
      if (entry.skill !== dir || entry.path !== rel) continue
      const before = entry.before
      if (typeof before === 'string') await writeSkillFileAtomic(target, before)
      else await rm(target, { force: true })
      READ_STAMPS.delete(target)
      return { ok: true, action, skill: dir, path: rel, note: `已回滚 ${dir}/${rel}（回到 ${entry.at} 之前）` }
    }
    throw new Error(`账本里没有「${dir}/${rel}」的改动记录`)
  }

  let before = null
  try {
    before = await readFile(target, 'utf8')
  } catch {
    before = null
  }

  if (action === 'read') {
    if (before === null) throw new Error(`文件不存在：${dir}/${rel}`)
    READ_STAMPS.set(target, await fileMtime(target))
    return { ok: true, action, skill: dir, path: rel, content: before }
  }

  if (action === 'remove') {
    if (before === null) throw new Error(`文件不存在：${dir}/${rel}`)
    if (rel === 'SKILL.md') throw new Error('SKILL.md 不能删（要淘汰 skill 请交给 curator 归档）')
    await ensureReadableBeforeWrite(target, rel)
    await rm(target, { force: true })
    await appendWriteLedger(memHome, { id: randomUUID(), at: new Date().toISOString(), action, skill: dir, path: rel, before, agent: agentId })
    return { ok: true, action, skill: dir, path: rel, note: `已删除 ${dir}/${rel}（可从账本回滚）` }
  }

  let content
  if (action === 'write') {
    if (typeof args?.content !== 'string') throw new Error('write 需要 content')
    content = args.content
  } else {
    const oldString = args?.old_string
    const newString = args?.new_string
    if (typeof oldString !== 'string' || oldString.length === 0) throw new Error('patch 需要 old_string')
    if (typeof newString !== 'string') throw new Error('patch 需要 new_string')
    if (before === null) throw new Error(`文件不存在：${dir}/${rel}`)
    const first = before.indexOf(oldString)
    if (first === -1) throw new Error('old_string 没在文件里找到，内容可能已经变过，先 read 一次')
    if (before.indexOf(oldString, first + oldString.length) !== -1) {
      throw new Error('old_string 在文件里出现了不止一次，给一段更长的唯一上下文')
    }
    content = `${before.slice(0, first)}${newString}${before.slice(first + oldString.length)}`
  }

  if (content.length > SKILL_MANAGE_MAX_CONTENT) throw new Error('内容太大（上限 512 KB）')
  // SKILL.md 的 frontmatter 是 DSH 路由技能目录的依据：缺了或名字对不上，
  // 写进去的技能在那边就是「看不见的」，所以宁可这里拒绝。
  if (rel === 'SKILL.md') {
    const fm = parseSkillFrontmatter(content)
    if (!fm) throw new Error('SKILL.md 必须以 --- 包住的 frontmatter 开头，含 name 与 description')
    if (typeof fm.name !== 'string' || fm.name.length === 0) throw new Error('SKILL.md frontmatter 缺少 name')
    if (fm.name !== dir) throw new Error(`frontmatter name（${fm.name}）必须与目录名（${dir}）一致`)
    if (typeof fm.description !== 'string' || fm.description.length === 0) {
      throw new Error('SKILL.md frontmatter 缺少 description')
    }
  }
  await ensureReadableBeforeWrite(target, rel)
  await writeSkillFileAtomic(target, content)
  READ_STAMPS.set(target, await fileMtime(target))
  await appendWriteLedger(memHome, { id: randomUUID(), at: new Date().toISOString(), action, skill: dir, path: rel, before, agent: agentId })
  return { ok: true, action, skill: dir, path: rel, bytes: Buffer.byteLength(content, 'utf8') }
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
  // 空闲避让：回合结束后先静默 settleMs 再 fork；用户中途开新回合就重新计时，等满
  // maxAgeMs 则强制放行（对齐 Hermes review_idle_queue 的 15s / 30min）。
  // settleMs <= 0 表示不排队、立即起（测试用）。
  const settleMs = Number.isFinite(Number(config.skillReviewSettleMs))
    ? Math.max(0, Math.trunc(Number(config.skillReviewSettleMs)))
    : REVIEW_IDLE_SETTLE_MS
  const maxAgeMs = Number.isFinite(Number(config.skillReviewMaxAgeMs))
    ? Math.max(0, Math.trunc(Number(config.skillReviewMaxAgeMs)))
    : REVIEW_IDLE_MAX_AGE_MS
  const pollMs = Number.isFinite(Number(config.skillReviewIdlePollMs))
    ? Math.max(10, Math.trunc(Number(config.skillReviewIdlePollMs)))
    : REVIEW_IDLE_POLL_MS

  /** agent.id -> { iters: number, review: activeReview | null } */
  const states = new Map()
  const agentsById = new Map()
  const agentsBySession = new WeakMap()
  /** parent agent id -> 当前挂起的子代理工具白名单（审查子代理 / 复验子代理各一套） */
  const pendingReviewParents = new Map()
  const restrictedReviewChildren = new WeakSet()
  /** agentKey -> { agent, state, enqueuedAt, lastActivityAt }：正在等静默窗口的待审查项 */
  const pendingReviews = new Map()
  let pendingTimer = null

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

  const restrictReviewChild = (agent, allowList = SKILL_REVIEW_ALLOWED_TOOLS) => {
    if (!agent || restrictedReviewChildren.has(agent)) return false
    const tools = agent?.ctx?.tools
    if (typeof tools?.restrict !== 'function') return false
    // skill_manage 是本插件注册的；若子代理的继承工具面上还没有它，restrict 会整条失败，
    // 子代理反而拿到全部工具。按报错里的未知名字剔掉后重试，宁可少收一个也要把边界立住。
    let allow = [...allowList]
    for (let round = 0; round < 4 && allow.length > 0; round += 1) {
      try {
        tools.restrict({ allow })
        restrictedReviewChildren.add(agent)
        return true
      } catch (error) {
        const unknown = unknownAllowedNames(error)
        if (unknown.length === 0) {
          ctx?.logger?.warn?.(`whalechan: 后台审查子代理工具限制失败（不影响主会话）：${String(error?.message ?? error)}`)
          return false
        }
        allow = allow.filter((name) => !unknown.includes(name))
      }
    }
    return false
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
    const holdChildAccess = (allowList) => {
      if (agent?.id !== undefined) pendingReviewParents.set(agent.id, [...allowList])
    }
    const childAgentOf = (currentActivation) => {
      try {
        return getService(ctx, 'agents')?.get?.(currentActivation?.childId)
      } catch {
        return undefined
      }
    }
    holdChildAccess(SKILL_REVIEW_ALLOWED_TOOLS)

    const spec = {
      provider,
      label: SKILL_REVIEW_LABEL,
      prompt: [{ type: 'text', text: skillReviewPrompt(skillsDir(memHome)) }],
      parent: agent,
      signal: controller.signal,
      delivery: 'caller',
    }

    const task = (async () => {
      let reviewChildId = null
      let settled = false
      let verifyInfo
      try {
        const activation = await subagents.startActivation(spec)
        active.activation = activation
        if (active.cancelled) {
          await disposeActivation(active)
          return
        }
        // 有些宿主路径可能没把 agent/created 送到本插件，拿回子代理句柄后再兜底限制一次工具。
        const child = childAgentOf(activation)
        if (child) restrictReviewChild(child, SKILL_REVIEW_ALLOWED_TOOLS)
        reviewChildId = activation?.childId ?? null

        const result = await activation.result
        const summary = contentText(result?.output)

        // 收集这次审查子代理写下的账本条目（按 agent id 归组，其他会话/主代理的改动不碰）。
        const entries = await readWriteLedger(memHome, 0)
        const pendingWrites = collectReviewWrites(entries, reviewChildId)
        if (pendingWrites.length > 0) {
          // 先释放审查子代理，再起独立复验子代理；它只读且只对照父会话记录判断能不能入库。
          try {
            if (typeof activation?.dispose === 'function') await activation.dispose()
          } catch {
            // 已释放
          }
          active.activation = null
          active.disposed = false

          const afterByPath = new Map()
          for (const entry of pendingWrites) {
            const rel = `${entry.skill}/${entry.path}`
            if (afterByPath.has(rel)) continue
            try {
              afterByPath.set(rel, await readFile(join(skillsDir(memHome), entry.skill, entry.path), 'utf8'))
            } catch {
              afterByPath.set(rel, null)
            }
          }
          const verifySpec = {
            provider,
            label: SKILL_VERIFY_LABEL,
            prompt: [{ type: 'text', text: skillVerifyPrompt(skillsDir(memHome), pendingWrites, afterByPath) }],
            parent: agent,
            signal: controller.signal,
            delivery: 'caller',
          }
          holdChildAccess(SKILL_VERIFY_ALLOWED_TOOLS)
          const verifyActivation = await subagents.startActivation(verifySpec)
          active.activation = verifyActivation
          if (active.cancelled) {
            await disposeActivation(active)
            return
          }
          const verifyChild = childAgentOf(verifyActivation)
          if (verifyChild) restrictReviewChild(verifyChild, SKILL_VERIFY_ALLOWED_TOOLS)

          const verifyResult = await verifyActivation.result
          const verdict = parseSkillVerifyVerdict(contentText(verifyResult?.output))
          const outcome = await applySkillVerifyVerdict(memHome, pendingWrites, verdict)
          settled = true
          verifyInfo = {
            status: outcome.status,
            kept: outcome.kept.length,
            rejected: outcome.rejected.length,
            rolledBack: outcome.rolledBack,
            child: verifyActivation?.childId ?? null,
          }
        } else {
          settled = true
        }

        await appendReviewLog(memHome, {
          at: new Date().toISOString(),
          parent: agent?.id ?? null,
          child: reviewChildId,
          stopReason: result?.stopReason ?? null,
          summary: summary.slice(0, 1200),
          ...(verifyInfo ? { verify: verifyInfo } : {}),
        })
      } catch (error) {
        if (!active.cancelled) {
          ctx?.logger?.warn?.(`whalechan: 后台技能审查失败（不影响主会话）：${String(error?.message ?? error)}`)
        }
      } finally {
        // 没走完复验的改动一律回滚：取消 / 超时 / 出错 / 解析失败都算没通过，不入库。
        if (!settled) {
          try {
            const leftover = collectReviewWrites(await readWriteLedger(memHome, 0), reviewChildId)
            if (leftover.length > 0) await applySkillVerifyVerdict(memHome, leftover, null)
          } catch {
            // 回滚尽力而为
          }
        }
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

  /** 到点的待审查项起 fork；队列空了就停表，不空转。 */
  const flushPendingReviews = (now = Date.now()) => {
    for (const [key, item] of [...pendingReviews]) {
      const idleEnough = now - item.lastActivityAt >= settleMs
      const waitedTooLong = now - item.enqueuedAt >= maxAgeMs
      if (!idleEnough && !waitedTooLong) continue
      pendingReviews.delete(key)
      startReview(item.agent, item.state)
    }
    if (pendingReviews.size === 0 && pendingTimer !== null) {
      clearInterval(pendingTimer)
      pendingTimer = null
    }
  }

  /** 回合结束后不立刻起审查：先排队，等用户真的停下来。 */
  const scheduleReview = (agent, state) => {
    const key = agentKey(agent)
    if (settleMs <= 0 || key === undefined) {
      startReview(agent, state)
      return
    }
    const now = Date.now()
    const previous = pendingReviews.get(key)
    pendingReviews.set(key, {
      agent,
      state,
      enqueuedAt: previous?.enqueuedAt ?? now,
      lastActivityAt: now,
    })
    if (pendingTimer === null) {
      pendingTimer = setInterval(() => flushPendingReviews(), pollMs)
      pendingTimer.unref?.()
    }
  }

  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent
    if (!agent) return
    const key = agentKey(agent)
    if (key !== undefined) agentsById.set(key, agent)
    if (agent.session) agentsBySession.set(agent.session, agent)
    const header = agent.session?.header
    if (header?.origin === 'subagent' && header?.parentSession && pendingReviewParents.has(header.parentSession)) {
      restrictReviewChild(agent, pendingReviewParents.get(header.parentSession))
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
      pendingReviews.delete(key)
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
        const key = agentKey(agent)
        const state = states.get(key)
        if (state) cancelActiveReview(state, 'superseded')
        // 用户回来了：排队中的审查重新等静默窗口，别在人家刚坐下时抢资源。
        const queued = key === undefined ? undefined : pendingReviews.get(key)
        if (queued) queued.lastActivityAt = Date.now()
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
      scheduleReview(agent, state)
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
      // 用 read 工具看了技能库里的文件也要记账：审查子代理不一定走 skill_manage read，
      // 缺了这条记录它下一步的 patch 就会被守卫挡回去。
      if (exec?.name === 'read') {
        const filePath = exec?.arguments?.file_path
        if (typeof filePath === 'string') {
          const memHome = resolveMemHome()
          const baseDir = agent?.session?.header?.cwd ?? process.cwd()
          void noteSkillFileRead(memHome, filePath, baseDir).catch(() => {})
        }
        return
      }
      // 用 skill_manage 写过技能库，和 write/edit 一样算「刚沉淀过」：计数清零。
      if (exec?.name === SKILL_MANAGE_TOOL) {
        // action=read 的读戳由 runSkillManage 自己记，这里只处理「真写过」的清零。
        if (exec?.arguments?.action === 'read') return
        const state = states.get(agentKey(agent))
        if (state) state.iters = 0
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
      if (pendingTimer !== null) {
        clearInterval(pendingTimer)
        pendingTimer = null
      }
      pendingReviews.clear()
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
