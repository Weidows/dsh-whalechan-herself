/**
 * skill 自进化测试：Hermes 式触发（按模型请求步数计数、回合结束后台 fork 审查）、
 * 使用账本、curator 流转（seed/stale/archive/恢复）。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  SKILL_REVIEW_ALLOWED_TOOLS,
  applyTransitions,
  archiveSkillDir,
  isPathInside,
  listSkills,
  loadLedger,
  parseSkillFrontmatter,
  readSkillDetail,
  recordSkillUse,
  registerSkillHooks,
  restoreArchivedSkill,
  reviewLogPathOf,
  runCuratorIfDue,
  scanLiveSkills,
  skillReviewPrompt,
  skillsDir,
} from '../lib/skill.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, tries = 100) {
  for (let i = 0; i < tries; i += 1) {
    const value = await check()
    if (value) return value
    await sleep(10)
  }
  throw new Error('waitFor timeout')
}

async function withHome(run) {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-skill-'))
  const previous = process.env.WHALECHAN_MEM_HOME
  process.env.WHALECHAN_MEM_HOME = memHome
  try {
    await run(memHome)
  } finally {
    if (previous === undefined) delete process.env.WHALECHAN_MEM_HOME
    else process.env.WHALECHAN_MEM_HOME = previous
    await rm(memHome, { recursive: true, force: true })
  }
}

async function writeSkill(memHome, dir, { name = dir, description = 'Does a thing.' } = {}) {
  const folder = join(skillsDir(memHome), dir)
  await mkdir(folder, { recursive: true })
  await writeFile(
    join(folder, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody.\n`,
    'utf8',
  )
  return folder
}

function makeAgent(id, memHome, { subagent = false, parentSession } = {}) {
  const restrictions = []
  const session = {
    id,
    header: {
      cwd: memHome,
      ...(subagent ? { origin: 'subagent', delegationDepth: 1, parentSession } : {}),
    },
  }
  const agent = {
    id,
    session,
    restrictions,
    ctx: {
      tools: {
        restrict(rule) {
          restrictions.push(rule)
        },
      },
    },
  }
  return agent
}

/** 捕获插件注册的事件处理函数，并给一个可替换的 subagents 服务。 */
function makeHarness({ resolveActivation } = {}) {
  const handlers = new Map()
  const cleanups = []
  const specs = []
  const warnings = []
  const services = { subagents: null, agents: null }
  const ctx = {
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    get(name) {
      return services[name]
    },
    logger: { warn: (message) => warnings.push(String(message)) },
  }
  const h = {
    ctx,
    services,
    specs,
    warnings,
    cleanup() {
      for (const cleanup of cleanups.reverse()) cleanup()
    },
    emit(name, ...args) {
      for (const handler of handlers.get(name) ?? []) handler(...args)
    },
    async preStep(agent, step, decision = { kind: 'enter', messages: [{ id: 'u', role: 'user' }] }) {
      const handler = (handlers.get('agent/pre-step') ?? [])[0]
      return handler({ agent, step, signal: { aborted: false } }, async () => decision)
    },
  }
  services.subagents = {
    startActivation(spec) {
      specs.push(spec)
      return resolveActivation
        ? resolveActivation(spec)
        : new Promise(() => {})
    },
  }
  return h
}

function completedTurn(agent) {
  return { type: 'turn/end', data: { reason: { kind: 'completed' } } }
}

test('frontmatter 解析：取 name/description，去引号', () => {
  const fm = parseSkillFrontmatter('---\nname: my-skill\ndescription: "Does x."\n---\nbody')
  assert.equal(fm.name, 'my-skill')
  assert.equal(fm.description, 'Does x.')
  assert.equal(parseSkillFrontmatter('no frontmatter'), null)
})

test('后台审查提示词包含技能落点与 Hermes 的判定规则', async () => {
  await withHome(async (memHome) => {
    const root = skillsDir(memHome)
    const text = skillReviewPrompt(root)
    assert.match(text, /技能沉淀审查/)
    assert.ok(text.includes(root.replaceAll('\\', '/')))
    assert.match(text, /≤60 字符/)
    assert.match(text, /Read-before-write/)
    assert.match(text, /Nothing to save/)
    assert.match(text, /不要删任何 skill/)
    assert.match(text, /类级/)
  })
})

test('isPathInside：技能目录内算、兄弟目录不算', () => {
  const root = join(tmpdir(), 'abc', 'skills')
  assert.equal(isPathInside(root, join(root, 'foo', 'SKILL.md')), true)
  assert.equal(isPathInside(root, join(tmpdir(), 'abc', 'skills-other', 'SKILL.md')), false)
  assert.equal(isPathInside(root, join(tmpdir(), 'abc', 'other', 'x.md')), false)
})

test('按模型请求步数计数：单回合多步就能触发，turn/end 后才起后台 fork 审查，且不往对话插消息', async () => {
  await withHome(async (memHome) => {
    let disposeCalls = 0
    let activationSpec
    const h = makeHarness({
      resolveActivation: (spec) => {
        activationSpec = spec
        return Promise.resolve({
          childId: 'review-child',
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'Added skill foo.' }] }),
          dispose: async () => {
            disposeCalls += 1
          },
        })
      },
    })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 3, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-1', memHome)
      h.emit('agent/created', { agent: main })

      const decision = await h.preStep(main, 1)
      assert.deepEqual(decision.messages, [{ id: 'u', role: 'user' }], '不再往主对话注入提醒')
      await h.preStep(main, 2)
      await h.preStep(main, 3)
      assert.equal(h.specs.length, 0, '回合还没结束，不该起审查')
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)
      assert.equal(activationSpec.provider, 'fork')
      assert.equal(activationSpec.delivery, 'caller')
      assert.equal(activationSpec.parent, main)
      assert.equal(activationSpec.label, 'skill-review')
      assert.match(activationSpec.prompt[0].text, /技能沉淀审查/)

      await waitFor(() => disposeCalls === 1)
      const log = await readFile(reviewLogPathOf(memHome), 'utf8')
      assert.match(log, /Added skill foo/)
      assert.equal(disposeCalls, 1, '审查结束释放 activation')

      // 计数已清零：没有新步数时，再来一个 completed turn/end 不重复触发。
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)
    } finally {
      h.cleanup()
    }
  })
})

test('只有 completed 的回合结束才触发；aborted 不触发；被拒绝的 pre-step 不计数', async () => {
  await withHome(async (memHome) => {
    const h = makeHarness({ resolveActivation: () => new Promise(() => {}) })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-2', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2, { kind: 'reject' })
      assert.equal(h.specs.length, 0)
      h.emit('session/event', main.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
      assert.equal(h.specs.length, 0, 'aborted 回合不触发')
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)
    } finally {
      h.cleanup()
    }
  })
})

test('审查子代理：自动限制工具，且它自己的步数和回合结束不会递归触发新审查', async () => {
  await withHome(async (memHome) => {
    let resolveStart
    const h = makeHarness({
      resolveActivation: () => new Promise((resolve) => (resolveStart = resolve)),
    })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-3', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)

      const child = makeAgent('review-child', memHome, { subagent: true, parentSession: main.id })
      h.emit('agent/created', { agent: child })
      assert.deepEqual(child.restrictions[0], { allow: [...SKILL_REVIEW_ALLOWED_TOOLS] })

      // 子代理自己的步数/回合结束不触发
      await h.preStep(child, 1)
      await h.preStep(child, 2)
      h.emit('session/event', child.session, completedTurn(child))
      assert.equal(h.specs.length, 1, '子代理回合结束不触发')

      resolveStart({
        childId: child.id,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'updated.' }] }),
        dispose: async () => {},
      })
      await waitFor(async () => {
        try {
          const log = await readFile(reviewLogPathOf(memHome), 'utf8')
          return log.includes('updated.')
        } catch {
          return false
        }
      })
    } finally {
      h.cleanup()
    }
  })
})

test('用户下一回合开始时，尚未跑完的后台审查立即被取消（主任务优先）', async () => {
  await withHome(async (memHome) => {
    let resolveStart
    const h = makeHarness({
      resolveActivation: () => new Promise((resolve) => (resolveStart = resolve)),
    })
    let disposeCalls = 0
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-4', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)
      const spec = h.specs[0]
      assert.equal(spec.signal.aborted, false)

      // 新回合第一步来了：取消旧审查。
      await h.preStep(main, 1)
      assert.equal(spec.signal.aborted, true)
      resolveStart({ childId: 'c', result: Promise.resolve({ stopReason: 'aborted', output: [] }), dispose: async () => { disposeCalls += 1 } })
      await waitFor(() => disposeCalls === 1)
      assert.equal(h.specs.length, 1, '取消后不会重新起审查')
      assert.equal(disposeCalls, 1)
    } finally {
      h.cleanup()
    }
  })
})

test('主代理自己 write/edit 技能目录会清零计数；写目录外的不清零', async () => {
  await withHome(async (memHome) => {
    const h = makeHarness({ resolveActivation: () => new Promise(() => {}) })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 3, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-5', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      // 写技能库外：不清零
      h.emit('tools/result', { agent: main, name: 'write', arguments: { file_path: join(memHome, 'elsewhere.txt') } })
      await h.preStep(main, 3)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1)

      // 新计数：写技能库内触发清零，再走两步也不到 3。
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('tools/result', {
        agent: main,
        name: 'edit',
        arguments: { file_path: join(skillsDir(memHome), 'demo', 'SKILL.md') },
      })
      await h.preStep(main, 3)
      await h.preStep(main, 4)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 1, '清零后只累计了 2 步')
      await h.preStep(main, 5)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 2)
    } finally {
      h.cleanup()
    }
  })
})

test('tools/result 里 skill 工具的使用仍会记到账本', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'foo')
    const h = makeHarness()
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 5, skillReviewTimeoutMs: 0 })
      const main = makeAgent('sess-6', memHome)
      h.emit('agent/created', { agent: main })
      h.emit('tools/result', { agent: main, name: 'skill', arguments: { name: 'foo' } })
      const ledger = await waitFor(async () => {
        const current = await loadLedger(memHome)
        return current.foo?.use_count === 1 ? current : null
      })
      assert.equal(ledger.foo.use_count, 1)
    } finally {
      h.cleanup()
    }
  })
})

test('使用账本：use_count 累加、stale 会被复活', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'foo')
    await applyTransitions(memHome, new Date('2026-01-01T00:00:00Z')) // seed
    const ledger = await loadLedger(memHome)
    ledger.foo.state = 'stale'
    await writeFile(join(skillsDir(memHome), '.ledger.json'), JSON.stringify(ledger), 'utf8')
    const rec = await recordSkillUse(memHome, 'foo', new Date('2026-02-01T00:00:00Z'))
    assert.equal(rec.use_count, 1)
    assert.equal(rec.state, 'active')
    assert.equal(rec.last_activity_at, '2026-02-01T00:00:00.000Z')
  })
})

test('curator：首次见到只 seed 不流转；14 天 stale；30 天归档进 .archive 可恢复', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'foo')
    const t0 = new Date('2026-01-01T00:00:00Z')
    const seed = await applyTransitions(memHome, t0)
    assert.equal(seed.seeded, 1)
    assert.equal(seed.marked_stale, 0)

    // 15 天后：过 stale 门槛但还没到归档门槛
    const tStale = new Date(t0.getTime() + 15 * 86400000)
    const stale = await applyTransitions(memHome, tStale)
    assert.equal(stale.marked_stale, 1)
    assert.equal((await loadLedger(memHome)).foo.state, 'stale')

    // 30 天后归档：目录不在 live，出现在 .archive
    const tArchive = new Date(t0.getTime() + 31 * 86400000)
    const archived = await applyTransitions(memHome, tArchive)
    assert.equal(archived.archived, 1)
    assert.equal((await scanLiveSkills(memHome)).length, 0)
    const listed = await listSkills(memHome)
    assert.equal(listed.archived.length, 1)

    // 恢复
    const restored = await restoreArchivedSkill(memHome, listed.archived[0].dir, tArchive)
    assert.equal(restored.name, 'foo')
    assert.equal((await scanLiveSkills(memHome)).length, 1)
    assert.equal((await loadLedger(memHome)).foo.state, 'active')
  })
})

test('pinned 的 skill 不流转', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'pin')
    await applyTransitions(memHome, new Date('2026-01-01T00:00:00Z'))
    const ledger = await loadLedger(memHome)
    ledger.pin.pinned = true
    await writeFile(join(skillsDir(memHome), '.ledger.json'), JSON.stringify(ledger), 'utf8')
    const counts = await applyTransitions(memHome, new Date('2026-06-01T00:00:00Z'))
    assert.equal(counts.archived, 0)
    assert.equal((await scanLiveSkills(memHome)).length, 1)
  })
})

test('runCuratorIfDue：不够闲置不跑，跑过后 7 天内不再跑', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'foo')
    const now = new Date()
    assert.equal(await runCuratorIfDue(memHome, now), null) // 没有任何活动文件
    await mkdir(skillsDir(memHome), { recursive: true })
    const old = new Date(now.getTime() - 3 * 3600 * 1000)
    const ledgerFile = join(skillsDir(memHome), '.ledger.json')
    await writeFile(ledgerFile, '{}\n', 'utf8')
    await utimes(ledgerFile, old, old)
    const first = await runCuratorIfDue(memHome, now)
    assert.ok(first && first.seeded === 1)
    assert.equal(await runCuratorIfDue(memHome, new Date(now.getTime() + 86400000)), null)
  })
})

test('archiveSkillDir 重名不会覆盖', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'foo')
    const t = new Date('2026-01-01T00:00:00Z')
    const first = await archiveSkillDir(memHome, 'foo', t)
    await writeSkill(memHome, 'foo')
    const second = await archiveSkillDir(memHome, 'foo', t)
    assert.notEqual(first, second)
    assert.ok(second.endsWith('-1'))
  })
})

test('readSkillDetail：返回 SKILL.md 原文与附属文件，非法目录名拒绝', async () => {
  await withHome(async (memHome) => {
    await writeSkill(memHome, 'demo', { name: 'demo', description: 'Demo skill.' })
    const folder = join(skillsDir(memHome), 'demo')
    await mkdir(join(folder, 'references'), { recursive: true })
    await writeFile(join(folder, 'references', 'topic.md'), 'notes\n', 'utf8')

    const detail = await readSkillDetail(memHome, 'demo')
    assert.equal(detail.name, 'demo')
    assert.equal(detail.description, 'Demo skill.')
    assert.equal(detail.path, join(folder, 'SKILL.md'))
    assert.match(detail.content, /^---\nname: demo/)
    // 附属文件按相对路径列出，且不含 SKILL.md 自己
    assert.deepEqual(detail.files, ['references/topic.md'])

    // 只有单段目录名合法：父目录、内部目录、斜杠都不许
    for (const bad of ['../etc', '.archive', 'a/b', 'a\\b', '']) {
      await assert.rejects(() => readSkillDetail(memHome, bad), /无效的 skill 目录名/)
    }
    // 不存在的 skill 报不存在
    await assert.rejects(() => readSkillDetail(memHome, 'nope'), /skill 不存在：nope/)
  })
})
