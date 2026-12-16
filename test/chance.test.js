import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  DEFAULT_CHANCE,
  MAX_CHANCE,
  MAX_CUSTOM,
  MIN_CHANCE,
  configFile,
  normalizeChance,
  normalizeCustom,
  readChance,
  readCustomSync,
  readSettings,
  readStickerSourcesSync,
  writeChance,
  writeSettings,
} from '../lib/chance.js'

test('normalizeChance 钳在 0-100，坏值回默认', () => {
  assert.equal(normalizeChance(0), MIN_CHANCE)
  assert.equal(normalizeChance(100), MAX_CHANCE)
  assert.equal(normalizeChance(-5), MIN_CHANCE)
  assert.equal(normalizeChance(999), MAX_CHANCE)
  assert.equal(normalizeChance('42'), 42)
  assert.equal(normalizeChance(42.6), 42.6)
  assert.equal(normalizeChance(42.65), 42.7)
  assert.equal(normalizeChance(66.6), 66.6)
  assert.equal(normalizeChance(undefined), DEFAULT_CHANCE)
  assert.equal(normalizeChance('abc'), DEFAULT_CHANCE)
})

test('读写往返，坏 JSON 不炸', async () => {
  const home = await mkdtemp(join(tmpdir(), 'whalechan-chance-'))
  try {
    assert.equal(await readChance({ home }), DEFAULT_CHANCE)
    assert.equal(await writeChance(35, { home }), 35)
    assert.equal(await readChance({ home }), 35)
    assert.equal(await writeChance(140, { home }), MAX_CHANCE)
    assert.equal(await readChance({ home }), MAX_CHANCE)

    await mkdir(join(home, 'whalechan-herself'), { recursive: true })
    await writeFile(configFile(home), '{ 坏', 'utf8')
    assert.equal(await readChance({ home }), DEFAULT_CHANCE)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('自定义设定：读写往返、截断、同步读，且写概率不会冲掉它', async () => {
  const home = await mkdtemp(join(tmpdir(), 'whalechan-custom-'))
  try {
    assert.deepEqual(await readSettings({ home }), {
      chance: DEFAULT_CHANCE,
      custom: '',
      memHome: '',
      stickerSources: ['bluefish'],
    })
    assert.equal(readCustomSync({ home }), '')
    assert.deepEqual(readStickerSourcesSync({ home }), ['bluefish'])

    await writeSettings({ custom: '  你叫阿鲸，喊我老板。\r\n别自称 AI。 ' }, { home })
    assert.equal(readCustomSync({ home }), '你叫阿鲸，喊我老板。\n别自称 AI。')
    assert.equal(await readChance({ home }), DEFAULT_CHANCE)

    // 只存概率时自定义设定必须留着：设置页和旧客户端都只提交 chance。
    await writeChance(12.5, { home })
    const after = await readSettings({ home })
    assert.equal(after.chance, 12.5)
    assert.equal(after.custom, '你叫阿鲸，喊我老板。\n别自称 AI。')

    assert.equal(normalizeCustom('x'.repeat(MAX_CUSTOM + 50)).length, MAX_CUSTOM)
    assert.equal(normalizeCustom(null), '')
    assert.equal(normalizeCustom(42), '')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('表情包来源：多选落盘、去重过滤、缺省回默认', async () => {
  const home = await mkdtemp(join(tmpdir(), 'whalechan-sources-'))
  try {
    await writeSettings({ stickerSources: ['gengjing', 'bluefish', 'gengjing', 'nope', 42] }, { home })
    assert.deepEqual((await readSettings({ home })).stickerSources, ['gengjing', 'bluefish'])
    assert.deepEqual(readStickerSourcesSync({ home }), ['gengjing', 'bluefish'])

    // 只改概率不会冲掉来源选择
    await writeChance(20, { home })
    assert.deepEqual((await readSettings({ home })).stickerSources, ['gengjing', 'bluefish'])

    // 空数组 = 一个来源都不启用；非法类型保持旧值
    await writeSettings({ stickerSources: [] }, { home })
    assert.deepEqual((await readSettings({ home })).stickerSources, [])
    await writeSettings({ stickerSources: 'bluefish' }, { home })
    assert.deepEqual((await readSettings({ home })).stickerSources, [])

    // 手改坏的值回默认
    await writeFile(configFile(home), JSON.stringify({ stickerSources: ['nope'] }), 'utf8')
    assert.deepEqual((await readSettings({ home })).stickerSources, ['bluefish'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
