/**
 * skill 自进化：nudge（每 15 轮提醒沉淀 skill）+ 账本（使用次数/最后活动）
 * + curator（闲置触发的 active → stale → archived 自动流转，归档可恢复）。
 *
 * 落点：$DSH_HOME/whalechan-herself/skills/<name>/SKILL.md，由 cordis.patch.yml
 * 的 customSkillDirs 注册给 dsh-skill-filesystem（rank 300，排在 magpie 的
 * ~/.dsh/skills 前面）。本模块只动这个目录，不碰别处的 skill 库。
 *
 * 规则对齐 Hermes 的 curator.py / skill_usage.py：
 *   - stale 14 天、archive 30 天、检查间隔 7 天、闲置门槛 2 小时
 *   - 归档 = 挪进 .archive/<name>-<UTC时间戳>，绝不删除
 *   - pinned / 首次见到的 skill 不流转；被再次用到会从 stale 复活
 */
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { resolveMemHome } from './memory.js'

export const SKILLS_SUBDIR = 'skills'
export const ARCHIVE_SUBDIR = '.archive'
export const SKILLS_ROUTE = '/plugins/dsh-whalechan-herself/skills.json'
export const SKILL_NUDGE_KIND = 'whalechan-skill-nudge'

export const NUDGE_INTERVAL = 15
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

function nudgeStatePath(memHome) {
  return join(skillsDir(memHome), '.nudge_state.json')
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
  for (const file of ['activity.jsonl', join(SKILLS_SUBDIR, '.nudge_state.json'), join(SKILLS_SUBDIR, '.ledger.json')]) {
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

/** nudge 计数：每轮（step 1）一次，满 interval 返回 true 并清零。 */
export async function bumpNudge(memHome, interval = NUDGE_INTERVAL, now = new Date()) {
  const state = await readJson(nudgeStatePath(memHome), {})
  const turns = (Number(state.turns) || 0) + 1
  const due = turns >= interval
  await writeJson(nudgeStatePath(memHome), { turns: due ? 0 : turns, updated_at: now.toISOString() })
  return due
}

/** 技能沉淀提醒消息：只说 skill 是干什么用的，不写死规则。 */
export function nudgeMessage(memHome) {
  const root = skillsDir(memHome)
  const text = [
    '[技能沉淀提醒] 这一轮结束前想一下：刚才有没有摸索出下次还用得到的做法、踩过的坑或固定流程？',
    `有就用 write 工具写成 skill：${root}/<kebab-name>/SKILL.md（这个目录只给你写，主人不手改）。`,
    `frontmatter 写 name（小写连字符）和 description（一句话、≤${String(MAX_DESCRIPTION_CHARS)} 字符）；正文写清什么时候用、怎么做、坑在哪。已有同类 skill 就直接 edit 更新它，别新开重复的。`,
    '没有就忽略这条提醒，不用回复它，也别为了凑数硬写。skill 总数控制在 20 个以内。',
  ].join('\n')
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SKILL_NUDGE_KIND, form: 'snapshot', sections: [{ name: SKILL_NUDGE_KIND, text }] },
  }
}

/**
 * 挂到插件上：pre-step 计数 + nudge 注入；tools/result 记 skill 使用；
 * 定时跑 curator（闲置触发的自动状态流转）。
 */
export function registerSkillHooks(ctx, config = {}) {
  const interval = Number.isFinite(Number(config.skillNudgeInterval))
    ? Math.max(1, Math.trunc(Number(config.skillNudgeInterval)))
    : NUDGE_INTERVAL

  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || payload?.signal?.aborted) return decision
      if (payload?.step !== 1) return decision
      if (!Array.isArray(decision.messages)) return decision
      try {
        const memHome = resolveMemHome()
        if (!(await bumpNudge(memHome, interval))) return decision
        return { ...decision, messages: [...decision.messages, nudgeMessage(memHome)] }
      } catch {
        return decision
      }
    },
    { prepend: true },
  )

  ctx.on('tools/result', (exec) => {
    try {
      if (exec?.name !== 'skill') return
      const args = exec.arguments ?? {}
      const name = typeof args.name === 'string' ? args.name : typeof args.skill === 'string' ? args.skill : ''
      if (!name) return
      const memHome = resolveMemHome()
      void recordSkillUse(memHome, name).catch(() => {})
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
          send(400, { ok: false, error: '未知操作（支持 action: restore）' })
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
