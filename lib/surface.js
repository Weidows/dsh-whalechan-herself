/**
 * Surface guard for the whalechan preset.
 *
 * Standard-style DSH presets let the model see too much:
 *   - every preset tool contributes a JSON schema in request/header.tools;
 *   - many plugins also add guidance sections (`tool:*`) in the system prompt;
 *   - host/profile MCP servers add server instructions + tool schemas;
 *   - CUA/profile bundles add their own sections and tools.
 * The same capability therefore appears as description + guidance + schema, and
 * 90+ tools can be sent on every request even for "你好".
 *
 * This guard keeps only a small explicit tool allowlist for agents created by
 * the whalechan preset, and keeps only the non-duplicated system sections
 * (identity, whalechan persona/custom, file-reference and harness source).
 * Tool guidance sections, MCP/CUA/UI sections and hook-injected plugin sections
 * are dropped. It affects only this preset's agents; other presets are untouched.
 */
export const DEFAULT_ALLOWED_TOOLS = Object.freeze([
  'pwsh',
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'read_image',
  'job_list',
  'job_output',
  'job_kill',
  'web_search',
  'web_fetch',
  'ask_user_question',
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
  'skill',
  'skill_manage',
  'subagent',
  'session_search',
  'sticker',
])

/** MCP resource tools kept alongside `mcp__*` server tools when MCP is enabled. */
export const MCP_RESOURCE_TOOLS = Object.freeze([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/** Sections kept in the whalechan system prompt. Everything else is dropped. */
export const KEPT_SECTIONS = Object.freeze([
  'harness:identity',
  'deployment:persona-prefix',
  'context:file-reference',
  'harness:source',
  'whalechan:custom',
  'jo-feiyu:bilibili',
  'deployment:persona-suffix',
])

/** MCP-owned system sections; kept only while MCP is enabled. */
export function isMcpSectionName(name) {
  return name === 'mcp-resource-servers' || (typeof name === 'string' && name.startsWith('mcp:'))
}

const MAX_RESTRICT_ROUNDS = 6
const KNOWN_PROBE = '__whalechan_probe__'
const KNOWN_MARKER = '; known inherited tools: '

/**
 * Keep only allowed section text. Disallowed sections stay in the presentation
 * as empty text (and without `complete`/replacement notice): presentation
 * omission leaves already-committed instructions in place, while an empty
 * section withdraws them from an existing Session; a fresh Session admits no
 * empty blocks because uncommitted empty sections are skipped.
 * @param {readonly { name?: string, order?: number, text?: string }[]} sections
 * @param {readonly string[] | Set<string> | ((name: string) => boolean)} keep
 * @returns {readonly any[]}
 */
export function filterSections(sections, keep = KEPT_SECTIONS) {
  if (!Array.isArray(sections)) return sections
  const allows = typeof keep === 'function'
    ? keep
    : (() => { const allowed = keep instanceof Set ? keep : new Set(keep); return (name) => allowed.has(name) })()
  return sections.map((section) => {
    if (section === null || typeof section !== 'object') return section
    if (allows(section.name)) return section
    return { name: section.name, order: section.order, text: '', replacement: '', interpolate: false }
  })
}

/**
 * Extract unknown allow-list names from a `tools.restrict({ allow })` error.
 * The registry reports unknown inherited names in its error message; removing
 * them lets optional profile tools (e.g. session_search) be listed in the
 * default allowlist without failing agent creation on lean profiles.
 * @param {unknown} error
 * @returns {string[]}
 */
export function unknownAllowedNames(error) {
  const message = String(error?.message ?? error ?? '')
  const start = message.indexOf('unknown inherited tool')
  const end = message.indexOf('; known inherited tools:')
  if (start === -1 || end === -1 || end <= start) return []
  return [...message.slice(start, end).matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/**
 * Parse the `known inherited tools: a, b, c` list from a restrict() error.
 * @param {unknown} error
 * @returns {Set<string>}
 */
export function parseKnownInheritedNames(error) {
  const message = String(error?.message ?? error ?? '')
  const index = message.indexOf(KNOWN_MARKER)
  if (index === -1) return new Set()
  const tail = message.slice(index + KNOWN_MARKER.length).trim()
  if (tail.length === 0 || tail === '(none)') return new Set()
  return new Set(tail.split(',').map((name) => name.trim().replace(/^"|"$/g, '')).filter((name) => name.length > 0))
}

/**
 * Find the inherited tool names for this Agent. Prefer the public listing;
 * fall back to a harmless rejected `restrict()` probe whose error enumerates
 * the same known inherited names.
 * @param {{ getAll?: () => readonly { name?: string }[], restrict?: Function }} tools
 * @returns {Set<string>}
 */
export function discoverInheritedNames(tools) {
  if (typeof tools?.restrict === 'function') {
    try {
      const dispose = tools.restrict({ allow: [KNOWN_PROBE] })
      if (typeof dispose === 'function') dispose()
    } catch (error) {
      const known = parseKnownInheritedNames(error)
      if (known.size > 0) return known
    }
  }
  if (typeof tools?.getAll === 'function') {
    try {
      const all = tools.getAll()
      if (Array.isArray(all)) {
        const names = new Set(all.map((tool) => tool?.name).filter((name) => typeof name === 'string' && name.length > 0))
        if (names.size > 0) return names
      }
    } catch {
      // no listing available
    }
  }
  return new Set()
}

function normalizeRequested(requested) {
  return [...new Set((Array.isArray(requested) ? requested : DEFAULT_ALLOWED_TOOLS)
    .filter((name) => typeof name === 'string' && name.length > 0))]
}

/** Apply the legacy pure allowlist; used when MCP is off or names can't be discovered. */
function applyWithAllowlist(tools, ctx, requested) {
  let allow = normalizeRequested(requested)
  if (allow.length === 0) return { applied: false, mode: 'allow', allow, deny: [] }

  for (let round = 0; round < MAX_RESTRICT_ROUNDS; round += 1) {
    try {
      tools.restrict({ allow })
      return { applied: true, mode: 'allow', allow, deny: [] }
    } catch (error) {
      const unknown = unknownAllowedNames(error)
      if (unknown.length === 0) {
        ctx?.logger?.warn?.(`whalechan: 工具白名单应用失败（不影响会话）：${String(error?.message ?? error)}`)
        return { applied: false, mode: 'allow', allow: [], deny: [] }
      }
      const before = allow.length
      allow = allow.filter((name) => !unknown.includes(name))
      if (allow.length === before || allow.length === 0) {
        ctx?.logger?.warn?.(`whalechan: 工具白名单里有不可用工具，已跳过：${unknown.join(', ')}`)
        return { applied: false, mode: 'allow', allow: [], deny: [] }
      }
    }
  }
  ctx?.logger?.warn?.('whalechan: 工具白名单反复重试仍失败，保留默认工具表面')
  return { applied: false, mode: 'allow', allow: [], deny: [] }
}

/**
 * Apply the 19-tool surface to one agent scope. MCP is enabled by default:
 * when MCP is on, a deny-list is computed from inherited names so every
 * `mcp__*` tool (including tools added after this check) and MCP resource
 * tools stay visible while unrelated bundle tools are hidden. If names cannot
 * be discovered, fall back to the explicit allow-list (MCP may be absent).
 * @param {{ ctx?: { tools?: { restrict?: Function, getAll?: Function } } }} agent
 * @param {{ logger?: { warn?: (message: string) => void } }} ctx
 * @param {readonly string[]} requested
 * @param {{ mcp?: boolean }} [options]
 */
export function applyToolAllowlist(agent, ctx, requested = DEFAULT_ALLOWED_TOOLS, options = {}) {
  const tools = agent?.ctx?.tools
  if (typeof tools?.restrict !== 'function') return { applied: false, mode: 'none', allow: [], deny: [] }
  const base = normalizeRequested(requested)
  if (base.length === 0) return { applied: false, mode: 'none', allow: [], deny: [] }
  const includeMcp = options.mcp !== false

  if (includeMcp) {
    const known = discoverInheritedNames(tools)
    if (known.size > 0) {
      const desired = new Set([...base, ...MCP_RESOURCE_TOOLS])
      const deny = [...known].filter((name) =>
        name !== 'run_code' && !desired.has(name) && !name.startsWith('mcp__'))
      if (deny.length === 0) return { applied: true, mode: 'deny', allow: [...desired], deny: [] }
      try {
        tools.restrict({ deny })
        return { applied: true, mode: 'deny', allow: [...desired], deny }
      } catch (error) {
        ctx?.logger?.warn?.(`whalechan: 工具白名单应用失败（不影响会话）：${String(error?.message ?? error)}`)
        return { applied: false, mode: 'deny', allow: [], deny: [] }
      }
    }
    return applyWithAllowlist(tools, ctx, [...base, ...MCP_RESOURCE_TOOLS])
  }

  return applyWithAllowlist(tools, ctx, base)
}

/**
 * Install the preset-scoped surface guard.
 * @param {any} ctx preset plugin context
 * @param {{ compactSurface?: boolean, allowedTools?: string[], mcp?: boolean }} [config]
 */
export function applySurfaceGuard(ctx, config = {}) {
  if (config.compactSurface === false) return
  if (typeof ctx?.on !== 'function') return

  const requested = Array.isArray(config.allowedTools) && config.allowedTools.length > 0
    ? config.allowedTools
    : DEFAULT_ALLOWED_TOOLS
  const includeMcp = config.mcp !== false
  const keptSections = new Set(KEPT_SECTIONS)
  const keepSection = (name) => keptSections.has(name) || (includeMcp && isMcpSectionName(name))

  // An agent can be created before the whalechan preset is selected (for
  // example a blank session starts under standard and the user switches just
  // before the first message). In that path `agent/created` was not delivered
  // to this preset scope, so also apply the allowlist once at pre-step.
  const guardedAgents = new WeakSet()
  const ensureAllowlist = (agent) => {
    if (!agent || typeof agent !== 'object' || guardedAgents.has(agent)) return
    try {
      const result = applyToolAllowlist(agent, ctx, requested, { mcp: includeMcp })
      if (result?.applied) guardedAgents.add(agent)
    } catch (error) {
      ctx.logger?.warn?.(`whalechan: 工具白名单应用失败：${String(error?.message ?? error)}`)
    }
  }

  ctx.on('agent/created', (payload) => {
    ensureAllowlist(payload?.agent)
  })

  // 空白会话先按 standard 创建、再切到鲸鱼娘时不会重发 agent/created；在 Agent 进入
  // running 时立刻补齐，早于本轮 ToolStep.capture / 首次组装（否则第一轮请求仍是全量工具）。
  ctx.on('agent/status', (payload) => {
    if (payload?.status === 'running') ensureAllowlist(payload.agent)
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    ensureAllowlist(payload?.agent)
    return next()
  })

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    try {
      if (!result || !Array.isArray(result.sections)) return result
      return { ...result, sections: filterSections(result.sections, keepSection) }
    } catch {
      return result
    }
  })
}
