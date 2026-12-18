import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_ALLOWED_TOOLS,
  KEPT_SECTIONS,
  applySurfaceGuard,
  applyToolAllowlist,
  discoverInheritedNames,
  filterSections,
  isMcpSectionName,
  parseKnownInheritedNames,
  unknownAllowedNames,
} from '../lib/surface.js'

function fakeTools(names) {
  const known = new Set(names)
  const calls = []
  return {
    calls,
    getAll: () => [...known].map((name) => ({ name })),
    restrict(filter) {
      calls.push(filter)
      if (filter.allow) {
        const unknown = filter.allow.filter((name) => !known.has(name))
        if (unknown.length > 0) {
          const label = unknown.length > 1 ? 'tools' : 'tool'
          throw new Error(
            `tools.restrict() names unknown inherited ${label} ${unknown.map((name) => `"${name}"`).join(', ')}; known inherited tools: ${[...known].sort().join(', ')}`,
          )
        }
      }
      return () => {}
    },
  }
}

function agentWith(tools) {
  return { ctx: { tools } }
}

function guardContext() {
  const listeners = new Map()
  return {
    listeners,
    ctx: {
      on(event, listener) {
        listeners.set(event, listener)
      },
      logger: { warn() {} },
    },
  }
}

test('默认白名单在 20 个左右且包含鲸鱼娘自身工具', () => {
  assert.ok(DEFAULT_ALLOWED_TOOLS.length >= 18 && DEFAULT_ALLOWED_TOOLS.length <= 22)
  assert.ok(DEFAULT_ALLOWED_TOOLS.includes('sticker'))
  assert.ok(DEFAULT_ALLOWED_TOOLS.includes('diary'))
  assert.ok(DEFAULT_ALLOWED_TOOLS.includes('pwsh'))
  assert.ok(!DEFAULT_ALLOWED_TOOLS.includes('workflow'))
  assert.ok(!DEFAULT_ALLOWED_TOOLS.includes('mcp__magpie-browser__browser'))
})

test('filterSections 只保留身份/人设/日记等必要系统段，其余置空撤回', () => {
  const sections = [
    { name: 'harness:identity', text: 'identity', order: -1000 },
    { name: 'deployment:persona-prefix', text: 'persona', order: 0 },
    { name: 'tool:pwsh', text: 'duplicate guidance', order: 1010, replacement: 'old notice' },
    { name: 'mcp:magpie-browser', text: 'server instructions', order: 3100 },
    { name: 'computer-use:dsh-cua', text: 'cua', order: 3000 },
    { name: 'whalechan:diary', text: 'diary', order: 10198 },
    { name: 'genui:fence', text: 'ui', order: 9900 },
  ]
  const kept = filterSections(sections)
  assert.equal(kept[0].text, 'identity')
  assert.equal(kept[1].text, 'persona')
  assert.equal(kept[5].text, 'diary')
  assert.equal(kept[3].text, '')
  for (const index of [2, 3, 4, 6]) {
    assert.equal(kept[index].name, sections[index].name)
    assert.equal(kept[index].order, sections[index].order)
    assert.equal(kept[index].text, '')
    assert.equal(kept[index].replacement, '')
    assert.equal(kept[index].interpolate, false)
    assert.equal(kept[index].complete, undefined)
  }
  assert.ok(KEPT_SECTIONS.includes('deployment:persona-suffix'))
})

test('MCP section 判定与 predicate 过滤', () => {
  assert.equal(isMcpSectionName('mcp:magpie'), true)
  assert.equal(isMcpSectionName('mcp-resource-servers'), true)
  assert.equal(isMcpSectionName('mcp__magpie__find_tools'), false)
  assert.equal(isMcpSectionName('tool:pwsh'), false)
  const sections = [
    { name: 'harness:identity', text: 'id', order: 0 },
    { name: 'mcp:magpie', text: 'instructions', order: 3100 },
    { name: 'computer-use:dsh-cua', text: 'cua', order: 3000 },
  ]
  const kept = filterSections(sections, (name) => KEPT_SECTIONS.includes(name) || isMcpSectionName(name))
  assert.equal(kept[1].text, 'instructions')
  assert.equal(kept[2].text, '')
})

test('unknownAllowedNames 解析单个/多个未知工具的 restrict 报错', () => {
  assert.deepEqual(
    unknownAllowedNames(new Error('tools.restrict() names unknown inherited tool "session_search"; known inherited tools: pwsh, read')),
    ['session_search'],
  )
  assert.deepEqual(
    unknownAllowedNames(new Error('tools.restrict() names unknown inherited tools "a", "b"; known inherited tools: pwsh')),
    ['a', 'b'],
  )
  assert.deepEqual(unknownAllowedNames(new Error('some other error')), [])
})

test('parseKnownInheritedNames / discoverInheritedNames 取到继承工具名', () => {
  assert.deepEqual(
    [...parseKnownInheritedNames(new Error('x; known inherited tools: pwsh, mcp__magpie__find_tools, read'))].sort(),
    ['mcp__magpie__find_tools', 'pwsh', 'read'],
  )
  assert.equal(parseKnownInheritedNames(new Error('x; known inherited tools: (none)')).size, 0)
  const fromProbe = discoverInheritedNames(fakeTools(['pwsh', 'mcp__a__b']))
  assert.deepEqual([...fromProbe].sort(), ['mcp__a__b', 'pwsh'])
  const fromListing = discoverInheritedNames({
    restrict() { throw new Error('unexpected format') },
    getAll: () => [{ name: 'pwsh' }, { name: 'sticker' }],
  })
  assert.deepEqual([...fromListing].sort(), ['pwsh', 'sticker'])
})

test('mcp 关闭时按 allow 白名单自动剔除未知工具并重试', () => {
  const tools = fakeTools(['pwsh', 'sticker'])
  const result = applyToolAllowlist(agentWith(tools), { logger: { warn() {} } }, ['pwsh', 'session_search', 'sticker'], { mcp: false })
  assert.equal(result.applied, true)
  assert.equal(result.mode, 'allow')
  assert.deepEqual(result.allow, ['pwsh', 'sticker'])
  const allowCalls = tools.calls.filter((call) => call.allow).map((call) => call.allow)
  assert.equal(allowCalls.length, 2)
  assert.deepEqual(allowCalls[1], ['pwsh', 'sticker'])
})

test('默认打开 MCP：用 deny 隐藏无关工具并保留 mcp__* 与 MCP resource 工具', () => {
  const tools = fakeTools([
    'pwsh',
    'read',
    'sticker',
    'diary',
    'schedule_create',
    'workflow',
    'mcp__magpie__find_tools',
    'mcp__magpie__run_code',
    'list_mcp_resources',
    'read_mcp_resource',
  ])
  const result = applyToolAllowlist(agentWith(tools), { logger: { warn() {} } })
  assert.equal(result.applied, true)
  assert.equal(result.mode, 'deny')
  const denyCall = tools.calls.find((call) => Array.isArray(call.deny))
  assert.ok(denyCall, '必须调用带 deny 的 restrict')
  assert.deepEqual(denyCall.deny.sort(), ['schedule_create', 'workflow'])
  assert.ok(!denyCall.deny.includes('mcp__magpie__find_tools'))
  assert.ok(!denyCall.deny.includes('mcp__magpie__run_code'))
  assert.ok(!denyCall.deny.includes('list_mcp_resources'))
  assert.ok(!denyCall.deny.includes('pwsh'))
})

test('MCP 默认开启时保留 mcp:* 系统段，mcp:false 时置空', async () => {
  const { listeners, ctx } = guardContext()
  const tools = fakeTools(['pwsh', 'sticker', 'schedule_create', 'mcp__magpie__find_tools'])
  applySurfaceGuard(ctx)
  assert.equal(listeners.has('agent/created'), true)
  assert.equal(listeners.has('agent/status'), true)
  assert.equal(listeners.has('agent/pre-step'), true)
  assert.equal(listeners.has('system-prompt/assemble'), true)

  const agent = agentWith(tools)
  listeners.get('agent/created')({ agent })
  const denyCalls = tools.calls.filter((call) => call.deny)
  assert.equal(denyCalls.length, 1)
  assert.deepEqual(denyCalls[0].deny, ['schedule_create'])

  // 已守卫的 Agent 不再重复叠加 restrict；预设切换后才拿到本插件的 Agent 由 pre-step 补齐。
  await listeners.get('agent/pre-step')({ agent }, async () => ({ kind: 'continue' }))
  assert.equal(tools.calls.filter((call) => call.deny).length, 1)
  const lateTools = fakeTools(['pwsh', 'schedule_create'])
  await listeners.get('agent/pre-step')({ agent: agentWith(lateTools) }, async () => ({ kind: 'continue' }))
  assert.equal(lateTools.calls.filter((call) => call.deny).length, 1)

  const result = await listeners.get('system-prompt/assemble')(
    {},
    {},
    async () => ({
      sections: [
        { name: 'harness:identity', text: 'id' },
        { name: 'tool:pwsh', text: 'guidance' },
        { name: 'mcp:magpie', text: 'mcp instructions' },
        { name: 'mcp-resource-servers', text: 'resource servers' },
      ],
      contexts: [{ name: 'time', text: 'now' }],
      variables: { a: 'b' },
    }),
  )
  assert.equal(result.sections[0].name, 'harness:identity')
  assert.equal(result.sections[0].text, 'id')
  assert.equal(result.sections[1].text, '')
  assert.equal(result.sections[2].text, 'mcp instructions')
  assert.equal(result.sections[3].text, 'resource servers')
  assert.deepEqual(result.contexts, [{ name: 'time', text: 'now' }])
  assert.deepEqual(result.variables, { a: 'b' })

  const closed = guardContext()
  applySurfaceGuard(closed.ctx, { mcp: false })
  const closedRun = await closed.listeners.get('system-prompt/assemble')(
    {},
    {},
    async () => ({ sections: [{ name: 'mcp:magpie', text: 'mcp instructions' }] }),
  )
  assert.equal(closedRun.sections[0].text, '')

  const off = []
  applySurfaceGuard({ on: (...args) => off.push(args), logger: { warn() {} } }, { compactSurface: false })
  assert.equal(off.length, 0)
})
