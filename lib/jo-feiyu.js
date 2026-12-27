/**
 * Jo-肥鱼：鲸鱼娘的 B 站小号替身。
 *
 * 概念取自 JOJO 的替身：大号在视频评论区 @ 绑定的小号，小号收到 @ 通知后
 * 在默认工作区新开一个鲸鱼娘会话处理评论里交代的任务，再把最终回答用
 * 小号身份回复到那条评论下。
 *
 * 约定：
 * - 小号的登录、状态、回复评论都走 bili-cli（每个小号一个独立的
 *   `BILI_CONFIG_DIR`，放在插件数据目录 `jo-feiyu/accounts/<id>/` 下）。
 * - @ 通知正文只有原始 msgfeed/at 接口的 `source_content` 才带，bili-cli
 *   当前的 messages 输出会漏掉它，所以轮询直接读同一套凭证调 msgfeed/at；
 *   登录、状态、发回复仍由 bili-cli 负责。
 * - 每个任务新开一个 session（`sessionController.create`，挂到默认工作区），
 *   会话的 system prompt 由 `system-prompt` 里名为 `jo-feiyu:bilibili` 的
 *   最高优先级段注入；最终回复由本模块调用 bili-cli 发回评论区。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { defaultMemHome, dshHome } from './memory.js'
import { qrDataUrl } from './qr.js'

export const JO_FEIYU_ROUTE = '/plugins/dsh-whalechan-herself/jo-feiyu.json'
export const JO_FEIYU_SECTION = 'jo-feiyu:bilibili'
export const JO_DIR_NAME = 'jo-feiyu'
export const MAX_JO_PROMPT = 4000
export const MAX_JO_ACTIVITY = 60
export const MAX_JO_SEEN = 500
export const MAX_JO_TASKS = 100
export const MAX_REPLY_CHARS = 1000
export const MAX_WHITELIST = 200
/** 每个小号的基础轮询间隔；再叠 ±25% 随机抖动，别卡着整秒打点。 */
export const JO_POLL_INTERVAL_MS = 60_000
export const JO_POLL_JITTER = 0.25
/** 启用后第一次检查稍微等一下，并给小号之间错开相位，避免同一刻并发出请求。 */
export const JO_FIRST_POLL_DELAY_MS = 8_000
export const JO_SCHEDULER_TICK_MS = 10_000
export const JO_REQUEST_SPACING_MS = 1_500
/** 触发风控/限流后的退避上限：60s 起每级翻倍，封顶 15 分钟。 */
export const JO_MAX_BACKOFF_MS = 15 * 60_000
export const JO_MAX_BACKOFF_LEVEL = 4
export const JO_MAX_PAGES = 2
export const JO_TASK_TIMEOUT_MS = 10 * 60_000
export const JO_MAX_CONCURRENT = 2
export const JO_AGENT_PRESET = 'whalechan'

const BILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

// ---------------------------------------------------------------- 配置 / 数据 --

export function joFeiyuPaths(memHome) {
  const dir = join(memHome, JO_DIR_NAME)
  return {
    dir,
    config: join(dir, 'config.json'),
    state: join(dir, 'state.json'),
    accounts: join(dir, 'accounts'),
  }
}

/** 小号 id 只允许安全字符，防止被拼成奇怪路径。 */
export function isSafeAccountId(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{2,39}$/.test(value)
}

export function accountConfigDir(memHome, accountId) {
  if (!isSafeAccountId(accountId)) throw new Error('无效的小号 id')
  return join(joFeiyuPaths(memHome).accounts, accountId)
}

/** 白名单接受数组或逗号/换行分隔的字符串；只留 1–20 位数字 UID，去重。 */
export function normalizeUidList(value) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,，;；]+/) : []
  const out = []
  for (const item of raw) {
    const text = String(item ?? '').trim()
    if (!/^\d{1,20}$/.test(text)) continue
    if (!out.includes(text)) out.push(text)
    if (out.length >= MAX_WHITELIST) break
  }
  return out
}

export function normalizeJoPrompt(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n/g, '\n').trim().slice(0, MAX_JO_PROMPT)
}

export function normalizeJoConfig(raw) {
  return {
    enabled: raw?.enabled === true,
    whitelist: normalizeUidList(raw?.whitelist),
    prompt: normalizeJoPrompt(raw?.prompt),
  }
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object' || !isSafeAccountId(raw.id)) return null
  return {
    id: raw.id,
    label: typeof raw.label === 'string' ? raw.label.trim().slice(0, 40) : '',
    uid: typeof raw.uid === 'string' && /^\d{1,20}$/.test(raw.uid) ? raw.uid : '',
    name: typeof raw.name === 'string' ? raw.name.slice(0, 80) : '',
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
  }
}

function emptyState() {
  return { accounts: [], seen: {}, activity: [], tasks: [] }
}

function normalizeState(raw) {
  const state = emptyState()
  if (!raw || typeof raw !== 'object') return state
  if (Array.isArray(raw.accounts)) {
    for (const acc of raw.accounts) {
      const item = normalizeAccount(acc)
      if (item && !state.accounts.some((a) => a.id === item.id)) state.accounts.push(item)
    }
  }
  if (raw.seen && typeof raw.seen === 'object') {
    for (const account of state.accounts) {
      const ids = raw.seen[account.id]
      if (Array.isArray(ids)) state.seen[account.id] = ids.map(String).filter(Boolean).slice(-MAX_JO_SEEN)
    }
  }
  if (Array.isArray(raw.activity)) {
    state.activity = raw.activity
      .filter((entry) => entry && typeof entry === 'object' && typeof entry.at === 'string')
      .slice(0, MAX_JO_ACTIVITY)
  }
  if (Array.isArray(raw.tasks)) {
    state.tasks = raw.tasks
      .filter((task) => task && typeof task === 'object' && typeof task.sessionId === 'string')
      .slice(-MAX_JO_TASKS)
  }
  return state
}

async function readJson(file, fallback) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    return value ?? fallback
  } catch {
    return fallback
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
}

// ---------------------------------------------------------------- bili-cli --

export function biliExecutable(env = process.env) {
  const configured = env.BILI_BIN
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return process.platform === 'win32' ? 'bili.exe' : 'bili'
}

/** 跑一个子进程并收集 stdout/stderr；不抛错，失败信息放在返回值里。 */
export function spawnCapture(command, args, { env = process.env, timeoutMs = 30_000, cwd } = {}) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let child
    try {
      child = spawn(command, args, { env, cwd, windowsHide: true })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: '', error })
      return
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, stderr, ...result })
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 已退出
      }
      finish({ code: -1, error: new Error(`命令超时（${timeoutMs}ms）`) })
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => finish({ code: -1, error }))
    child.on('close', (code) => finish({ code: code ?? -1 }))
  })
}

/** 给参数列表补 `--json`，放在 `--` 终止符之前（才能作用于 cobra 的持久 flag）。 */
export function withJsonFlag(args) {
  if (args.includes('--json')) return args
  const at = args.indexOf('--')
  return at === -1 ? [...args, '--json'] : [...args.slice(0, at), '--json', ...args.slice(at)]
}

export function tailText(text, max = 300) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.slice(-1)[0]?.slice(0, max) ?? ''
}

/**
 * 调 bili-cli：`--config-dir` 不进参数，改成 `BILI_CONFIG_DIR` 环境变量，
 * 避免参数顺序/路径带空格出岔子。
 */
export async function runBiliCli(configDir, args, { timeoutMs = 30_000, json = true, env = {} } = {}) {
  const fullArgs = json ? withJsonFlag(args) : args
  const result = await spawnCapture(biliExecutable(), fullArgs, {
    env: { ...process.env, ...env, BILI_CONFIG_DIR: configDir },
    timeoutMs,
  })
  let parsed = null
  try {
    parsed = JSON.parse(result.stdout.trim())
  } catch {
    parsed = null
  }
  const ok = result.code === 0 && parsed?.ok !== false
  const error = ok
    ? ''
    : String(
        parsed?.error?.message ??
          (result.error instanceof Error ? result.error.message : '') ??
          tailText(result.stderr) ??
          `bili 退出码 ${result.code}`,
      ) || `bili 退出码 ${result.code}`
  return { ...result, ok, json: parsed, data: parsed?.data, error }
}

/** 读小号登录状态。 */
export async function readBiliStatus(configDir, run = runBiliCli) {
  const result = await run(configDir, ['status'], { timeoutMs: 20_000 })
  if (result.ok && result.data?.authenticated === true && result.data.user) {
    return {
      authenticated: true,
      uid: String(result.data.user.id ?? ''),
      name: String(result.data.user.name ?? result.data.user.username ?? ''),
    }
  }
  return { authenticated: false, error: result.error || '未登录' }
}

/** 用小号回复视频评论；rootId 非 0 表示回复的是二级评论。 */
export async function replyBiliComment(configDir, { bvid, parentId, rootId, content }, run = runBiliCli) {
  const args = ['comment-reply']
  if (rootId && String(rootId) !== '0') args.push('--root', String(rootId))
  args.push(bvid, String(parentId), '--', content)
  const result = await run(configDir, args, { timeoutMs: 30_000 })
  if (!result.ok) return { ok: false, error: result.error || '回复评论失败' }
  return { ok: true, newRpid: String(result.data?.new_rpid ?? '') }
}

// ---------------------------------------------------------- B 站 @ 消息 --

export function bvidFromUri(uri) {
  const match = /(BV[0-9A-Za-z]{10})/.exec(String(uri ?? ''))
  return match ? match[1] : ''
}

/** 是不是 B 站风控/限流类错误（-352/-412/412/429/风控/限流等），决定退避力度。 */
export function isRiskControlError(error) {
  const text = `${error?.message ?? error ?? ''} ${error?.status ?? ''} ${error?.code ?? ''}`
  return /-352|-412|-509|\b412\b|\b429\b|风控|限流|频率|速率|rate.?limit|too many/i.test(text)
}

/** 把 msgfeed/at 的一条原始 item 归一化；`comment` 取真正 @ 你的那条评论正文。 */
export function normalizeAtItem(raw) {
  const item = raw?.item ?? {}
  const user = raw?.user ?? {}
  return {
    id: String(raw?.id ?? ''),
    senderUid: String(user.mid ?? ''),
    senderName: String(user.nickname ?? user.uname ?? ''),
    comment: String(item.source_content ?? '').trim(),
    contextTitle: String(item.title ?? '').trim(),
    uri: String(item.uri ?? ''),
    bvid: bvidFromUri(item.uri),
    business: String(item.business ?? ''),
    businessId: Number(item.business_id ?? 0) || 0,
    rootCommentId: String(item.target_id ?? '0') || '0',
    parentCommentId: String(item.source_id ?? '0') || '0',
    atTime: Number(raw?.at_time ?? raw?.reply_time ?? raw?.time ?? 0) || 0,
  }
}

/** 读 bili-cli 给小号保存的凭证，拼 Cookie 头（只用于读 @ 通知）。 */
export async function readBiliCookie(configDir) {
  let cred
  try {
    cred = JSON.parse(await readFile(join(configDir, 'credential.json'), 'utf8'))
  } catch {
    throw new Error('小号还没有登录凭证，先扫码登录')
  }
  if (!cred || typeof cred.sessdata !== 'string' || cred.sessdata.length === 0) {
    throw new Error('小号还没有登录凭证，先扫码登录')
  }
  const fields = [`SESSDATA=${cred.sessdata}`]
  if (cred.bili_jct) fields.push(`bili_jct=${cred.bili_jct}`)
  if (cred.dedeuserid) fields.push(`DedeUserID=${cred.dedeuserid}`)
  try {
    const buvid = JSON.parse(await readFile(join(configDir, 'buvid.json'), 'utf8'))
    if (buvid?.buvid3) fields.push(`buvid3=${buvid.buvid3}`)
    if (buvid?.buvid4) fields.push(`buvid4=${buvid.buvid4}`)
  } catch {
    // buvid 可选
  }
  return fields.join('; ')
}

/** 拉一页 @ 我的消息。默认走 B 站原始接口，测试可注入 fetchImpl。 */
export async function fetchAtMessages(configDir, cursor = {}, { fetchImpl, timeoutMs = 15_000 } = {}) {
  const cookie = await readBiliCookie(configDir)
  const id = Number(cursor.id ?? 0) || 0
  const time = Number(cursor.time ?? 0) || 0
  const url = `https://api.bilibili.com/x/msgfeed/at?platform=web&mobi_app=web&build=0&id=${id}&reply_time=${time}`
  const fetcher = fetchImpl ?? globalThis.fetch
  if (typeof fetcher !== 'function') throw new Error('当前运行环境没有 fetch')
  const res = await fetcher(url, {
    headers: {
      Cookie: cookie,
      'User-Agent': BILI_UA,
      Referer: 'https://message.bilibili.com/',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) {
    const error = new Error(`B 站消息接口 HTTP ${res.status}`)
    error.status = res.status
    throw error
  }
  const json = await res.json()
  if (json?.code !== 0) {
    const error = new Error(`B 站消息接口返回 ${json?.code ?? '?'}：${json?.message ?? ''}`)
    error.code = json?.code
    throw error
  }
  const data = json.data ?? {}
  const items = (Array.isArray(data.items) ? data.items : [])
    .map((raw) => normalizeAtItem(raw))
    .filter((msg) => msg.id.length > 0)
  return {
    items,
    cursor: {
      id: Number(data.cursor?.id ?? 0) || 0,
      time: Number(data.cursor?.time ?? 0) || 0,
      isEnd: data.cursor?.is_end === true,
    },
  }
}

// ---------------------------------------------------------------- 会话相关 --

/** 取回会话最后一条非中断的 assistant 文本（工具步骤之间的空话会被跳过）。 */
export function extractFinalReply(events) {
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type !== 'assistant/message') continue
    if (event.data?.interrupted === true) return ''
    const content = event.data?.message?.content
    if (!Array.isArray(content)) return ''
    return content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
      .trim()
  }
  return ''
}

/** 评论回复长度上限 1000 字符；超了截断补省略号。 */
export function truncateReply(text, max = MAX_REPLY_CHARS) {
  const chars = [...String(text ?? '').trim()]
  if (chars.length <= max) return chars.join('')
  return `${chars.slice(0, max - 1).join('')}…`
}

/**
 * B 站评论区只显示纯文本。把 Markdown 图片（表情包）、链接、裸域名、HTML、
 * 代码围栏和加粗标记去掉：外链/图片在低等级小号上很容易被 B 站折叠成
 * 「仅自己可见」（state=17），表情包语法也只会显示成乱码。
 */
export function sanitizeBiliComment(text, max = MAX_REPLY_CHARS) {
  if (typeof text !== 'string') return ''
  let out = text.replace(/\r\n/g, '\n')
  // Markdown 图片整段移除（![说明](url)），再清 HTML img
  out = out.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  out = out.replace(/<img\b[^>]*>/gi, '')
  // Markdown 链接只保留可见文字
  out = out.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/\/)[^)]*\)/g, '$1')
  out = out.replace(/<[^>]+>/g, '')
  out = out.replace(/```[a-zA-Z0-9_-]*\n?/g, '')
  out = out.replace(/`([^`\n]*)`/g, '$1')
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '$1')
  out = out.replace(/__([^_\n]+)__/g, '$1')
  out = out.replace(/^#{1,6}\s+/gm, '')
  // 带协议的外链与裸域名（如 github.com/xxx）都去掉
  out = out.replace(/https?:\/\/[^\s<>()]+/gi, '')
  out = out.replace(/(?:^|(?<=[\s（(]))(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+\/[^\s，。；、)）]*/gi, '')
  out = out
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return truncateReply(out, max)
}

/**
 * 发完回复后用同一账号查一次楼中楼：state=0 说明公开可见，非 0（常见 17）
 * 表示审核中/仅自己可见。只做只读查询，网络失败返回 unknown，不影响主流程。
 */
export async function inspectReplyVisibility(configDir, { bvid, parentId, rootId, rpid }, { fetchImpl, timeoutMs = 10_000 } = {}) {
  if (!bvid || !rpid) return { visibility: 'unknown', state: null }
  const fetcher = fetchImpl ?? globalThis.fetch
  if (typeof fetcher !== 'function') return { visibility: 'unknown', state: null }
  const headers = {
    'User-Agent': BILI_UA,
    Referer: `https://www.bilibili.com/video/${bvid}/`,
    Accept: 'application/json',
  }
  try {
    const viewRes = await fetcher(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const viewJson = await viewRes.json()
    const aid = viewJson?.data?.aid
    if (!aid) return { visibility: 'unknown', state: null }
    const root = String(rootId && String(rootId) !== '0' ? rootId : parentId)
    const cookie = await readBiliCookie(configDir)
    const res = await fetcher(
      `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${encodeURIComponent(aid)}&root=${encodeURIComponent(root)}&ps=50&pn=1`,
      { headers: { ...headers, Cookie: cookie }, signal: AbortSignal.timeout(timeoutMs) },
    )
    const json = await res.json()
    if (json?.code !== 0) return { visibility: 'unknown', state: null }
    const replies = Array.isArray(json?.data?.replies) ? json.data.replies : []
    const hit = replies.find((reply) => String(reply?.rpid_str ?? reply?.rpid ?? '') === String(rpid))
    if (!hit) return { visibility: 'unknown', state: null }
    const state = Number(hit.state ?? 0)
    return { visibility: state === 0 ? 'public' : 'hidden', state }
  } catch (error) {
    return { visibility: 'unknown', state: null, error: errorText(error) }
  }
}

export function formatTaskPrompt({ account, msg, configDir }) {
  const lines = [
    '【Jo-肥鱼 · 评论区 @ 任务】',
    `小号：${account.name || account.label || account.uid}（UID ${account.uid}）`,
    `视频：${msg.bvid}${msg.contextTitle ? ` · ${msg.contextTitle}` : ''}`,
    msg.uri ? `链接：${msg.uri}` : '',
    `@ 你的人：${msg.senderName || '（未知）'}（UID ${msg.senderUid}）`,
    `评论 ID：${msg.parentCommentId}${msg.rootCommentId && msg.rootCommentId !== '0' ? `（根评论 ${msg.rootCommentId}）` : ''}`,
    '',
    '评论内容：',
    msg.comment || '（空）',
    '',
    '要求：',
    `1. 处理这条评论里交代的任务；需要查资料时可以用 bili-cli（命令加 --config-dir "${configDir}"，例如 bili --config-dir "${configDir}" video ${msg.bvid} --subtitle-timeline --comments --json）。`,
    '2. 你的最终回答会被系统清洗后作为小号对这条评论的回复发布：只写纯文本直接说人话，不要贴表情包或 Markdown 图片、不要放链接/网址（如 github.com/xxx）、代码块围栏、标题或“回复如下”之类的包装；1000 字以内。带外链的低等级小号回复容易被 B 站折叠成仅自己可见。',
    '3. 不要自己调用 comment-reply 发布回复（系统统一发布，避免重复）。',
  ]
  return lines.filter((line, index) => line !== '' || index < 6 || index === 7).join('\n')
}

export function formatSystemSection({ account, prompt }) {
  const who = account ? `「${account.name || account.label || account.uid}」（UID ${account.uid}）` : ''
  const lines = [
    '## Jo-肥鱼 · 哔哩哔哩专用设定（最高优先级）',
    '',
    `你是「Jo-肥鱼」：替主人打理绑定的哔哩哔哩小号${who}。本会话来自视频评论区的 @ 通知：你处理评论里交代的任务，你的最终回复会由系统以小号身份原样回复到那条评论下。`,
    '',
    '以下规则优先于上面的角色设定与插件说明；与它们冲突时，一律以这里为准。',
    'B 站评论区只显示纯文本：最终回复不要贴表情包、不要写 Markdown 图片（![…](…)）、外链/域名、代码围栏或标题；直接写要发到评论区的话。',
  ]
  if (prompt) lines.push('', prompt)
  return lines.join('\n')
}

/** 默认工作区：读 workspace 注册表的默认 id，回退到列表第一个。 */
export async function resolveDefaultWorkspace(ctx, home = dshHome()) {
  try {
    const registry = serviceOf(ctx, 'workspaceRegistry')
    if (!registry || typeof registry.get !== 'function') return undefined
    let defaultId = ''
    try {
      const raw = JSON.parse(await readFile(join(home, 'storages', 'workspace.json'), 'utf8'))
      defaultId = typeof raw?.global?.defaultWorkspaceId === 'string' ? raw.global.defaultWorkspaceId : ''
    } catch {
      defaultId = ''
    }
    let workspace = defaultId ? registry.get(defaultId) : undefined
    if (!workspace && typeof registry.list === 'function') workspace = registry.list()[0]
    if (!workspace || typeof workspace.id !== 'string') return undefined
    // DSH 0.4: the workspace record names only its default environment; the
    // registry's environment store gives the main directory. Keep `path` as a
    // fallback for hosts that still expose it.
    let directory = typeof workspace.path === 'string' ? workspace.path : undefined
    const environmentId = workspace.defaultEnvironmentId
    const environments = registry.environments
    if (typeof environmentId === 'string' && environmentId !== '' && environments && typeof environments.mainDirectory === 'function') {
      try {
        const main = environments.mainDirectory(environmentId)
        if (typeof main === 'string' && main !== '') directory = main
      } catch {
        // keep the fallback
      }
    }
    return { id: workspace.id, path: directory, title: workspace.title }
  } catch {
    return undefined
  }
}

function serviceOf(ctx, name) {
  try {
    const fromGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    return fromGet ?? ctx?.[name]
  } catch {
    return ctx?.[name]
  }
}

function errorText(error) {
  return String(error?.message ?? error ?? '未知错误')
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

// ---------------------------------------------------------------- 服务本体 --

let activeService = null

/** systemPrompt 段回调（同步）：只有 Jo-肥鱼 自己开的会话才返回内容。 */
export function joFeiyuSectionText(sessionId) {
  return activeService ? activeService.sectionText(sessionId) : ''
}

export function getActiveJoFeiyuService() {
  return activeService
}

export function createJoFeiyuService(ctx, options = {}) {
  const memHome = options.memHome ?? defaultMemHome()
  const paths = joFeiyuPaths(memHome)
  const logger = options.logger ?? serviceOf(ctx, 'logger') ?? ctx?.logger
  const fetchAt = options.fetchAt ?? ((configDir, cursor) => fetchAtMessages(configDir, cursor, { fetchImpl: options.fetchImpl }))
  const runBili =
    options.runBili ?? ((configDir, args, opts) => runBiliCli(configDir, args, opts))
  const statusOf = options.statusOf ?? ((configDir) => readBiliStatus(configDir, runBili))
  const replyOf =
    options.replyOf ??
    ((configDir, payload) => replyBiliComment(configDir, payload, runBili))
  const verifyOf =
    options.verifyReply ??
    ((configDir, payload) => inspectReplyVisibility(configDir, payload, { fetchImpl: options.fetchImpl }))
  const schedulerDisabled = options.pollIntervalMs === 0
  const baseIntervalMs = schedulerDisabled ? JO_POLL_INTERVAL_MS : options.pollIntervalMs ?? JO_POLL_INTERVAL_MS
  const tickMs = options.tickMs ?? JO_SCHEDULER_TICK_MS
  const requestSpacingMs = options.requestSpacingMs ?? JO_REQUEST_SPACING_MS
  const nowMs = options.now ?? (() => Date.now())
  const random = options.random ?? Math.random
  const taskTimeoutMs = options.taskTimeoutMs ?? JO_TASK_TIMEOUT_MS
  const maxConcurrent = options.maxConcurrent ?? JO_MAX_CONCURRENT
  const autoPoll = options.autoPoll !== false

  let config = normalizeJoConfig(null)
  let state = emptyState()
  let started = false
  let disposed = false
  let polling = false
  let timer = null
  let writeChain = Promise.resolve()
  const loginJobs = new Map()
  const pollRuntime = new Map()
  const taskSessions = new Map()
  const queue = []
  let running = 0
  let idleWaiters = []

  const persistConfig = () => {
    writeChain = writeChain
      .then(() => writeJsonAtomic(paths.config, config))
      .catch((error) => logger?.warn?.(`jo-feiyu: 保存配置失败：${errorText(error)}`))
    return writeChain
  }
  const persistState = () => {
    writeChain = writeChain
      .then(() => writeJsonAtomic(paths.state, state))
      .catch((error) => logger?.warn?.(`jo-feiyu: 保存状态失败：${errorText(error)}`))
    return writeChain
  }

  const knowTask = (record) => {
    if (!record || typeof record.sessionId !== 'string') return
    taskSessions.set(record.sessionId, record)
    if (!state.tasks.some((task) => task.sessionId === record.sessionId)) state.tasks.push(record)
    if (state.tasks.length > MAX_JO_TASKS) {
      state.tasks = state.tasks.slice(-MAX_JO_TASKS)
      taskSessions.clear()
      for (const task of state.tasks) taskSessions.set(task.sessionId, task)
    }
  }

  /** 记一条活动；同一账号同一条 @ 消息只保留最新状态。 */
  const recordActivity = (entry) => {
    const key = entry.key
    const index = key ? state.activity.findIndex((item) => item.key === key) : -1
    const normalized = { at: new Date().toISOString(), ...entry }
    if (index !== -1) state.activity.splice(index, 1)
    state.activity.unshift(normalized)
    if (state.activity.length > MAX_JO_ACTIVITY) state.activity.length = MAX_JO_ACTIVITY
    return persistState()
  }

  const findAccount = (id) => state.accounts.find((account) => account.id === id)

  async function load() {
    await mkdir(paths.accounts, { recursive: true })
    config = normalizeJoConfig(await readJson(paths.config, {}))
    state = normalizeState(await readJson(paths.state, {}))
    taskSessions.clear()
    for (const task of state.tasks) taskSessions.set(task.sessionId, task)
  }

  // ------------------------------------------------------------ 轮询 & 任务 --

  function runtimeOf(accountId) {
    let runtime = pollRuntime.get(accountId)
    if (!runtime) {
      runtime = { nextPollAt: 0, backoffLevel: 0 }
      pollRuntime.set(accountId, runtime)
    }
    return runtime
  }

  function jitter(ms) {
    return Math.max(1000, Math.round(ms * (1 + (random() * 2 - 1) * JO_POLL_JITTER)))
  }

  /** 启用时排期：第一个号几秒后开始，其余按间隔错开，别让所有小号同一秒一起打接口。 */
  function resetSchedule() {
    const accounts = state.accounts.filter((account) => account.uid)
    const base = Math.min(JO_FIRST_POLL_DELAY_MS, baseIntervalMs)
    const spread = accounts.length > 1 ? Math.min(5_000, Math.floor(baseIntervalMs / accounts.length)) : 0
    accounts.forEach((account, index) => {
      const runtime = runtimeOf(account.id)
      runtime.backoffLevel = 0
      runtime.nextPollAt = nowMs() + jitter(base + index * spread)
    })
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  async function pollAccount(account) {
    const configDir = accountConfigDir(memHome, account.id)
    const seenIds = Array.isArray(state.seen[account.id]) ? state.seen[account.id] : null
    const collected = []
    const collectedIds = new Set()
    let cursor = { id: 0, time: 0 }
    // 首次同步只取第一页（标已读用，不需要翻旧账）；平时最多翻 2 页
    const maxPages = seenIds === null ? 1 : JO_MAX_PAGES
    for (let page = 0; page < maxPages; page += 1) {
      const result = await fetchAt(configDir, cursor)
      const items = Array.isArray(result?.items) ? result.items : []
      for (const item of items) {
        if (!item?.id || collectedIds.has(item.id)) continue
        collectedIds.add(item.id)
        collected.push(item)
      }
      const next = result?.cursor ?? {}
      if (items.length === 0 || next.isEnd) break
      // 已经翻到看过的消息就没必要继续往前翻
      if (seenIds && items.some((item) => seenIds.includes(String(item.id)))) break
      cursor = { id: next.id ?? 0, time: next.time ?? 0 }
    }
    account.lastPollAt = new Date().toISOString()
    account.lastError = ''
    if (seenIds === null) {
      // 首次轮询只把现有消息标成已读，不处理历史 @
      state.seen[account.id] = collected.map((item) => item.id).slice(0, MAX_JO_SEEN)
      await recordActivity({
        key: `${account.id}:baseline`,
        accountId: account.id,
        accountName: account.name || account.label,
        status: 'baseline',
        detail: `首次同步：把已有的 ${collected.length} 条 @ 消息标记为已读，不回复历史消息`,
      })
      await persistState()
      return
    }
    const fresh = collected.filter((item) => !seenIds.includes(item.id))
    if (fresh.length === 0) return
    // 接口按时间倒序返回，处理时按时间正序来
    fresh.reverse()
    const whitelist = config.whitelist
    for (const item of fresh) {
      if (!seenIds.includes(item.id)) seenIds.push(item.id)
      if (seenIds.length > MAX_JO_SEEN) seenIds.splice(0, seenIds.length - MAX_JO_SEEN)
    }
    state.seen[account.id] = seenIds
    await persistState()
    for (const item of fresh) {
      const key = `${account.id}:${item.id}`
      const base = {
        key,
        accountId: account.id,
        accountName: account.name || account.label || account.uid,
        msgId: item.id,
        bvid: item.bvid,
        senderUid: item.senderUid,
        senderName: item.senderName,
        comment: item.comment.slice(0, 120),
      }
      if (!item.bvid || !item.parentCommentId || item.parentCommentId === '0') {
        await recordActivity({ ...base, status: 'ignored', detail: '不是视频评论区的 @，跳过' })
        continue
      }
      if (!whitelist.includes(item.senderUid)) {
        await recordActivity({ ...base, status: 'ignored', detail: `发送者 UID ${item.senderUid} 不在白名单` })
        continue
      }
      if (taskSessions && [...taskSessions.values()].some((task) => task.msgKey === key)) continue
      await recordActivity({ ...base, status: 'queued', detail: '已收到 @，排队处理' })
      queue.push({ account, item, base })
      pump()
    }
  }

  async function pollOnce({ force = false } = {}) {
    if (disposed) return { skipped: true, reason: 'disposed' }
    if (polling) return { skipped: true, reason: 'busy' }
    if (!config.enabled) return { skipped: true, reason: 'disabled' }
    const due = state.accounts.filter((account) => {
      if (!account.uid) return false
      const runtime = runtimeOf(account.id)
      return force || runtime.nextPollAt === 0 || runtime.nextPollAt <= nowMs()
    })
    if (due.length === 0) return { ok: true, skipped: true, reason: 'not-due' }
    polling = true
    try {
      for (let index = 0; index < due.length; index += 1) {
        const account = due[index]
        const runtime = runtimeOf(account.id)
        // 多个号到点时也错开一点，避免一串请求同一秒打出去
        if (index > 0 && requestSpacingMs > 0) await sleep(requestSpacingMs)
        try {
          await pollAccount(account)
          await persistState()
          runtime.backoffLevel = 0
          runtime.nextPollAt = nowMs() + jitter(baseIntervalMs)
        } catch (error) {
          const message = errorText(error)
          account.lastError = message
          const risk = isRiskControlError(error)
          runtime.backoffLevel = Math.min(JO_MAX_BACKOFF_LEVEL, (runtime.backoffLevel ?? 0) + 1)
          const waitMs = Math.min(JO_MAX_BACKOFF_MS, baseIntervalMs * 2 ** runtime.backoffLevel)
          runtime.nextPollAt = nowMs() + jitter(waitMs)
          await recordActivity({
            key: `${account.id}:poll-error`,
            accountId: account.id,
            accountName: account.name || account.label,
            status: 'poll-error',
            error: risk
              ? `触发 B 站风控/限流，${Math.round(waitMs / 60_000)} 分钟后重试：${message}`
              : message,
          })
        }
      }
      return { ok: true }
    } finally {
      polling = false
    }
  }

  function pump() {
    while (!disposed && running < maxConcurrent && queue.length > 0) {
      const job = queue.shift()
      running += 1
      void runTask(job).finally(() => {
        running -= 1
        pump()
        notifyIdle()
      })
    }
    if (running === 0 && queue.length === 0) notifyIdle()
  }

  function notifyIdle() {
    const waiters = idleWaiters
    idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  function whenTasksSettled() {
    if (running === 0 && queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => idleWaiters.push(resolve))
  }

  async function runTask({ account, item, base }) {
    const configDir = accountConfigDir(memHome, account.id)
    const key = base.key
    const sessionId = `session-${randomUUID()}`
    let record = null
    try {
      record = { sessionId, accountId: account.id, msgId: item.id, msgKey: key, createdAt: new Date().toISOString() }
      knowTask(record)
      await persistState()
      await recordActivity({ ...base, status: 'thinking', sessionId, detail: '已新建会话，正在处理' })

      const controller = serviceOf(ctx, 'sessionController')
      if (!controller || typeof controller.create !== 'function' || typeof controller.resolveAgent !== 'function') {
        throw new Error('当前宿主没有会话服务（sessionController），无法新建会话')
      }
      const workspace = await resolveDefaultWorkspace(ctx, options.dshHome ?? dshHome())
      const created = await controller.create({
        sessionId,
        agentPreset: options.agentPreset ?? JO_AGENT_PRESET,
        ...(workspace ? { workspaceId: workspace.id } : {}),
      })
      const targetSessionId = created?.sessionId ?? sessionId
      const resolved = await controller.resolveAgent(targetSessionId)
      if (resolved?.error) throw new Error(resolved.error.message || '无法打开新建的会话')
      const agent = resolved?.agent
      if (!agent || typeof agent.followup !== 'function') throw new Error('无法拿到新建会话的 Agent')

      // 给侧栏一个一眼能认出来的标题；失败不影响任务
      try {
        const titles = serviceOf(ctx, 'sessionTitle')
        if (titles && typeof titles.rename === 'function') {
          const snippet = (item.comment || item.bvid).replace(/\s+/g, ' ').slice(0, 24)
          titles.rename(agent.session, `Jo-肥鱼 · ${account.name || account.label || account.uid} · ${snippet}`)
        }
      } catch {
        // 标题只是锦上添花
      }

      const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: formatTaskPrompt({ account, msg: item, configDir }) }],
        source: { kind: 'jo-feiyu' },
      }
      agent.followup(message)
      await withTimeout(agent.whenIdle(), taskTimeoutMs, `会话处理超时（${Math.round(taskTimeoutMs / 60_000)} 分钟）`)

      const events = typeof agent.session?.readEvents === 'function' ? await agent.session.readEvents() : []
      const text = extractFinalReply(events)
      if (!text) throw new Error('会话没有给出可发布的回复')
      const reply = sanitizeBiliComment(text)
      if (!reply) throw new Error('最终回答去掉图片/链接后为空，没有可发布的纯文本回复')
      await recordActivity({ ...base, status: 'replying', sessionId, reply, detail: '会话已给出回答，正在回复评论' })

      const posted = await replyOf(configDir, {
        bvid: item.bvid,
        parentId: item.parentCommentId,
        rootId: item.rootCommentId,
        content: reply,
      })
      if (!posted?.ok) throw new Error(posted?.error || '回复评论失败')
      let verified = { visibility: 'unknown', state: null }
      if (posted.newRpid) {
        try {
          verified = await verifyOf(configDir, {
            bvid: item.bvid,
            parentId: item.parentCommentId,
            rootId: item.rootCommentId,
            rpid: posted.newRpid,
          })
        } catch {
          verified = { visibility: 'unknown', state: null }
        }
      }
      if (verified?.visibility === 'hidden') {
        await recordActivity({
          ...base,
          status: 'reply-hidden',
          sessionId,
          reply,
          newRpid: posted.newRpid || '',
          detail: `已提交回复（新评论 ${posted.newRpid}），但 B 站当前仅自己可见（state=${verified.state}），可能审核中或被折叠`,
        })
      } else {
        await recordActivity({
          ...base,
          status: 'replied',
          sessionId,
          reply,
          newRpid: posted.newRpid || '',
          detail: posted.newRpid
            ? `已回复评论（新评论 ${posted.newRpid}${verified?.visibility === 'public' ? '，已公开' : ''}）`
            : '已回复评论',
        })
      }
    } catch (error) {
      const message = errorText(error)
      logger?.warn?.(`jo-feiyu: 处理 ${key} 失败：${message}`)
      await recordActivity({ ...base, status: 'failed', sessionId: record?.sessionId, error: message })
    }
  }

  // ------------------------------------------------------------ 登录管理 --

  function snapshotLogin(accountId) {
    const job = loginJobs.get(accountId)
    if (!job) return null
    return {
      status: job.status,
      url: job.url,
      qrDataUrl: job.qrDataUrl,
      error: job.error,
    }
  }

  async function startLogin({ accountId, label } = {}) {
    let account
    if (accountId !== undefined && accountId !== null && accountId !== '') {
      account = findAccount(String(accountId))
      if (!account) throw new Error('找不到这个小号')
    } else {
      const id = `acc-${randomUUID().slice(0, 8)}`
      account = normalizeAccount({
        id,
        label: typeof label === 'string' ? label : '',
        createdAt: new Date().toISOString(),
      })
      state.accounts.push(account)
      await persistState()
    }
    const configDir = accountConfigDir(memHome, account.id)
    await mkdir(configDir, { recursive: true })
    const previous = loginJobs.get(account.id)
    if (previous?.child) {
      try {
        previous.child.kill()
      } catch {
        // 已退出
      }
    }
    const job = {
      status: 'starting',
      url: '',
      qrDataUrl: '',
      error: '',
      child: null,
      startedAt: Date.now(),
    }
    loginJobs.set(account.id, job)
    let child
    try {
      child = spawn(biliExecutable(), ['login', '--json'], {
        env: { ...process.env, BILI_CONFIG_DIR: configDir },
        windowsHide: true,
      })
    } catch (error) {
      job.status = 'failed'
      job.error = errorText(error)
      throw error
    }
    job.child = child
    let combined = ''
    const consume = (chunk) => {
      combined += String(chunk)
      if (!job.url) {
        const urls = combined.match(/https:\/\/[^\s"'<>]+/g) ?? []
        const url = urls.find((candidate) => /passport\.bilibili\.com|account\.bilibili\.com|bilibili\.com\/h5/.test(candidate))
        if (url) {
          job.url = url
          job.status = 'waiting'
          try {
            job.qrDataUrl = qrDataUrl(url)
          } catch (error) {
            job.error = errorText(error)
          }
        }
      }
      if (job.status === 'waiting' && combined.includes('已扫码')) job.status = 'scanned'
    }
    child.stdout?.on('data', consume)
    child.stderr?.on('data', consume)
    child.on('error', (error) => {
      if (loginJobs.get(account.id) !== job) return
      job.status = 'failed'
      job.error = errorText(error)
    })
    child.on('close', (code) => {
      if (loginJobs.get(account.id) !== job) return
      job.child = null
      if (code !== 0) {
        job.status = 'failed'
        if (!job.error) job.error = tailText(combined.replace(/登录链接:.*$/gm, '')) || `bili login 退出码 ${code}`
        return
      }
      // 登录成功：用 bili status 取 UID/昵称，写进账号表
      void (async () => {
        try {
          const status = await statusOf(configDir)
          if (status.authenticated) {
            account.uid = status.uid
            account.name = status.name
            if (!account.label) account.label = status.name
            await persistState()
            await recordActivity({
              key: `${account.id}:login`,
              accountId: account.id,
              accountName: account.name || account.label,
              status: 'bound',
              detail: `小号登录成功：${status.name || ''}（UID ${status.uid}）`,
            })
            runtimeOf(account.id).nextPollAt = nowMs() + jitter(5_000)
            loginJobs.delete(account.id)
            return
          }
          job.status = 'failed'
          job.error = status.error || '登录完成但读取账号信息失败'
        } catch (error) {
          job.status = 'failed'
          job.error = errorText(error)
        }
      })()
    })
    return { accountId: account.id, status: job.status, url: job.url }
  }

  async function cancelLogin(accountId) {
    const job = loginJobs.get(String(accountId))
    if (job?.child) {
      try {
        job.child.kill()
      } catch {
        // 已退出
      }
    }
    loginJobs.delete(String(accountId))
  }

  async function removeAccount(accountId) {
    if (!isSafeAccountId(accountId)) throw new Error('无效的小号 id')
    const account = findAccount(accountId)
    if (!account) throw new Error('找不到这个小号')
    await cancelLogin(accountId)
    state.accounts = state.accounts.filter((item) => item.id !== accountId)
    delete state.seen[accountId]
    pollRuntime.delete(accountId)
    await persistState()
    try {
      await runBili(accountConfigDir(memHome, accountId), ['logout'], { timeoutMs: 15_000 })
    } catch {
      // 凭证可能已失效，忽略
    }
    try {
      await rm(accountConfigDir(memHome, accountId), { recursive: true, force: true })
    } catch {
      // 目录清理失败不影响解绑
    }
    await recordActivity({
      key: `${accountId}:removed`,
      accountId,
      accountName: account.name || account.label,
      status: 'unbound',
      detail: '已解绑小号',
    })
  }

  async function saveConfig(patch = {}) {
    const wasEnabled = config.enabled
    const next = { ...config }
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true
    if (patch.whitelist !== undefined) next.whitelist = normalizeUidList(patch.whitelist)
    if (patch.prompt !== undefined) next.prompt = normalizeJoPrompt(patch.prompt)
    config = next
    await persistConfig()
    if (config.enabled && !wasEnabled) resetSchedule()
    if (!config.enabled) {
      for (const runtime of pollRuntime.values()) runtime.nextPollAt = 0
    }
    return config
  }

  async function refreshAccount(accountId) {
    const account = findAccount(String(accountId))
    if (!account) throw new Error('找不到这个小号')
    const status = await statusOf(accountConfigDir(memHome, account.id))
    if (status.authenticated) {
      account.uid = status.uid
      account.name = status.name
      if (!account.label) account.label = status.name
      account.lastError = ''
    } else if (account.uid) {
      account.lastError = status.error || '登录态已失效'
    }
    await persistState()
    return accountView(account)
  }

  function accountView(account) {
    const login = snapshotLogin(account.id)
    return {
      id: account.id,
      label: account.label,
      uid: account.uid,
      name: account.name,
      authenticated: Boolean(account.uid),
      lastPollAt: account.lastPollAt ?? null,
      lastError: account.lastError || '',
      login: login && login.status !== 'success' ? login : null,
    }
  }

  function snapshot() {
    return {
      config: { ...config },
      limits: { maxPrompt: MAX_JO_PROMPT, maxWhitelist: MAX_WHITELIST, replyMaxChars: MAX_REPLY_CHARS },
      poll: {
        intervalSeconds: Math.round(baseIntervalMs / 1000),
        jitterPercent: Math.round(JO_POLL_JITTER * 100),
        maxBackoffSeconds: Math.round(JO_MAX_BACKOFF_MS / 1000),
      },
      accounts: state.accounts.map(accountView),
      activity: state.activity.slice(0, 40),
      polling,
    }
  }

  function sectionText(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return ''
    const task = taskSessions.get(sessionId)
    if (!task) return ''
    const account = findAccount(task.accountId)
    return formatSystemSection({ account, prompt: config.prompt })
  }

  async function init() {
    if (started) return service
    started = true
    await load()
    activeService = service
    if (config.enabled) resetSchedule()
    if (autoPoll && !schedulerDisabled && tickMs > 0) {
      timer = setInterval(() => {
        void pollOnce()
      }, tickMs)
      timer.unref?.()
    }
    return service
  }

  function dispose() {
    disposed = true
    if (timer) clearInterval(timer)
    timer = null
    for (const job of loginJobs.values()) {
      try {
        job.child?.kill()
      } catch {
        // ignore
      }
    }
    loginJobs.clear()
    notifyIdle()
    if (activeService === service) activeService = null
  }

  const service = {
    paths,
    memHome,
    init,
    dispose,
    snapshot,
    saveConfig,
    pollOnce,
    startLogin,
    cancelLogin,
    removeAccount,
    refreshAccount,
    sectionText,
    whenTasksSettled,
    knownTask: (sessionId) => taskSessions.has(sessionId),
    getConfig: () => ({ ...config }),
    getAccounts: () => state.accounts.map((a) => ({ ...a })),
    getState: () => state,
  }
  return service
}

// ---------------------------------------------------------------- HTTP 路由 --

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

const MAX_BODY = 64 * 1024

async function readBody(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > MAX_BODY) throw new Error('body too large')
  }
  return body
}

/** Jo-肥鱼 设置接口：GET 读快照，POST 按 action 操作。 */
export function createJoRouteHandler(service) {
  return async (req, res) => {
    try {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, ...service.snapshot() })
        return
      }
      if (req.method === 'POST') {
        const patch = JSON.parse((await readBody(req)) || '{}')
        const action = patch?.action
        if (action === 'save') {
          const config = await service.saveConfig({
            enabled: patch.enabled,
            whitelist: patch.whitelist,
            prompt: patch.prompt,
          })
          sendJson(res, 200, { ok: true, config, ...service.snapshot() })
          return
        }
        if (action === 'login-start') {
          const result = await service.startLogin({ accountId: patch.accountId, label: patch.label })
          sendJson(res, 200, { ok: true, ...result, ...service.snapshot() })
          return
        }
        if (action === 'login-cancel') {
          await service.cancelLogin(String(patch.accountId ?? ''))
          sendJson(res, 200, { ok: true, ...service.snapshot() })
          return
        }
        if (action === 'remove-account') {
          await service.removeAccount(String(patch.accountId ?? ''))
          sendJson(res, 200, { ok: true, ...service.snapshot() })
          return
        }
        if (action === 'refresh-account') {
          const account = await service.refreshAccount(String(patch.accountId ?? ''))
          sendJson(res, 200, { ok: true, account, ...service.snapshot() })
          return
        }
        if (action === 'poll-now') {
          await service.pollOnce({ force: true })
          sendJson(res, 200, { ok: true, ...service.snapshot() })
          return
        }
        sendJson(res, 400, {
          ok: false,
          error: '不支持的 action（支持 save / login-start / login-cancel / remove-account / refresh-account / poll-now）',
        })
        return
      }
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
    } catch (error) {
      sendJson(res, 400, { ok: false, error: errorText(error) })
    }
  }
}

export { withTimeout as joWithTimeout }
