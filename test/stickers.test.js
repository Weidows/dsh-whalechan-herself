import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// 老位置的缓存会走「收编」分支；指到一个不存在的 DSH_HOME，测试里就不白捡那份文件。
process.env.DSH_HOME = join(tmpdir(), `whalechan-no-legacy-${String(process.pid)}`)

import {
  GENGJING_POINTER_URL,
  INDEX_URL,
  SITE,
  TTL_MS,
  WORKS_URL,
  buildGengjingIndex,
  buildIndex,
  gengjingDataUrl,
  indexFile,
  loadArchive,
  loadUsed,
  mergeIndexes,
  recordUsed,
  searchStickers,
  usedFile,
} from '../lib/stickers.js'

/** 站点要求至少 1 KB 才算有效响应，测试里就把描述撑长一点。 */
const PAD = '蓝色长发一直垂到腰间，发梢泛青，耳侧有一对鲸鱼鳍。'.repeat(4)

const work = (over = {}) => ({
  id: 'sticker_1',
  n: '摸鱼的 DeepSeek 娘',
  cids: ['deepseek'],
  i: '/submissions/previews/deepseek/aaaa.webp',
  l: '/submissions/large/deepseek/aaaa.webp',
  k: ['meme'],
  ts: '梗图',
  tg: ['摸鱼', '吐槽'],
  d: `蓝发少女趴在桌上偷懒。${PAD}`,
  ...over,
})

const archive = {
  works: [
    work(),
    work({ id: 'sticker_2', n: '摸鱼的鲸鱼娘二号', i: '/submissions/previews/deepseek/bbbb.webp', tg: ['摸鱼'] }),
    work({ id: 'sticker_3', n: '摸鱼的鲸鱼娘三号', i: '/submissions/previews/deepseek/cccc.webp', tg: ['摸鱼'] }),
    work({
      id: 'sticker_4',
      n: '干饭的 DeepSeek 娘',
      i: '/submissions/previews/deepseek/dddd.webp',
      tg: ['干饭', '白米饭'],
    }),
    work({ id: 'sticker_5', n: 'GPT娘', cids: ['gpt'], i: '/submissions/previews/gpt/eeee.webp', tg: ['摸鱼'] }),
    work({ id: 'sticker_6', n: '没有预览的图', i: '' }),
    work({ id: 'sticker_7', n: '只有预览', i: '/submissions/previews/deepseek/ffff.webp', l: undefined }),
  ],
}

const rngZero = () => 0
const rngLast = () => 0.999

test('buildIndex 只收有预览图的条目，补成绝对地址，并保留吐槽', () => {
  const index = buildIndex({ works: [{ ...work(), cm: '今天真的好累，想摸鱼。' }] })
  assert.equal(index.total, 1)
  assert.equal(index.works[0].preview, `${SITE}/submissions/previews/deepseek/aaaa.webp`)
  assert.equal(index.works[0].large, `${SITE}/submissions/large/deepseek/aaaa.webp`)
  assert.equal(index.works[0].commentary, '今天真的好累，想摸鱼。')

  const short = buildIndex({ works: [work({ l: undefined })] })
  assert.equal(short.works[0].large, short.works[0].preview)
})

/** OpenAPI v1 的一条作品（works.json 的 items[]）。 */
const apiItem = (over = {}) => ({
  id: 'sticker_api_1',
  slug: 'api-1',
  name: '趴桌的鲸鱼娘',
  description: `蓝发少女趴在桌上。${PAD}`,
  commentary: '今天真的好累。',
  characterId: 'deepseek',
  characterIds: ['deepseek'],
  categoryIds: ['meme'],
  tags: ['摸鱼', '趴桌'],
  image: {
    thumbnailUrl: 'https://img.example.test/thumbs/aa/aa.webp',
    displayUrl: 'https://img.example.test/display/aa/aa.webp',
    originalUrl: 'https://img.example.test/originals/aa/aa.png',
  },
  attribution: { name: '某作者' },
  ...over,
})

test('buildIndex 认 OpenAPI v1 形状：items + image.* + characterIds/categoryIds', () => {
  const index = buildIndex({ apiVersion: 1, total: 1, items: [apiItem()] })
  assert.equal(index.total, 1)
  const [work] = index.works
  assert.equal(work.id, 'sticker_api_1')
  assert.equal(work.preview, 'https://img.example.test/thumbs/aa/aa.webp')
  assert.equal(work.large, 'https://img.example.test/display/aa/aa.webp')
  assert.deepEqual(work.characters, ['deepseek'])
  assert.equal(work.type, 'meme')
  assert.equal(work.typeName, '梗图', '分类中文名从内置表补')
  assert.equal(work.commentary, '今天真的好累。')
  assert.equal(work.author, '某作者')
})

test('OpenAPI 条目没图就丢掉，相对路径也能补成绝对地址', () => {
  const noImage = buildIndex({ items: [apiItem({ image: { thumbnailUrl: '', displayUrl: '' } })] })
  assert.equal(noImage.total, 0)

  const relative = buildIndex({
    items: [apiItem({ image: { thumbnailUrl: '/thumbs/bb/bb.webp', displayUrl: '/display/bb/bb.webp' } })],
  })
  assert.equal(relative.works[0].preview, `${SITE}/thumbs/bb/bb.webp`)
  assert.equal(relative.works[0].large, `${SITE}/display/bb/bb.webp`)
})

test('OpenAPI 形状也能被 searchStickers 正常检索', () => {
  const index = buildIndex({ items: [apiItem(), apiItem({ id: 'sticker_api_2', name: '吃饭的鲸鱼娘', tags: ['干饭'] })] })
  const result = searchStickers(index, { scene: '摸鱼', count: 1, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers[0].name, '趴桌的鲸鱼娘')
})

test('revision 没变就不发全量请求（1 KB 探针挡掉 9.9 MB）', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-rev-'))
  const urls = []
  const first = async (url) => {
    urls.push(url)
    if (url === INDEX_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ revision: 'rev-1' })) }
    }
    // 站点要求至少 1 KB 才算有效响应，多塞几条撑过门槛
    const items = Array.from({ length: 6 }, (_, i) => apiItem({ id: `sticker_api_${String(i)}`, name: `趴桌的鲸鱼娘 ${String(i)}` }))
    return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ items })) }
  }
  await loadArchive({ memHome, fetchImpl: first })
  assert.deepEqual(urls, [INDEX_URL, WORKS_URL], '第一次：探针 + 全量')

  urls.length = 0
  const second = async (url) => {
    urls.push(url)
    if (url === INDEX_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ revision: 'rev-1' })) }
    }
    throw new Error('revision 没变就不该拉全量')
  }
  const index = await loadArchive({ memHome, fetchImpl: second, now: Date.now() + TTL_MS * 2, refresh: true })
  assert.equal(index.total, 6)
  assert.deepEqual(urls, [INDEX_URL], '第二次只有探针')
})

test('searchStickers 按标签命中，且默认只找 DeepSeek 娘', () => {
  const index = buildIndex(archive)
  const result = searchStickers(index, { scene: '摸鱼', count: 3, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.total, 5, '6 条里 GPT娘 被默认角色过滤掉')
  assert.ok(result.stickers.length > 0)
  assert.ok(result.stickers.every((sticker) => !sticker.name.startsWith('GPT娘')))
  assert.ok(result.stickers.every((sticker) => sticker.markdown.startsWith('![')))
})

test('searchStickers 认同义词：饿 → 干饭', () => {
  const index = buildIndex(archive)
  const result = searchStickers(index, { scene: '好饿', count: 1, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers[0].name, '干饭的 DeepSeek 娘')
})

test('四字短语也能切出二字词（干完活了 → 干完）', () => {
  const index = buildIndex({
    works: [work({ id: 'a', n: '瘫在椅子上', tg: [], d: `干完活就瘫在椅子上不动了。${PAD}` })],
  })
  const result = searchStickers(index, { scene: '干完活了', count: 1, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers[0].name, '瘫在椅子上')
})

test('吐槽里的情绪词也算数（以前 cm 根本没进索引）', () => {
  const index = buildIndex({
    works: [work({ id: 'a', n: '一本正经', tg: ['女仆装'], d: '蓝发少女站着。', cm: '今天真的好累，摸鱼摸到怀疑人生。' })],
  })
  const result = searchStickers(index, { scene: '摸鱼', count: 1, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers[0].name, '一本正经')
})

test('IDF 让稀有的词压过泛滥的词', () => {
  const works = [
    work({ id: 'c1', n: '可爱一号', i: '/p/1.webp', tg: ['可爱'] }),
    work({ id: 'c2', n: '可爱二号', i: '/p/2.webp', tg: ['可爱'] }),
    work({ id: 'c3', n: '可爱三号', i: '/p/3.webp', tg: ['可爱'] }),
    work({ id: 'c4', n: '可爱四号', i: '/p/4.webp', tg: ['可爱'] }),
    work({ id: 'm1', n: '摸鱼的那张', i: '/p/5.webp', tg: ['摸鱼'] }),
  ]
  const index = buildIndex({ works })
  const result = searchStickers(index, { scene: '可爱 摸鱼', count: 1, rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers[0].name, '摸鱼的那张')
})

test('最近发过的会被压掉：同一句话第二次不再给同一张', () => {
  const index = buildIndex(archive)
  const first = searchStickers(index, { scene: '摸鱼', count: 1, recent: [], rng: rngZero })
  const second = searchStickers(index, { scene: '摸鱼', count: 1, recent: [first.stickers[0].id], rng: rngZero })
  assert.notEqual(second.stickers[0].id, first.stickers[0].id)
})

test('去重窗口占满整个匹配档时放宽条件，不给空结果', () => {
  const index = buildIndex({ works: [work({ id: 'only', n: '唯一一张' })] })
  const result = searchStickers(index, { scene: '摸鱼', count: 3, recent: ['only'], rng: rngZero })
  assert.equal(result.matched, true)
  assert.equal(result.stickers.length, 1)
  assert.equal(result.stickers[0].id, 'only')
})

test('随机模式也避开最近发过的', () => {
  const index = buildIndex(archive)
  const first = searchStickers(index, { random: true, count: 1, recent: [], rng: rngZero })
  const second = searchStickers(index, { random: true, count: 1, recent: [first.stickers[0].id], rng: rngZero })
  assert.notEqual(second.stickers[0].id, first.stickers[0].id)
})

test('抽样不只取排序前几名：不同随机数给不同结果', () => {
  const index = buildIndex(archive)
  const a = searchStickers(index, { scene: '摸鱼', count: 1, recent: [], rng: rngZero })
  const b = searchStickers(index, { scene: '摸鱼', count: 1, recent: [], rng: rngLast })
  assert.notEqual(a.stickers[0].id, b.stickers[0].id)
})

test('同名的不给两张', () => {
  const index = buildIndex({
    works: [
      work({ id: 'x1', n: '同一张', i: '/p/1.webp', tg: ['摸鱼'] }),
      work({ id: 'x2', n: '同一张', i: '/p/2.webp', tg: ['摸鱼'] }),
    ],
  })
  const result = searchStickers(index, { scene: '摸鱼', count: 3, rng: rngZero })
  assert.equal(result.stickers.length, 1)
})

test('没有好匹配时退回随机并标记 matched:false', () => {
  const index = buildIndex(archive)
  const result = searchStickers(index, { scene: '量子力学考试', count: 2, rng: rngZero })
  assert.equal(result.matched, false)
  assert.equal(result.stickers.length, 2)
})

test('返回的 markdown 是可粘贴的图片语法，名字里的方括号不会拆坏它', () => {
  const index = buildIndex({ works: [work({ n: '图 [1]' })] })
  const [sticker] = searchStickers(index, { scene: '摸鱼', rng: rngZero }).stickers
  assert.equal(sticker.markdown, `![图  1](${SITE}/submissions/previews/deepseek/aaaa.webp)`)
})

test('character=any 不按角色过滤', () => {
  const index = buildIndex(archive)
  const result = searchStickers(index, { scene: '摸鱼', character: 'any', count: 8, rng: rngZero })
  assert.equal(result.total, 6)
})

test('索引落在 memHome/meme 下，带 ETag；过期后发条件请求，304 不改动任何东西', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-cache-'))
  const seen = []
  const fetch200 = async (url, init) => {
    // index.json 探针：给一个 revision，让全量请求照常发生
    if (url === INDEX_URL) {
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        arrayBuffer: async () => Buffer.from(JSON.stringify({ revision: 'rev-1', counts: { works: 6 } })),
      }
    }
    seen.push(init.headers)
    return {
      status: 200,
      ok: true,
      headers: {
        get: (key) => (key === 'etag' ? '"v1"' : key === 'last-modified' ? 'Wed, 01 Jan 2025 00:00:00 GMT' : null),
      },
      arrayBuffer: async () => Buffer.from(JSON.stringify(archive)),
    }
  }

  const index = await loadArchive({ memHome, fetchImpl: fetch200 })
  assert.equal(index.total, 6)

  const saved = JSON.parse(await readFile(indexFile(memHome), 'utf8'))
  assert.equal(saved.v, 3)
  assert.equal(saved.etag, '"v1"')
  assert.equal(saved.revision, 'rev-1')
  assert.equal(saved.works.length, 6)

  const fetch304 = async (url, init) => {
    if (url === INDEX_URL) {
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        arrayBuffer: async () => Buffer.from(JSON.stringify({ revision: 'rev-2', counts: { works: 6 } })),
      }
    }
    seen.push(init.headers)
    return { status: 304, ok: false, headers: { get: () => null }, arrayBuffer: async () => Buffer.alloc(0) }
  }
  const again = await loadArchive({ memHome, fetchImpl: fetch304, now: Date.now() + TTL_MS * 2 })
  assert.equal(again.total, 6, '304 之后照旧用旧索引')
  await new Promise((resolve) => setTimeout(resolve, 50))

  assert.equal(seen.length, 2)
  assert.equal(seen[1]['if-none-match'], '"v1"')
  assert.equal(seen[1]['if-modified-since'], 'Wed, 01 Jan 2025 00:00:00 GMT')
})

test('缓存过期时立刻返回旧索引，不阻塞等下载', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-swr-'))
  const file = indexFile(memHome)
  await mkdir(join(memHome, 'meme'), { recursive: true })
  await writeFile(
    file,
    JSON.stringify({ v: 3, etag: '"old"', revision: 'rev-old', fetchedAt: Date.now() - TTL_MS * 3, works: buildIndex(archive).works }),
  )

  let fetched = 0
  let release = () => {}
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const slow = async () => {
    fetched += 1
    await gate
    throw new Error('太慢')
  }

  const raced = await Promise.race([
    loadArchive({ memHome, fetchImpl: slow }),
    new Promise((resolve) => setTimeout(() => resolve('TIMEOUT'), 2000)),
  ])
  assert.notEqual(raced, 'TIMEOUT', '不能等下载')
  assert.equal(raced.total, 6)
  assert.equal(fetched, 1, '后台确实去校验了')
  release()
  await new Promise((resolve) => setTimeout(resolve, 20))
})

test('无缓存且下载失败时给出可读的错误', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-offline-'))
  const offline = async () => {
    throw new Error('offline')
  }
  await assert.rejects(() => loadArchive({ memHome, fetchImpl: offline }), /下载失败/)
})

test('background 模式没有缓存时绝不去下载', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-bg-'))
  let fetched = 0
  const boom = async () => {
    fetched += 1
    throw new Error('不该被调用')
  }
  const index = await loadArchive({ memHome, fetchImpl: boom, background: true })
  assert.equal(index, null)
  assert.equal(fetched, 0)
})

test('recordUsed 落盘、去重、封顶', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-used-'))
  await recordUsed(memHome, ['a', 'b', 'c'])
  await recordUsed(memHome, ['c', 'd'])
  assert.deepEqual(await loadUsed(memHome), ['c', 'd', 'a', 'b'])

  const many = Array.from({ length: 80 }, (_, i) => `id${String(i)}`)
  await recordUsed(memHome, many)
  const saved = await loadUsed(memHome)
  assert.equal(saved.length, 64)
  assert.equal(saved[0], 'id0', '传进来的顺序就是新旧顺序，新的在前')
  assert.ok(!saved.includes('id79'), '溢出的最老的那批要被截掉')

  const raw = JSON.parse(await readFile(usedFile(memHome), 'utf8'))
  assert.equal(raw.v, 1)
})

// ------------------------------------------------------------ 梗鲸与多来源 --


const gjImage = (over = {}) => ({
  alt: 'DeepSeek娘测试图',
  name: 'DeepSeek娘『干饭』开心表情包',
  story: { zh: `今天干饭很开心，适合报喜场景。${PAD}`, origin: '测试来源', contributor: '某人' },
  preview: 'https://img.aigengtu.com/0_preview/meme/001.webp',
  category: 'DeepSeek娘',
  original: 'https://img.aigengtu.com/meme/001.webp',
  type: '梗图',
  ...over,
})

test('buildGengjingIndex 映射分类/角色/类型/故事，缺图跳过', () => {
  const index = buildGengjingIndex({
    gallery: {
      DeepSeek娘: {
        name: 'DeepSeek娘',
        images: [
          gjImage(),
          gjImage({ preview: '', name: '没图' }),
          gjImage({
            name: 'GPT娘干饭',
            category: 'GPT娘',
            original: 'https://img.aigengtu.com/meme/002.webp',
            preview: 'https://img.aigengtu.com/0_preview/meme/002.webp',
            type: '插画',
          }),
        ],
      },
    },
  })
  assert.equal(index.total, 2)
  const [first, second] = index.works
  assert.equal(first.name, 'DeepSeek娘『干饭』开心表情包')
  assert.equal(first.preview, 'https://img.aigengtu.com/0_preview/meme/001.webp')
  assert.equal(first.large, 'https://img.aigengtu.com/meme/001.webp')
  assert.deepEqual(first.characters, ['deepseek'])
  assert.equal(first.type, 'meme')
  assert.equal(first.typeName, '梗图')
  assert.match(first.description, /干饭很开心/)
  assert.equal(first.commentary, '测试来源')
  assert.equal(first.author, '某人')
  assert.ok(first.id.startsWith('gj_'))
  assert.deepEqual(second.characters, ['gpt'])
  assert.equal(second.type, 'illustration')
  assert.equal(second.tags.includes('GPT娘'), true)
  // 搜索能命中梗鲸的标题/描述
  const hit = searchStickers(index, { scene: '干饭 开心', count: 1, character: 'any', rng: rngZero })
  assert.equal(hit.matched, true)
})

test('mergeIndexes 给 id 加来源前缀，两个来源不会撞 id', () => {
  const merged = mergeIndexes([
    { id: 'bluefish', index: buildIndex({ works: [work({ id: 'same' })] }) },
    { id: 'gengjing', index: buildGengjingIndex({ gallery: { DeepSeek娘: { images: [gjImage()] } } }) },
  ])
  assert.equal(merged.total, 2)
  assert.equal(merged.works[0].id, 'bluefish:same')
  assert.equal(merged.works[0].source, 'bluefish')
  assert.equal(merged.works[1].id.startsWith('gengjing:gj_'), true)
  assert.equal(merged.works[1].sourceName, '梗鲸')
})

test('多来源：按配置合并加载，只启用的来源才进结果', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-multi-'))
  const gjData = {
    gallery: {
      DeepSeek娘: {
        images: [
          gjImage(),
          gjImage({ name: '干饭二号', preview: 'https://img.aigengtu.com/0_preview/meme/002.webp', original: 'https://img.aigengtu.com/meme/002.webp' }),
        ],
      },
    },
    pad: PAD.repeat(30),
  }
  const fetchImpl = async (url) => {
    if (url === GENGJING_POINTER_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ v: 'v-test', total: 2 })) }
    }
    if (url === INDEX_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ revision: 'rev-1' })) }
    }
    if (url === WORKS_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify(archive)) }
    }
    if (url === gengjingDataUrl('v-test')) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify(gjData)) }
    }
    throw new Error(`unexpected ${url}`)
  }

  const both = await loadArchive({ memHome, sources: ['bluefish', 'gengjing'], fetchImpl })
  assert.equal(both.total, 8, '蓝色大肥鱼 6 + 梗鲸 2')
  assert.ok(both.works.some((w) => w.source === 'bluefish'))
  assert.ok(both.works.some((w) => w.source === 'gengjing'))

  const onlyGj = await loadArchive({ memHome, sources: ['gengjing'], fetchImpl })
  assert.equal(onlyGj.total, 2)
  assert.ok(onlyGj.works.every((w) => w.source === 'gengjing'))

  await assert.rejects(() => loadArchive({ memHome, sources: [], fetchImpl }), /没有启用任何表情包来源/)
})

test('梗鲸索引：v 没变就不拉全量；变化才落盘 gengjing.json', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-gj-cache-'))
  const gjData = { gallery: { DeepSeek娘: { images: [gjImage()] } } }
  const dataBody = Buffer.from(JSON.stringify({ ...gjData, pad: PAD.repeat(30) }))
  let pointer = 'v-1'
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    if (url === GENGJING_POINTER_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ v: pointer })) }
    }
    if (url === gengjingDataUrl('v-1')) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => dataBody }
    }
    throw new Error(`不该请求 ${url}`)
  }
  const index = await loadArchive({ memHome, sources: ['gengjing'], fetchImpl })
  assert.equal(index.total, 1)
  assert.deepEqual(urls, [GENGJING_POINTER_URL, gengjingDataUrl('v-1')])
  const saved = JSON.parse(await readFile(indexFile(memHome, 'gengjing'), 'utf8'))
  assert.equal(saved.revision, 'v-1')
  assert.equal(saved.works.length, 1)

  urls.length = 0
  await loadArchive({ memHome, sources: ['gengjing'], fetchImpl, refresh: true })
  assert.deepEqual(urls, [GENGJING_POINTER_URL], 'v 没变只问指针')
})

test('多来源：一个来源挂了不影响另一个来源出图', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-multi-fail-'))
  const gjData = { gallery: { DeepSeek娘: { images: [gjImage()] } }, pad: PAD.repeat(30) }
  const fetchImpl = async (url) => {
    if (url === GENGJING_POINTER_URL) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify({ v: 'v-fail-test' })) }
    }
    if (url === gengjingDataUrl('v-fail-test')) {
      return { status: 200, ok: true, headers: { get: () => null }, arrayBuffer: async () => Buffer.from(JSON.stringify(gjData)) }
    }
    throw new Error('bluefish down')
  }
  const index = await loadArchive({ memHome, sources: ['bluefish', 'gengjing'], fetchImpl })
  assert.equal(index.total, 1)
  assert.equal(index.works[0].source, 'gengjing')
})
