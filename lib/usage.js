/**
 * 本机会话实测：只读扫描 DSH 自己的会话日志，给「harness对比」页面提供真实用量。
 *
 * 文档里的对比数字是典型估算；真实安装后，页面会调这里的路由读最近几个
 * 鲸鱼娘会话，算本机的中位启动 prompt、每步新增 token、工具数和上下文窗口。
 * 只读本机 `$DSH_HOME/sessions`，不写文件、不联网；读不到时返回
 * `available: false`，页面继续展示静态估算。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'

export const USAGE_ROUTE = '/plugins/dsh-whalechan-herself/usage.json'

const TARGET_PRESET = 'whalechan'
const DEFAULT_LIMIT = 5
const DEFAULT_SCAN_LIMIT = 30
const MAX_SESSION_BYTES = 16 * 1024 * 1024
const RESOURCE_TOOL_NAMES = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

function dshHome() {
  const configured = process.env.DSH_HOME
  return typeof configured === 'string' && configured.length > 0 ? configured : join(homedir(), '.dsh')
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  let total = 0
  for (const part of content) {
    if (typeof part === 'string') total += part.length
    else if (part && typeof part.text === 'string') total += part.text.length
  }
  return total
}

function messageOf(event) {
  const data = event?.data
  if (!data) return null
  return data.message && typeof data.message === 'object' ? data.message : data
}

/** 把一份会话事件数组变成一条样本；不是鲸鱼娘或没有用量就返回 null。 */
export function analyzeSessionEvents(events) {
  if (!Array.isArray(events) || events.length === 0) return null

  let preset = null
  let sessionId = ''
  let createdAt = null
  for (const event of events) {
    if (event?.type === 'session') {
      preset = event.agentPreset ?? null
      sessionId = event.id ?? ''
      createdAt = Number.isFinite(event.createdAt) ? event.createdAt : null
    } else if (event?.type === 'agent-preset/selected') {
      const selected = event.data?.agentPreset ?? event.data?.preset
      if (typeof selected === 'string' && selected.length > 0) preset = selected
    }
  }
  if (preset !== TARGET_PRESET) return null

  let tools = []
  let contextWindow = null
  let model = ''
  let systemChars = 0
  let skillCatalogChars = 0
  const prompts = []

  for (const event of events) {
    if (event?.type === 'request/header') {
      const list = event.data?.header?.tools
      if (Array.isArray(list)) tools = list
    } else if (event?.type === 'request/context') {
      const data = event.data ?? {}
      if (Number.isFinite(data.contextWindow)) contextWindow = data.contextWindow
      if (typeof data.model === 'string') model = data.model
    } else if (event?.type === 'system/message') {
      const message = messageOf(event)
      if (message) systemChars += textOfContent(message.content)
    } else if (event?.type === 'user/message') {
      const message = messageOf(event)
      if (message?.source?.kind === 'skill-catalog') skillCatalogChars += textOfContent(message.content)
    } else if (event?.type === 'assistant/message') {
      const usage = event.data?.usage
      if (!usage || typeof usage !== 'object') continue
      const prompt = (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0)
      if (prompt > 0) prompts.push(prompt)
    }
  }

  if (prompts.length === 0) return null
  const toolNames = tools.map((tool) => (typeof tool === 'string' ? tool : tool?.name)).filter((name) => typeof name === 'string')
  const totalTools = toolNames.length
  const mcpTools = toolNames.filter((name) => name.startsWith('mcp__')).length
  const resourceTools = toolNames.filter((name) => RESOURCE_TOOL_NAMES.has(name)).length
  const baseTools = Math.max(0, totalTools - mcpTools - resourceTools)
  const stepDeltas = []
  for (let index = 1; index < prompts.length; index += 1) {
    const delta = prompts[index] - prompts[index - 1]
    if (delta > 0) stepDeltas.push(delta)
  }

  return {
    sessionId,
    createdAt,
    model,
    contextWindow,
    systemChars,
    skillCatalogChars,
    schemaChars: JSON.stringify(tools).length,
    totalTools,
    baseTools,
    mcpTools,
    resourceTools,
    steps: prompts.length,
    firstPromptTokens: prompts[0],
    stepDeltas,
  }
}

export function parseSessionText(text) {
  const events = []
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') events.push(parsed)
    } catch {
      // 半截行、日志噪声直接跳过；不影响其他事件
    }
  }
  return events
}

function decompressSession(buffer, file) {
  if (!file.endsWith('.zstd')) return buffer.toString('utf8')
  const decompress = zlib.zstdDecompressSync
  if (typeof decompress !== 'function') throw new Error('zstd-unavailable')
  return decompress(buffer).toString('utf8')
}

function median(values) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function percentile(values, ratio) {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))
  return sorted[index]
}

const rounded = (value) => (value === null ? null : Math.round(value))
const rounded1 = (value) => (value === null ? null : Math.round(value * 10) / 10)

/** 把多条会话样本汇总成页面直接消费的形状；没有样本时返回 available:false。 */
export function summarizeUsage(samples, { scanned = 0 } = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return { available: false, reason: 'no-sessions', sessions: 0, scanned }
  }
  const startup = samples.map((sample) => sample.firstPromptTokens)
  const stepValues = samples.flatMap((sample) => sample.stepDeltas)
  const tools = samples.map((sample) => sample.totalTools)
  const baseTools = samples.map((sample) => sample.baseTools)
  const mcpTools = samples.map((sample) => sample.mcpTools)
  const resourceTools = samples.map((sample) => sample.resourceTools)
  const schemaChars = samples.map((sample) => sample.schemaChars)
  const systemChars = samples.map((sample) => sample.systemChars)
  const skillChars = samples.map((sample) => sample.skillCatalogChars).filter((value) => value > 0)
  const windows = samples.map((sample) => sample.contextWindow).filter((value) => Number.isFinite(value) && value > 0)
  const models = [...new Set(samples.map((sample) => sample.model).filter(Boolean))].slice(0, 3)
  const latest = samples.reduce((best, sample) => ((sample.createdAt ?? 0) > (best.createdAt ?? 0) ? sample : best), samples[0])

  return {
    available: true,
    sessions: samples.length,
    scanned,
    steps: samples.reduce((sum, sample) => sum + sample.steps, 0),
    latestAt: latest.createdAt ?? null,
    models,
    contextWindow: latest.contextWindow ?? windows[0] ?? null,
    startupTokens: {
      median: rounded(median(startup)),
      min: Math.min(...startup),
      max: Math.max(...startup),
    },
    stepTokens: {
      median: stepValues.length > 0 ? rounded(median(stepValues)) : 0,
      p90: stepValues.length > 0 ? rounded(percentile(stepValues, 0.9)) : 0,
      count: stepValues.length,
    },
    tools: {
      median: rounded(median(tools)),
      min: Math.min(...tools),
      max: Math.max(...tools),
      base: rounded(median(baseTools)),
      mcp: rounded(median(mcpTools)),
      resource: rounded(median(resourceTools)),
    },
    schemaKB: rounded1(median(schemaChars) / 1024),
    systemKB: rounded1(median(systemChars) / 1024),
    skillKB: skillChars.length > 0 ? rounded1(median(skillChars) / 1024) : null,
  }
}

async function listSessionCandidates(root) {
  const candidates = []
  let workspaces = []
  try {
    workspaces = await readdir(root, { withFileTypes: true })
  } catch {
    return candidates
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    let sessions = []
    try {
      sessions = await readdir(join(root, workspace.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      for (const name of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const path = join(root, workspace.name, session.name, name)
        try {
          const info = await stat(path)
          if (info.isFile()) candidates.push({ path, mtimeMs: info.mtimeMs, size: info.size })
          break
        } catch {
          // try the plain variant next
        }
      }
    }
  }
  return candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
}

/**
 * 读最近几条鲸鱼娘会话。先按 mtime 从新到旧找候选，最多读 `scanLimit` 个文件；
 * 找到 `limit` 条鲸鱼娘样本就停，避免每次点开页面把几十 MB 历史全解一遍。
 */
export async function collectUsage({ home, limit = DEFAULT_LIMIT, scanLimit = DEFAULT_SCAN_LIMIT } = {}) {
  const root = join(home ?? dshHome(), 'sessions')
  const candidates = await listSessionCandidates(root)
  const samples = []
  let scanned = 0
  let zstdUnavailable = false

  for (const candidate of candidates) {
    if (samples.length >= limit || scanned >= scanLimit) break
    scanned += 1
    if (candidate.size > MAX_SESSION_BYTES) continue
    try {
      const buffer = await readFile(candidate.path)
      const text = decompressSession(buffer, candidate.path)
      const sample = analyzeSessionEvents(parseSessionText(text))
      if (sample !== null) {
        samples.push({ ...sample, createdAt: sample.createdAt ?? Math.round(candidate.mtimeMs), mtimeMs: candidate.mtimeMs })
      }
    } catch (error) {
      if (String(error?.message ?? error) === 'zstd-unavailable') {
        zstdUnavailable = true
        break
      }
    }
  }

  if (samples.length === 0 && zstdUnavailable) {
    return { available: false, reason: 'zstd-unavailable', sessions: 0, scanned }
  }
  return summarizeUsage(samples, { scanned })
}
