import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { buildIndex, indexFile, loadUsed } from '../lib/stickers.js'

const archive = {
  works: [
    {
      id: 'sticker_1',
      n: '摸鱼的 DeepSeek 娘',
      cids: ['deepseek'],
      i: '/submissions/previews/deepseek/aaaa.webp',
      l: '/submissions/large/deepseek/aaaa.webp',
      k: ['meme'],
      ts: '梗图',
      tg: ['摸鱼', '吐槽'],
      d: '蓝发少女趴在桌上偷懒。',
    },
    {
      id: 'sticker_2',
      n: '摸鱼二号',
      cids: ['deepseek'],
      i: '/submissions/previews/deepseek/bbbb.webp',
      k: ['meme'],
      ts: '梗图',
      tg: ['摸鱼'],
      d: '又一次趴在桌上偷懒。',
    },
  ],
}

/** 最小 ctx：按名字收集工具定义（apply 会注册 sticker 和 diary 两个）。 */
async function registered(options = {}) {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-tool-'))
  const file = indexFile(memHome)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(
    file,
    JSON.stringify({ v: 3, etag: null, revision: 'test', fetchedAt: Date.now(), works: buildIndex(archive).works }),
  )

  // 记忆目录走环境变量；DSH_HOME 指到空目录，免得读到真机上的配置。
  process.env.WHALECHAN_MEM_HOME = memHome
  process.env.DSH_HOME = join(memHome, 'dsh-home')

  const tools = {}
  apply({
    tools: { register: (value) => void (tools[value.name] = value) },
    on: () => {},
    effect: (fn) => void fn(),
    get: (name) => (name === 'webServer' ? options.webServer : undefined),
    logger: { warn: () => {} },
  })
  return { tools, memHome }
}

/**
 * execute 的返回值必须严格落在 output.schema 里：schema 是 additionalProperties:false，
 * 多一个没声明的字段 Host 就整条判 invalid output（sticker 就因为漏声明 scene 全挂过）。
 */
function assertConforms(schema, value, path = 'value') {
  if (schema.type !== 'object' && schema.type !== 'array') return
  if (schema.type === 'array') {
    value.forEach((item, index) => assertConforms(schema.items, item, `${path}[${String(index)}]`))
    return
  }
  for (const [key, item] of Object.entries(value)) {
    assert.ok(schema.properties[key], `${path}.${key} is not a declared property`)
    assertConforms(schema.properties[key], item, `${path}.${key}`)
  }
  for (const key of schema.required ?? []) assert.ok(key in value, `${path}.${key} is required`)
}

test('apply 注册 sticker + diary 两个裸定义（不依赖 dsh-tools），并跑通 execute → render', async () => {
  const { tools } = await registered()
  const definition = tools.sticker
  assert.equal(definition.name, 'sticker')
  assert.ok(tools.diary, 'diary 工具也要注册')
  assert.equal(definition.parameters.type, 'object')
  assert.equal(typeof definition.output.render, 'function')

  const value = await definition.execute({ scene: '摸鱼', count: 1 })
  assertConforms(definition.output.schema, value)
  assert.equal(value.matched, true)
  assert.ok(value.stickers[0].name.startsWith('摸鱼'))

  const [text] = definition.output.render({}, value)
  assert.match(text.text, /找到 1 张/)
  assert.match(text.text, /!\[摸鱼/)
})

test('没有参数时也能跑（默认给 3 张候选）', async () => {
  const { tools } = await registered()
  const value = await tools.sticker.execute({})
  assertConforms(tools.sticker.output.schema, value)
  assert.equal(value.stickers.length, 2, '图库只有 2 张，全给')
  assert.equal(value.matched, true)
})

test('同场景连问两次不会给同一张：选过的会进 used.json 被压掉', async () => {
  const { tools, memHome } = await registered()
  const first = await tools.sticker.execute({ scene: '摸鱼', count: 1 })
  await new Promise((resolve) => setTimeout(resolve, 30))

  const used = await loadUsed(memHome)
  assert.ok(used.includes(first.stickers[0].id), '发出去的 id 要落盘')

  const second = await tools.sticker.execute({ scene: '摸鱼', count: 1 })
  assert.notEqual(second.stickers[0].id, first.stickers[0].id)
})

test('有 webServer 时把候选图缓存到本地并返回本地路由的 markdown', async () => {
  const { tools, memHome } = await registered({
    webServer: { getOrigin: () => 'http://127.0.0.1:3999/' },
  })
  const originalFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => {
    fetched.push(url)
    return {
      ok: true,
      status: 200,
      headers: { get: (key) => (key === 'content-type' ? 'image/webp' : null) },
      arrayBuffer: async () => Buffer.from([1, 2, 3, 4]),
    }
  }
  try {
    const value = await tools.sticker.execute({ scene: '摸鱼', count: 1 })
    const [sticker] = value.stickers
    assert.match(sticker.markdown, /^!\[摸鱼[^\]]*\]\(http:\/\/127\.0\.0\.1:3999\/plugins\/dsh-whalechan-herself\/meme\/[0-9a-f]{40}\.webp\)$/)
    assert.match(sticker.preview, /^http:\/\/127\.0\.0\.1:3999\/plugins\/dsh-whalechan-herself\/meme\//)
    assert.equal(fetched.length, 1, '候选图要预下载到本地')
    // 第二次同一张图命中本地缓存，不再请求网络
    const again = await tools.sticker.execute({ scene: '摸鱼', count: 2 })
    assert.ok(again.stickers.some((item) => item.preview.startsWith('http://127.0.0.1:3999/')), '本地缓存直接复用')
  } finally {
    globalThis.fetch = originalFetch
  }
})
