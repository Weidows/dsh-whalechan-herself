/**
 * 验收提醒（verify gate）测试：改过文件没跑校验就收尾 → steer 回来提醒一次；
 * 改完跑过校验（成功命令）不打扰；失败的写入/命令不算数；同一轮不二连提醒。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { VERIFY_GATE_KIND, registerVerifyGate, verifyGateReminderText } from '../lib/verify-gate.js'

const OK = { isError: false }

function setup(config) {
  const handlers = new Map()
  const warnings = []
  const ctx = {
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
    },
    logger: { warn: (message) => warnings.push(String(message)) },
  }
  registerVerifyGate(ctx, config)
  return {
    handlers,
    warnings,
    async preStep(agent, step, turn = 1, { reject = false, aborted = false } = {}) {
      let decision
      for (const handler of handlers.get('agent/pre-step') ?? []) {
        const next = async () => decision ?? { kind: 'enter', messages: [] }
        decision = await handler({ agent, step, turn, signal: { aborted } }, next)
      }
      return decision
    },
    tool(agent, name, args = {}, result = OK) {
      for (const handler of handlers.get('tools/result') ?? []) handler({ agent, name, arguments: args }, result)
    },
    stopping(agent, { aborted = false } = {}) {
      for (const handler of handlers.get('agent/turn-stopping') ?? []) handler({ agent, turn: 1, signal: { aborted } })
    },
  }
}

function makeAgent(id) {
  const agent = {
    id,
    session: { id },
    steered: [],
    steer(message) {
      agent.steered.push(message)
    },
  }
  return agent
}

test('改过文件没跑校验就收尾：steer 提醒一次，文案带文件名；同轮不重复打扰', async () => {
  const h = setup()
  const agent = makeAgent('gate-1')
  await h.preStep(agent, 1, 7)
  h.tool(agent, 'write', { file_path: 'C:\\repo\\src\\app.js' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].source.kind, VERIFY_GATE_KIND)
  assert.match(agent.steered[0].content[0].text, /app\.js/)
  assert.match(agent.steered[0].content[0].text, /验收提醒/)

  // 同轮再次收尾：已经提醒过，不再打扰
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
  // 提醒之后才去跑校验：不重复提醒
  h.tool(agent, 'pwsh', { command: 'npm test' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
})

test('改完跑过校验不提醒；校验命令失败不算；只读工具 / 失败的写入不算改过', async () => {
  const h = setup();

  // 改完 → 校验命令失败 → 仍提醒
  const failedCheck = makeAgent('gate-2')
  await h.preStep(failedCheck, 1)
  h.tool(failedCheck, 'edit', { file_path: 'a.py' })
  h.tool(failedCheck, 'pwsh', { command: 'pytest' }, { isError: true })
  h.stopping(failedCheck)
  assert.equal(failedCheck.steered.length, 1)

  // 改完 → 校验命令成功 → 不提醒
  const checked = makeAgent('gate-3')
  await h.preStep(checked, 1)
  h.tool(checked, 'edit', { file_path: 'a.py' })
  h.tool(checked, 'pwsh', { command: 'pytest' })
  h.stopping(checked)
  assert.equal(checked.steered.length, 0)

  // 只读工具、失败的写入：都不算改过
  const readOnly = makeAgent('gate-4')
  await h.preStep(readOnly, 1)
  h.tool(readOnly, 'read', { file_path: 'a.py' })
  h.tool(readOnly, 'write', { file_path: 'a.py' }, { isError: true })
  h.stopping(readOnly)
  assert.equal(readOnly.steered.length, 0)
})

test('校验之后再改一次：校验作废，收尾仍会提醒（每轮一次）', async () => {
  const h = setup()
  const agent = makeAgent('gate-5')
  await h.preStep(agent, 1)
  h.tool(agent, 'write', { file_path: 'a.txt' })
  h.tool(agent, 'pwsh', { command: 'echo ok' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 0)

  h.tool(agent, 'apply_patch', { path: 'a.txt' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
  // 本轮已提醒过，即便再改也不再提醒
  h.tool(agent, 'write', { file_path: 'b.txt' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
})

test('新回合重新计：上一轮提醒过，下一轮再犯再提醒一次', async () => {
  const h = setup()
  const agent = makeAgent('gate-6')
  await h.preStep(agent, 1, 1)
  h.tool(agent, 'write', { file_path: 'a.txt' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)

  await h.preStep(agent, 1, 2)
  h.tool(agent, 'write', { file_path: 'b.txt' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 2)
})

test('pre-step 被拒绝或已中止不重置；同轮 step>1 不重置；无 steer 的 agent 不抛错', async () => {
  const h = setup()
  const agent = makeAgent('gate-7')
  await h.preStep(agent, 1, 1)
  h.tool(agent, 'write', { file_path: 'a.txt' })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)

  // 被拒绝的步不重置「已提醒」
  await h.preStep(agent, 1, 2, { reject: true })
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)
  // 同轮 step 2 不重置
  await h.preStep(agent, 2, 2)
  h.stopping(agent)
  assert.equal(agent.steered.length, 1)

  // 没有 steer 方法的 agent：安全跳过并记一条警告
  const dumb = { id: 'gate-8', session: { id: 'gate-8' } }
  await h.preStep(dumb, 1, 9)
  h.tool(dumb, 'write', { file_path: 'x.txt' })
  h.stopping(dumb)
  assert.equal(h.warnings.length, 1)

  // 已中止的收尾不提醒
  const aborted = makeAgent('gate-9')
  await h.preStep(aborted, 1, 10)
  h.tool(aborted, 'write', { file_path: 'y.txt' })
  h.stopping(aborted, { aborted: true })
  assert.equal(aborted.steered.length, 0)
})

test('verifyGate:false 时不挂任何监听', () => {
  const h = setup({ verifyGate: false })
  assert.equal(h.handlers.size, 0)
})

test('提醒文案：列出改动文件名（最多 3 个），空列表也有兜底', () => {
  const text = verifyGateReminderText(['a.js', 'b.js', 'c.js', 'd.js'])
  assert.match(text, /a\.js、b\.js、c\.js/)
  assert.ok(!text.includes('d.js'))
  assert.match(verifyGateReminderText([]), /用文件工具改过东西/)
})
