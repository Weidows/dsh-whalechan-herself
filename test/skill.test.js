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
  noteSkillFileRead,
  normalizeSkillDirName,
  normalizeSkillRelativePath,
  SKILL_REVIEW_ALLOWED_TOOLS,
  SKILL_VERIFY_ALLOWED_TOOLS,
  SKILL_VERIFY_LABEL,
  applySkillVerifyVerdict,
  applyTransitions,
  archiveSkillDir,
  isPathInside,
  listSkills,
  loadLedger,
  parseSkillFrontmatter,
  parseSkillVerifyVerdict,
  readSkillDetail,
  readWriteLedger,
  recordSkillUse,
  registerSkillHooks,
  restoreArchivedSkill,
  reviewLogPathOf,
  runCuratorIfDue,
  runSkillManage,
  scanLiveSkills,
  skillReviewPrompt,
  skillVerifyPrompt,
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 3, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 3, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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
      registerSkillHooks(h.ctx, { skillReviewInterval: 5, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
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

test('空闲队列：回合结束后先静默一会儿再 fork，不立刻抢资源', async () => {
  await withHome(async (memHome) => {
    const h = makeHarness({
      resolveActivation: () =>
        Promise.resolve({ childId: 'c', result: new Promise(() => {}), dispose: async () => {} }),
    })
    try {
      registerSkillHooks(h.ctx, {
        skillReviewInterval: 2,
        skillReviewTimeoutMs: 0,
        skillReviewSettleMs: 60,
        skillReviewIdlePollMs: 10,
      })
      const main = makeAgent('sess-idle', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 0, '刚结束时还在静默窗口里，不 fork')
      await waitFor(() => h.specs.length === 1)
    } finally {
      h.cleanup()
    }
  })
})

test('空闲队列：用户中途回来会重新计时', async () => {
  await withHome(async (memHome) => {
    const h = makeHarness({
      resolveActivation: () =>
        Promise.resolve({ childId: 'c', result: new Promise(() => {}), dispose: async () => {} }),
    })
    try {
      registerSkillHooks(h.ctx, {
        skillReviewInterval: 2,
        skillReviewTimeoutMs: 0,
        skillReviewSettleMs: 200,
        skillReviewIdlePollMs: 10,
      })
      const main = makeAgent('sess-idle-2', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      await sleep(150)
      assert.equal(h.specs.length, 0)
      // 用户又发了一轮：静默窗口从这一刻重新计
      await h.preStep(main, 1)
      await sleep(100)
      assert.equal(h.specs.length, 0, '重新计时后 200ms 还没到')
      await waitFor(() => h.specs.length === 1)
    } finally {
      h.cleanup()
    }
  })
})

test('空闲队列：静默窗口再长，超过 maxAge 也强制起审查', async () => {
  await withHome(async (memHome) => {
    const h = makeHarness({
      resolveActivation: () =>
        Promise.resolve({ childId: 'c', result: new Promise(() => {}), dispose: async () => {} }),
    })
    try {
      registerSkillHooks(h.ctx, {
        skillReviewInterval: 2,
        skillReviewTimeoutMs: 0,
        skillReviewSettleMs: 600000,
        skillReviewMaxAgeMs: 30,
        skillReviewIdlePollMs: 10,
      })
      const main = makeAgent('sess-idle-3', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      assert.equal(h.specs.length, 0)
      await waitFor(() => h.specs.length === 1)
    } finally {
      h.cleanup()
    }
  })
})

test('skill_manage：新建不必先读，覆盖前必须读过，改完能回滚', async () => {
  await withHome(async (memHome) => {
    const created = await runSkillManage(memHome, {
      action: 'write',
      name: 'demo',
      content: '---\nname: demo\ndescription: Demo skill.\n---\n\n# demo\n\nv1\n',
    })
    assert.equal(created.ok, true)
    assert.equal(created.path, 'SKILL.md')

    // 别人直接改了盘上的文件，随后 patch 应被守卫挡回
    const target = join(skillsDir(memHome), 'demo', 'SKILL.md')
    await writeFile(target, '---\nname: demo\ndescription: Demo skill.\n---\n\n# demo\n\nv2\n', 'utf8')
    await assert.rejects(
      () => runSkillManage(memHome, { action: 'patch', name: 'demo', old_string: 'v2', new_string: 'v3' }),
      /read 一次再写/,
    )

    // read 一次之后 patch 通过
    const read = await runSkillManage(memHome, { action: 'read', name: 'demo' })
    assert.match(read.content, /v2/)
    const patched = await runSkillManage(memHome, { action: 'patch', name: 'demo', old_string: 'v2', new_string: 'v3' })
    assert.equal(patched.ok, true)
    assert.match(await readFile(target, 'utf8'), /v3/)

    // 账本记了两次改动，回滚回到上一次内容
    const ledger = await readWriteLedger(memHome, 0)
    assert.equal(ledger.length, 2)
    const rolled = await runSkillManage(memHome, { action: 'rollback', name: 'demo' })
    assert.equal(rolled.ok, true)
    assert.match(await readFile(target, 'utf8'), /v2/)
  })
})

test('skill_manage：frontmatter 不合规、删 SKILL.md、越界路径都被拒', async () => {
  await withHome(async (memHome) => {
    await assert.rejects(
      () => runSkillManage(memHome, { action: 'write', name: 'no-fm', content: 'no frontmatter\n' }),
      /frontmatter/,
    )
    await assert.rejects(
      () =>
        runSkillManage(memHome, {
          action: 'write',
          name: 'bad-name',
          content: '---\nname: other\ndescription: x\n---\n',
        }),
      /必须与目录名/,
    )
    await runSkillManage(memHome, {
      action: 'write',
      name: 'ok',
      content: '---\nname: ok\ndescription: y\n---\n\nbody\n',
    })
    await assert.rejects(() => runSkillManage(memHome, { action: 'remove', name: 'ok' }), /SKILL.md 不能删/)
    assert.equal(normalizeSkillRelativePath('../evil.md'), null)
    assert.equal(normalizeSkillRelativePath('docs/a.md'), null)
    assert.equal(normalizeSkillRelativePath('references/topic.md'), 'references/topic.md')
    assert.equal(normalizeSkillDirName('.archive'), null)
    assert.equal(normalizeSkillDirName('a/b'), null)
    assert.equal(normalizeSkillDirName('ok'), 'ok')
  })
})

test('read 工具看过技能库文件后，skill_manage 才允许覆盖它', async () => {
  await withHome(async (memHome) => {
    const folder = await writeSkill(memHome, 'demo')
    const content = '---\nname: demo\ndescription: Rewritten.\n---\n\nbody\n'
    // 没读过：拒绝
    await assert.rejects(() => runSkillManage(memHome, { action: 'write', name: 'demo', content }), /必须先 read/)
    // 读过（read 工具路径）：放行
    await noteSkillFileRead(memHome, join(folder, 'SKILL.md'))
    const written = await runSkillManage(memHome, { action: 'write', name: 'demo', content })
    assert.equal(written.ok, true)
    assert.match(await readFile(join(folder, 'SKILL.md'), 'utf8'), /Rewritten/)
  })
})

test('审查子代理工具限制：restrict 不认识 skill_manage 时剔掉它再重试', async () => {
  await withHome(async (memHome) => {
    let resolveStart
    const h = makeHarness({
      resolveActivation: () => new Promise((resolve) => (resolveStart = resolve)),
    })
    const attempts = []
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
      const main = makeAgent('sess-restrict', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))

      const child = makeAgent('review-child-2', memHome, { subagent: true, parentSession: main.id })
      child.ctx.tools.restrict = (rule) => {
        attempts.push(rule.allow)
        if (rule.allow.includes('skill_manage')) {
          throw new Error('unknown inherited tool "skill_manage"; known inherited tools: skill, read, grep, glob')
        }
      }
      h.emit('agent/created', { agent: child })
      assert.equal(attempts.length, 2, '第一次带着 skill_manage 失败，剔掉后重试')
      assert.ok(!attempts[1].includes('skill_manage'))
      assert.deepEqual(attempts[1], ['skill', 'read', 'grep', 'glob'])

      resolveStart({
        childId: child.id,
        result: Promise.resolve({ stopReason: 'completed', output: [] }),
        dispose: async () => {},
      })
    } finally {
      h.cleanup()
    }
  })
})

test('复验：提示词列出改动前后，结论解析只认 keep/reject JSON', () => {
  const prompt = skillVerifyPrompt(
    'C:/skills',
    [
      { id: 'e1', action: 'write', skill: 'demo', path: 'SKILL.md', before: null },
      { id: 'e2', action: 'patch', skill: 'demo', path: 'references/x.md', before: 'old text' },
    ],
    new Map([['demo/SKILL.md', 'new body'], ['demo/references/x.md', 'new ref']]),
  )
  assert.match(prompt, /id: e1 \| action: write \| file: demo\/SKILL\.md/)
  assert.match(prompt, /new body/)
  assert.match(prompt, /old text/)
  assert.match(prompt, /拿不准就 reject/)
  assert.deepEqual(parseSkillVerifyVerdict('{"keep":["e1"],"reject":["e2"]}'), { keep: ['e1'], reject: ['e2'] })
  assert.deepEqual(parseSkillVerifyVerdict('```json\n{"keep":[],"reject":["e1"]}\n```'), { keep: [], reject: ['e1'] })
  assert.equal(parseSkillVerifyVerdict('都还行'), null)
  assert.equal(parseSkillVerifyVerdict('{"keep":"e1"}'), null)
})

test('复验结论应用：keep 保留，reject 回到审查前，解析失败整批回滚', async () => {
  await withHome(async (memHome) => {
    const folder = await writeSkill(memHome, 'demo')
    const target = join(folder, 'SKILL.md')
    const v1 = await readFile(target, 'utf8')
    await noteSkillFileRead(memHome, target)
    await runSkillManage(
      memHome,
      { action: 'write', name: 'demo', content: '---\nname: demo\ndescription: v2\n---\n\nbody-v2\n' },
      { agentId: 'review-1' },
    )
    const e1 = (await readWriteLedger(memHome, 0)).at(-1)
    assert.ok(e1.id, '账本条目要带 id')
    assert.equal(e1.agent, 'review-1')

    const rejected = await applySkillVerifyVerdict(memHome, [e1], { keep: [], reject: [e1.id] })
    assert.equal(rejected.status, 'rejected')
    assert.equal(await readFile(target, 'utf8'), v1)

    await runSkillManage(
      memHome,
      { action: 'write', name: 'fresh', content: '---\nname: fresh\ndescription: x\n---\n\nnew\n' },
      { agentId: 'review-2' },
    )
    const e2 = (await readWriteLedger(memHome, 0)).at(-1)
    const approved = await applySkillVerifyVerdict(memHome, [e2], { keep: [e2.id], reject: [] })
    assert.equal(approved.status, 'approved')
    assert.match(await readFile(join(skillsDir(memHome), 'fresh', 'SKILL.md'), 'utf8'), /new/)

    // null（解析失败 / 取消 / 超时）→ 新建文件也被删掉
    const unparsed = await applySkillVerifyVerdict(memHome, [e2], null)
    assert.equal(unparsed.status, 'unparsed')
    await assert.rejects(() => readFile(join(skillsDir(memHome), 'fresh', 'SKILL.md'), 'utf8'))
  })
})

test('后台审查写入后独立复验：reject 回滚、复验子代理只读、日志记 verify', async () => {
  await withHome(async (memHome) => {
    const target = join(skillsDir(memHome), 'newskill', 'SKILL.md')
    let writtenId = ''
    let verifySpec
    let main
    const verifyChildRules = []
    const h = makeHarness({
      resolveActivation: (spec) => {
        if (spec.label === 'skill-review') {
          return (async () => {
            await runSkillManage(
              memHome,
              {
                action: 'write',
                name: 'newskill',
                content: '---\nname: newskill\ndescription: Unverified.\n---\n\nDo the thing.\n',
              },
              { agentId: 'review-child' },
            )
            writtenId = (await readWriteLedger(memHome, 0)).at(-1).id
            return {
              childId: 'review-child',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'saved newskill' }] }),
              dispose: async () => {},
            }
          })()
        }
        verifySpec = spec
        const vchild = makeAgent('verify-child', memHome, { subagent: true, parentSession: main.id })
        h.emit('agent/created', { agent: vchild })
        verifyChildRules.push(...vchild.restrictions)
        return Promise.resolve({
          childId: 'verify-child',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: JSON.stringify({ keep: [], reject: [writtenId] }) }],
          }),
          dispose: async () => {},
        })
      },
    })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
      main = makeAgent('sess-verify-1', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      await waitFor(async () => {
        try {
          return (await readFile(reviewLogPathOf(memHome), 'utf8')).includes('saved newskill')
        } catch {
          return false
        }
      })
      assert.ok(writtenId, '审查应先经账本写入 skill')
      assert.ok(verifySpec, '应起第二个复验子代理')
      assert.equal(verifySpec.label, SKILL_VERIFY_LABEL)
      assert.match(verifySpec.prompt[0].text, new RegExp(writtenId))
      assert.match(verifySpec.prompt[0].text, /Do the thing/)
      assert.deepEqual(verifyChildRules[0], { allow: [...SKILL_VERIFY_ALLOWED_TOOLS] })
      await assert.rejects(() => readFile(target, 'utf8'), 'reject 的新建 skill 应被回滚删除')
      const entry = JSON.parse((await readFile(reviewLogPathOf(memHome), 'utf8')).trim().split('\n').at(-1))
      assert.equal(entry.verify.status, 'rejected')
      assert.equal(entry.verify.rejected, 1)
      assert.equal(entry.verify.rolledBack[0], 'newskill/SKILL.md')
    } finally {
      h.cleanup()
    }
  })
})

test('后台审查写入后独立复验：keep 保留改动，日志记 approved', async () => {
  await withHome(async (memHome) => {
    const target = join(skillsDir(memHome), 'kept', 'SKILL.md')
    let writtenId = ''
    let verifySpec
    const h = makeHarness({
      resolveActivation: (spec) => {
        if (spec.label === 'skill-review') {
          return (async () => {
            await runSkillManage(
              memHome,
              { action: 'write', name: 'kept', content: '---\nname: kept\ndescription: Verified.\n---\n\nProven step.\n' },
              { agentId: 'review-child' },
            )
            writtenId = (await readWriteLedger(memHome, 0)).at(-1).id
            return {
              childId: 'review-child',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'saved kept' }] }),
              dispose: async () => {},
            }
          })()
        }
        verifySpec = spec
        return Promise.resolve({
          childId: 'verify-child',
          result: Promise.resolve({
            stopReason: 'completed',
            output: [{ type: 'text', text: JSON.stringify({ keep: [writtenId], reject: [] }) }],
          }),
          dispose: async () => {},
        })
      },
    })
    try {
      registerSkillHooks(h.ctx, { skillReviewInterval: 2, skillReviewTimeoutMs: 0, skillReviewSettleMs: 0 })
      const main = makeAgent('sess-verify-2', memHome)
      h.emit('agent/created', { agent: main })
      await h.preStep(main, 1)
      await h.preStep(main, 2)
      h.emit('session/event', main.session, completedTurn(main))
      await waitFor(async () => {
        try {
          return (await readFile(reviewLogPathOf(memHome), 'utf8')).includes('saved kept')
        } catch {
          return false
        }
      })
      assert.ok(verifySpec, '应起复验子代理')
      assert.match(await readFile(target, 'utf8'), /Proven step/)
      const entry = JSON.parse((await readFile(reviewLogPathOf(memHome), 'utf8')).trim().split('\n').at(-1))
      assert.equal(entry.verify.status, 'approved')
      assert.equal(entry.verify.kept, 1)
      assert.equal(entry.verify.rejected, 0)
    } finally {
      h.cleanup()
    }
  })
})
