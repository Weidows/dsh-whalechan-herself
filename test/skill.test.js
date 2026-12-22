/**
 * skill 自进化测试：nudge 计数、使用账本、curator 流转（seed/stale/archive/恢复）、
 * 以及 pre-step 注入和 tools/result 记账。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  NUDGE_INTERVAL,
  applyTransitions,
  archiveSkillDir,
  bumpNudge,
  listSkills,
  loadLedger,
  nudgeMessage,
  parseSkillFrontmatter,
  recordSkillUse,
  restoreArchivedSkill,
  runCuratorIfDue,
  scanLiveSkills,
  skillsDir,
} from '../lib/skill.js'

async function withHome(run) {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-skill-'))
  try {
    await run(memHome)
  } finally {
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

test('frontmatter 解析：取 name/description，去引号', () => {
  const fm = parseSkillFrontmatter('---\nname: my-skill\ndescription: "Does x."\n---\nbody')
  assert.equal(fm.name, 'my-skill')
  assert.equal(fm.description, 'Does x.')
  assert.equal(parseSkillFrontmatter('no frontmatter'), null)
})

test('nudge 每 15 轮触发一次，触发后清零', async () => {
  await withHome(async (memHome) => {
    let fired = 0
    for (let i = 1; i <= NUDGE_INTERVAL * 2; i++) {
      if (await bumpNudge(memHome)) {
        fired += 1
        assert.equal(i % NUDGE_INTERVAL, 0)
      }
    }
    assert.equal(fired, 2)
  })
})

test('nudge 消息包含技能落点和 description 上限', async () => {
  await withHome(async (memHome) => {
    const msg = nudgeMessage(memHome)
    const text = msg.content[0].text
    assert.equal(msg.role, 'user')
    assert.match(text, /技能沉淀提醒/)
    assert.ok(text.includes(skillsDir(memHome)))
    assert.match(text, /≤60 字符/)
    assert.equal(msg.source.kind, 'whalechan-skill-nudge')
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

    // 14 天后仍 active（anchor == created + 14d：cutoff 用 <=，所以用 15 天）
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
    await writeFile(join(memHome, 'activity.jsonl'), '{}\n', 'utf8')
    const { utimes } = await import('node:fs/promises')
    await utimes(join(memHome, 'activity.jsonl'), old, old)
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
