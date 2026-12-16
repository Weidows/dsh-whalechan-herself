/**
 * 鲸鱼娘表情包：索引缓存 + 按场景匹配。
 *
 * 数据源是站点的 OpenAPI v1（2026-12 换的，老的 /archive-data.json 已经 404）：
 *   - index.json 约 1 KB，只有 revision 和计数，用来判断「全量变了没」；
 *   - works.json 约 9.9 MB / 2600+ 条，标题、标签、描述、吐槽、图片三档 URL；
 *   - taxonomy.json 是角色/分类/标签字典，索引用不到，没去拉。
 * 旧版本的 archive-data.json 形状（n/tg/d/cm/i/l…）仍然认，本地老缓存还能白捡一份。
 * 三条经验写进设计里：
 *
 *  1. 站点时不时握手失败 → 本地必须常驻一份索引。放 memHome/meme/ 而不是 DSH_HOME/cache：
 *     图库是用户数据，清 DSH 缓存不该把它带走（和日记同一个理由）。
 *  2. 文件只增量变大 → 用 ETag / Last-Modified 条件请求，没变就是一个 304，不重下 4.9 MB。
 *     过期不阻塞：先拿旧索引顶上，后台悄悄换新（stale-while-revalidate）。
 *  3. 同一个问题不该每次拿到同一张图 → 记最近发过的 id，按分数加权抽样并压掉刚发过的。
 *
 * 匹配这一层踩过的两个坑：
 *  - `cm`（吐槽）以前根本没进索引，情绪词大半只在那里面；`d` 只给 1 分，压不过标签。
 *  - 四字短语（「干完活了」）因为 `run.length > 4` 才切二字词，一个 token 都产不出来。
 * 现在按 IDF 加权：越少见的词越值钱，标签 > 标题 > 描述 > 吐槽，同一句问话不再永远命中那几张。
 *
 * 纯逻辑（buildIndex / buildTerms / searchStickers）不碰网络也不碰磁盘，test/ 直接跑。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { defaultMemHome } from './memory.js'
import { DEFAULT_STICKER_SOURCES, normalizeStickerSources, stickerSourceLabel } from './sources.js'

export const SITE = 'https://xn--pssy23gqgbz2d718b.com'
/**
 * OpenAPI v1 的两个入口（2026-12 站点改版后的形状）：
 *   INDEX_URL 只有 revision + 计数，约 1 KB，拿来当「全量变了没」的探针；
 *   WORKS_URL 是全量作品（约 9.9 MB / 2600+ 条），条件请求命中 304 就不重下。
 * 老的 `/archive-data.json` 已经 404，这里保留它只为读本地老缓存。
 */
export const API_ROOT = `${SITE}/open-api/v1`
export const INDEX_URL = `${API_ROOT}/index.json`
export const WORKS_URL = `${API_ROOT}/works.json`
export const STICKER_TYPES = ['meme', 'illustration', 'setting', 'comic', 'standing', 'other']

/** 索引格式版本：字段变了就 +1，旧缓存自动作废。3 = 换成 OpenAPI v1。 */
export const INDEX_VERSION = 3
/** 超过这个岁数就在后台悄悄校验一次；校验期间照旧用旧索引。 */
export const TTL_MS = 12 * 60 * 60 * 1000
/** 最近发过的 id 记多少个。 */
export const USED_KEEP = 64

/** 最近 RECENT_HARD 个直接压成 0 权重，再往后 24 个只留一点余温。 */
const RECENT_HARD = 12
const RECENT_SOFT = 36
const MIN_BODY = 1024
const MAX_BODY = 32 * 1024 * 1024
const FETCH_TIMEOUT_MS = 20000
const MAX_QUERY_TOKENS = 48
/** 多来源一起加载时，单个慢来源最多拖这么久；超时后先返回已就绪的来源，慢的继续在后台写缓存。 */
const MULTI_SOURCE_WAIT_MS = 30000

/**
 * 场景词 → 图库里真实出现的词。只做高频的几种，靠的是抓下来的标签/描述语料，
 * 不是拍脑袋：摸鱼的图，标签是「摸鱼/摆烂/趴桌/沙发瘫」，描述里写「偷懒/打盹/趴」。
 */
const SYNONYMS = {
  摸鱼: ['摸鱼', '摆烂', '偷懒', '躺平', '沙发瘫', '趴桌', '赖床', '划水'],
  累: ['疲惫', '打盹', '睡觉', '困', '瘫', '趴', '躺', '摸鱼', '冒汗'],
  困: ['困', '睡觉', '打盹', '睡颜', '午睡', '赖床', '躺'],
  睡觉: ['睡觉', '打盹', '睡颜', '晚安', '午睡', '躺', '趴', '睡姿'],
  晚安: ['晚安', '睡觉', '打盹', '睡颜', '睡前'],
  早安: ['早安', '起床', '赖床', '早晨', '元气'],
  起床: ['起床', '赖床', '早安', '起床气'],
  饿: ['饿', '干饭', '吃饭', '白饭', '白米饭', '米饭', '饭团', '馋', '讨饭'],
  饭: ['干饭', '吃饭', '白饭', '白米饭', '米饭', '讨饭', '吃'],
  干饭: ['干饭', '吃饭', '白饭', '米饭', '吃播', '吃饱'],
  讨饭: ['讨饭', '白饭', '干饭', '饿', '吃'],
  开心: ['开心', '比心', '笑', '可爱', '剪刀手', '欢呼', '得意'],
  高兴: ['开心', '笑', '比心', '可爱', '得意', '欢呼'],
  笑: ['笑', '微笑', '大笑', '傻笑', '坏笑', '闭眼笑', '回头笑'],
  哭: ['哭', '哭泣', '大哭', '哭包', '急哭', '眼泪', '委屈', '哭腔'],
  委屈: ['委屈', '哭', '湿', '低头', '抱膝', '可怜', '巴巴'],
  生气: ['生气', '愤怒', '怒', '皱眉', '嘟嘴', '拒绝', '拳头', '质问'],
  烦: ['生气', '崩溃', '无语', '白眼', '冒汗', '皱眉'],
  害羞: ['害羞', '脸红', '泛红', '羞涩', '低头'],
  脸红: ['脸红', '泛红', '害羞', '羞涩'],
  傲娇: ['傲娇', '嘟嘴', '嫌弃', '哼', '抱胸'],
  撒娇: ['撒娇', '贴贴', '抱', '亲亲', '蹭'],
  夸: ['比心', '点赞', '得意', '自夸', '夸赞', '元气'],
  得意: ['得意', '自夸', '傲娇', '比心', '点赞'],
  抱抱: ['拥抱', '抱', '贴贴', '抱膝', '抱枕'],
  摸头: ['摸头', '抚摸', '治愈', '享受'],
  摸摸: ['摸头', '抚摸', '治愈'],
  加班: ['加班', '工作', '电脑', '键盘', '崩溃', '摆烂'],
  工作: ['工作', '加班', '电脑', '键盘', '工作清单', '认真'],
  上班: ['上班', '工作', '加班', '通勤'],
  干活: ['工作', '加班', '认真', '电脑', '干活'],
  忙: ['加班', '崩溃', '冒汗', '急'],
  认错: ['认错', '道歉', '便签', '检讨', '低头'],
  道歉: ['道歉', '认错', '低头'],
  疑惑: ['疑惑', '问号', '疑问', '质问', '困惑', '挑眉'],
  震惊: ['震惊', '惊讶', '惊恐', '惊慌', '瞪', '冲击'],
  无语: ['无语', '白眼', '冒汗', '汗'],
  吃瓜: ['吃瓜', '看戏', '围观'],
  加油: ['加油', '冲锋', '拳头', '元气'],
  冲: ['冲锋', '加油', '元气', '跑'],
}

const CJK_RUN = /[\u4e00-\u9fff]+/gu
const LATIN_RUN = /[a-z0-9]{2,}/g

/**
 * 单字也能当场景词：中文里「累/饿/困/烦」一个字就说清了，按 2 字门槛会被直接丢掉。
 * 只放情绪/状态类的，免得「的/了/在」这种字把噪音带进来。
 */
const SINGLE_MOOD = new Set('累饿困忙烦哭笑气睡吃慌急惨疼萌乖爽帅穷'.split(''))

/**
 * 缓存/索引的落点：和日记、config.json 同一个插件目录（$DSH_HOME/whalechan-herself）。
 * 不在这里另定义默认值——真源是 memory.js 的 defaultMemHome，免得两处漂移。
 */
export function defaultMemeHome() {
  return defaultMemHome()
}
export function memeDir(memHome) {
  return join(memHome, 'meme')
}
export function indexFile(memHome, sourceId = 'bluefish') {
  return sourceId === 'gengjing'
    ? join(memHome, 'meme', 'gengjing.json')
    : join(memHome, 'meme', 'index.json')
}
export function usedFile(memHome) {
  return join(memHome, 'meme', 'used.json')
}

/** 老版本把原始 archive 存在 DSH_HOME/cache 下：首次换位置时白捡一份，不用重下 4.9 MB。 */
export function legacyArchiveFile(home = process.env.DSH_HOME) {
  const base = typeof home === 'string' && home.length > 0 ? home : join(homedir(), '.dsh')
  return join(base, 'cache', 'whalechan-stickers', 'archive-data.json')
}

// ---------------------------------------------------------------- 索引构建 --

/** 分类 id → 中文名；OpenAPI v1 的 works 只给 categoryIds，名字在 taxonomy 里。 */
const CATEGORY_NAMES = {
  meme: '梗图',
  illustration: '插画',
  setting: '设定图',
  comic: '漫画',
  standing: '立绘',
  other: '其他',
}

/** 老形状的相对路径补成绝对；新形状本来就是绝对 URL。 */
function absolute(url) {
  if (typeof url !== 'string' || url.length === 0) return ''
  return /^https?:\/\//i.test(url) ? url : SITE + url
}

/** 一条 OpenAPI v1 作品（works.json 的 items[]）→ 索引条目；没图返回 null。 */
function fromOpenApi(item) {
  const preview = absolute(item?.image?.thumbnailUrl) || absolute(item?.image?.displayUrl)
  if (preview.length === 0) return null
  const large = absolute(item?.image?.displayUrl) || preview
  const categoryId = Array.isArray(item?.categoryIds) ? item.categoryIds[0] : undefined
  return {
    id: typeof item.id === 'string' && item.id.length > 0 ? item.id : (item.slug ?? preview),
    name: typeof item.name === 'string' && item.name.length > 0 ? item.name : '（无名）',
    tags: Array.isArray(item.tags) ? item.tags : [],
    type: typeof categoryId === 'string' ? categoryId : 'other',
    typeName: typeof categoryId === 'string' ? (CATEGORY_NAMES[categoryId] ?? categoryId) : '',
    characters: Array.isArray(item.characterIds) && item.characterIds.length > 0
      ? item.characterIds
      : typeof item.characterId === 'string' ? [item.characterId] : [],
    preview,
    large,
    description: typeof item.description === 'string' ? item.description : '',
    // 吐槽（作者配的内心话）以前没进索引，情绪词大半只在这里
    commentary: typeof item.commentary === 'string' ? item.commentary : '',
    author: typeof item.attribution?.name === 'string' && item.attribution.name.length > 0
      ? item.attribution.name
      : typeof item.author?.name === 'string' ? item.author.name : '',
  }
}

/** 一条老形状作品（2026-12 之前的 archive-data.json）→ 索引条目；没图返回 null。 */
function fromLegacy(work) {
  const preview = absolute(work?.i)
  if (preview.length === 0) return null
  return {
    id: work.id ?? work.slug ?? preview,
    name: typeof work.n === 'string' && work.n.length > 0 ? work.n : '（无名）',
    tags: Array.isArray(work.tg) ? work.tg : [],
    type: work.k?.[0] ?? 'other',
    typeName: typeof work.ts === 'string' ? work.ts : '',
    characters: Array.isArray(work.cids) ? work.cids : work.cid ? [work.cid] : [],
    preview,
    large: absolute(work.l) || preview,
    description: typeof work.d === 'string' ? work.d : '',
    commentary: typeof work.cm === 'string' ? work.cm : '',
    author: typeof work.a === 'string' ? work.a : '',
  }
}

/**
 * 只留下需要的字段，顺手把相对路径补成绝对 URL。
 * 同时认两种形状：OpenAPI v1 的 `{ items: [...] }`（有 image.thumbnailUrl）
 * 和老 archive-data.json 的 `{ works: [...] }`（有 i/l）。站点换 API 后老缓存还能直接用。
 */
export function buildIndex(archive) {
  const raw = Array.isArray(archive?.items) ? archive.items : Array.isArray(archive?.works) ? archive.works : []
  const isOpenApi = Array.isArray(archive?.items)
  const works = []
  for (const item of raw) {
    const work = isOpenApi ? fromOpenApi(item) : fromLegacy(item)
    if (work !== null) works.push(work)
  }
  return { works, total: works.length }
}

// ---------------------------------------------------------------- 梗鲸 --

/** 梗鲸（aigengtu.com）的索引指针；拿到 v 再拉对应版本的全量 JSON。 */
export const GENGJING_POINTER_URL = 'https://img.aigengtu.com/index/current.json'
export function gengjingDataUrl(revision) {
  return `https://img.aigengtu.com/index/${encodeURIComponent(revision)}.json`
}

const GENGJING_CATEGORY_CHARACTERS = {
  DeepSeek娘: 'deepseek',
  GPT娘: 'gpt',
  Claude娘: 'claude',
  Gemini娘: 'gemini',
  Kimi娘: 'kimi',
  通义千问娘: 'qwen',
  智谱清言娘: 'zhipu',
  Grok娘: 'grok',
  Stepfun娘: 'stepfun',
  MiMo娘: 'mimo',
  豆大妈: 'doubao',
  AI娘化: 'ai',
}

const GENGJING_TYPE_IDS = {
  梗图: 'meme',
  插画: 'illustration',
  设定图: 'setting',
  漫画: 'comic',
  立绘: 'standing',
  其他: 'other',
}

/** 一条梗鲸图（gallery[分类].images[]）→ 索引条目；字段对齐蓝色大肥鱼的形状。 */
function fromGengjing(categoryKey, group, image) {
  const preview = absolute(image?.preview)
  if (preview.length === 0) return null
  const large = absolute(image?.original) || preview
  const category =
    typeof image?.category === 'string' && image.category.length > 0
      ? image.category
      : typeof group?.name === 'string' && group.name.length > 0
        ? group.name
        : categoryKey
  const typeName = typeof image?.type === 'string' ? image.type : ''
  const type = GENGJING_TYPE_IDS[typeName] ?? 'other'
  const story = image?.story !== null && typeof image?.story === 'object' ? image.story : {}
  const name = (
    typeof image?.name === 'string' && image.name.trim().length > 0
      ? image.name
      : typeof image?.alt === 'string' && image.alt.trim().length > 0
        ? image.alt
        : '（无名）'
  ).trim()
  const description =
    typeof story.zh === 'string' ? story.zh : typeof image?.description === 'string' ? image.description : ''
  const commentary = typeof story.origin === 'string' ? story.origin : ''
  const character = GENGJING_CATEGORY_CHARACTERS[category]
  const tags = [category, typeName].filter((value) => typeof value === 'string' && value.length > 0)
  return {
    id: `gj_${createHash('sha1').update(`${category}\u0000${large}`).digest('hex').slice(0, 16)}`,
    name,
    tags,
    type,
    typeName: typeName.length > 0 ? typeName : '其他',
    characters: typeof character === 'string' ? [character] : [],
    preview,
    large,
    description,
    commentary,
    author: typeof story.contributor === 'string' ? story.contributor : '',
  }
}

/** 梗鲸全量作品（{ gallery: { 分类: { images: [...] } } }）→ 索引。 */
export function buildGengjingIndex(data) {
  const works = []
  const gallery = data?.gallery !== null && typeof data?.gallery === 'object' ? data.gallery : {}
  for (const [categoryKey, group] of Object.entries(gallery)) {
    const images = Array.isArray(group?.images) ? group.images : []
    for (const image of images) {
      const work = fromGengjing(categoryKey, group, image)
      if (work !== null) works.push(work)
    }
  }
  return { works, total: works.length }
}

/** 多来源合并：id 加来源前缀（避免两个库撞 id，也让去重记录跨来源稳定）。 */
export function mergeIndexes(parts) {
  const works = []
  for (const part of parts) {
    const label = stickerSourceLabel(part.id)
    for (const work of part.index.works) {
      works.push({ ...work, id: `${part.id}:${String(work.id)}`, source: part.id, sourceName: label })
    }
  }
  return { works, total: works.length }
}

/** 一段文字切 token：中文二字词（四字以内整段也留一份）+ 拉丁词。 */
export function textTokens(text) {
  const out = []
  for (const match of text.matchAll(CJK_RUN)) {
    const run = match[0]
    if (run.length === 1) continue
    if (run.length <= 4) out.push(run)
    for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2))
  }
  for (const match of text.matchAll(LATIN_RUN)) out.push(match[0])
  return out
}

/**
 * 建词表：每条图的标签 / 标题 / 描述 / 吐槽各切一份 token，再统计全库文档频次。
 * 频次是 IDF 的来源——「女仆装」出现 287 次不值钱，「傲娇」16 次才值钱。
 */
export function buildTerms(index) {
  const docs = []
  const df = new Map()
  for (const work of index.works) {
    const name = work.name.toLowerCase()
    const desc = (work.description ?? '').toLowerCase()
    const commentary = (work.commentary ?? '').toLowerCase()
    const tags = work.tags.map((tag) => tag.toLowerCase())
    docs.push({ work, tags, tagSet: new Set(tags), name, desc, commentary })
    const seen = new Set([...tags, ...textTokens(name), ...textTokens(desc), ...textTokens(commentary)])
    // 单字也要有频次，否则「累」这种词 df=0，IDF 会高到压掉所有二字词
    for (const char of `${name}${desc}${commentary}${tags.join('')}`.matchAll(CJK_RUN)) {
      for (const unit of new Set(char[0])) seen.add(unit)
    }
    for (const token of seen) df.set(token, (df.get(token) ?? 0) + 1)
  }
  return { docs, df, total: docs.length }
}

/** 词越稀有分越高；全库没出现过的词不会命中任何文档，给多少都无所谓。 */
export function idfOf(terms, token) {
  return Math.log(1 + terms.total / (1 + (terms.df.get(token) ?? 0)))
}

function termsOf(index) {
  if (index.terms === undefined) index.terms = buildTerms(index)
  return index.terms
}

// ------------------------------------------------------------------ 查询 --

/** 场景串切 token：整段、二字词、情绪单字、拉丁词都留，去重后封顶 48 个。 */
export function queryTokens(scene) {
  const out = new Set()
  const parts = scene
    .toLowerCase()
    .split(/[\s,，、。;；:：!！?？~～…·()（）[\]【】"'“”‘’/\\|+\-—]+/u)
    .filter((part) => part.length > 0)
  for (const part of parts) {
    if (part.length >= 2) out.add(part)
    else if (SINGLE_MOOD.has(part)) out.add(part)
    for (const token of textTokens(part)) out.add(token)
  }
  return [...out].slice(0, MAX_QUERY_TOKENS)
}

function synonymsOf(scene) {
  const out = new Set()
  for (const [word, terms] of Object.entries(SYNONYMS)) {
    if (scene.includes(word)) for (const term of terms) out.add(term)
  }
  return [...out]
}

/** 单个 token 在一条图上值多少：标签精确 > 标签包含 > 标题 > 描述 > 吐槽。 */
function fieldScore(doc, token) {
  let score = 0
  if (doc.tagSet.has(token)) score += 1
  else if (doc.tags.some((tag) => tag.includes(token) || token.includes(tag))) score += 0.5
  if (doc.name.includes(token)) score += 0.6
  if (doc.desc.includes(token)) score += 0.4
  if (doc.commentary.includes(token)) score += 0.25
  return score
}

function scoreDoc(terms, doc, tokens, synonyms) {
  let total = 0
  for (const token of tokens) {
    const field = fieldScore(doc, token)
    if (field > 0) total += idfOf(terms, token) * field
  }
  // 同义词只算半个 token 的分量，别把精确命中压掉
  for (const synonym of synonyms) {
    const field = fieldScore(doc, synonym)
    if (field > 0) total += idfOf(terms, synonym) * field * 0.55
  }
  return total
}

/** 刚发过就压下去：前 12 个归零，36 个以内留一点余温，更早的不管。 */
function recencyFactor(id, recent) {
  const age = recent.indexOf(id)
  if (age === -1) return 1
  if (age < RECENT_HARD) return 0
  if (age < RECENT_SOFT) return 0.2
  return 0.6
}

/** 按权重不放回抽样；权重全 0 时返回空，交给调用方放宽条件。 */
function sample(candidates, count, rng) {
  const pool = candidates.filter((candidate) => candidate.weight > 0)
  const out = []
  while (out.length < count && pool.length > 0) {
    let total = 0
    for (const candidate of pool) total += candidate.weight
    let point = rng() * total
    let index = 0
    for (; index < pool.length - 1; index++) {
      point -= pool[index].weight
      if (point <= 0) break
    }
    out.push(pool[index].doc)
    pool.splice(index, 1)
  }
  return out
}

/** 同名的不给两张：同一张图的不同版本挤在一起没意义。 */
function dedupeByName(docs) {
  const seen = new Set()
  const out = []
  for (const doc of docs) {
    const key = doc.work.name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(doc)
  }
  return out
}

function present(work) {
  return {
    id: work.id,
    name: work.name,
    tags: work.tags,
    typeName: work.typeName,
    preview: work.preview,
    large: work.large,
    // 名字里可能有 ] 或 )，会把 markdown 拆坏
    markdown: `![${work.name.replace(/[[\]]/g, ' ').trim()}](${work.preview})`,
    description: work.description.slice(0, 160),
  }
}

/** 随机模式：先排掉刚发过的，不够再拿它们凑，绝不返回空。 */
function pickRandom(docs, count, recent, rng) {
  const weighted = docs.map((doc) => ({ doc, weight: recencyFactor(doc.work.id, recent) }))
  const picked = sample(weighted, count, rng)
  if (picked.length >= count) return picked
  const rest = weighted.filter((candidate) => candidate.weight <= 0)
  return picked.concat(
    sample(
      rest.map((candidate) => ({ doc: candidate.doc, weight: 0.05 })),
      count - picked.length,
      rng,
    ),
  )
}

/**
 * 按场景/心情找图。查不到好匹配就退回随机（matched: false 告诉模型别硬说贴合）。
 *
 * @param {{ works: object[], total: number }} index
 * @param {{
 *   scene?: string, count?: number, character?: string, type?: string, random?: boolean,
 *   recent?: string[], rng?: () => number,
 * }} [options]
 */
export function searchStickers(index, options = {}) {
  const count = Math.min(8, Math.max(1, Number.isFinite(options.count) ? Math.trunc(options.count) : 3))
  const scene = String(options.scene ?? '').trim()
  const character = String(options.character ?? 'deepseek').trim().toLowerCase()
  const recent = Array.isArray(options.recent) ? options.recent : []
  const rng = typeof options.rng === 'function' ? options.rng : Math.random

  let pool = index.works
  if (character !== 'any') pool = pool.filter((work) => work.characters.includes(character))
  if (typeof options.type === 'string' && STICKER_TYPES.includes(options.type)) {
    pool = pool.filter((work) => work.type === options.type)
  }
  if (pool.length === 0) return { matched: false, total: 0, scene, stickers: [] }

  const terms = termsOf(index)
  const byWork = new Map(terms.docs.map((doc) => [doc.work, doc]))
  const docs = pool.map((work) => byWork.get(work) ?? { work, tags: [], tagSet: new Set(), name: '', desc: '', commentary: '' })

  if (options.random === true || scene.length === 0) {
    const picked = pickRandom(docs, count, recent, rng)
    return { matched: true, total: pool.length, scene, stickers: dedupeByName(picked).slice(0, count).map((doc) => present(doc.work)) }
  }

  const tokens = queryTokens(scene)
  const synonyms = synonymsOf(scene)
  const ranked = docs
    .map((doc) => ({ doc, score: scoreDoc(terms, doc, tokens, synonyms) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)

  if (ranked.length === 0) {
    const picked = pickRandom(docs, count, recent, rng)
    return { matched: false, total: pool.length, scene, stickers: dedupeByName(picked).slice(0, count).map((doc) => present(doc.work)) }
  }

  // 只在「跟最佳答案差不多好」的那一档里抽：门槛卡住噪音，抽签负责不重复。
  const best = ranked[0].score
  const threshold = Math.max(0.8, best * 0.35)
  const candidates = ranked
    .filter((entry) => entry.score >= threshold)
    .map((entry) => ({
      doc: entry.doc,
      weight: Math.pow(entry.score, 0.8) * recencyFactor(entry.doc.work.id, recent),
    }))

  let picked = sample(candidates, count, rng)
  if (picked.length === 0) {
    // 刚发过的把这一档全占了（窄场景常见）：放宽去重，别再给空结果
    picked = sample(
      ranked.slice(0, Math.max(count * 4, 12)).map((entry) => ({ doc: entry.doc, weight: entry.score })),
      count,
      rng,
    )
  }

  return { matched: true, total: pool.length, scene, stickers: dedupeByName(picked).slice(0, count).map((doc) => present(doc.work)) }
}

// ------------------------------------------------------------------ 缓存 --

const states = new Map()
/** 后台校验和阻塞下载必须分开：后台那条 304 时没有新 state，阻塞调用等它会等出空结果。 */
const bgInflight = new Map()
const loadInflight = new Map()
const mergedCache = new Map()

function stateKey(memHome, sourceId) {
  return `${memHome}\u0000${sourceId}`
}

function freshState(memHome, sourceId, index, meta, now) {
  return {
    memHome,
    sourceId,
    index,
    fetchedAt: meta?.fetchedAt ?? now,
    etag: meta?.etag ?? null,
    lastModified: meta?.lastModified ?? null,
    revision: meta?.revision ?? null,
    refreshing: false,
  }
}

async function readIndexFile(memHome, sourceId) {
  try {
    const raw = JSON.parse(await readFile(indexFile(memHome, sourceId), 'utf8'))
    if (raw?.v !== INDEX_VERSION || !Array.isArray(raw.works) || raw.works.length === 0) return null
    return {
      index: { works: raw.works, total: raw.works.length },
      fetchedAt: Number(raw.fetchedAt) || 0,
      etag: raw.etag ?? null,
      lastModified: raw.lastModified ?? null,
      revision: typeof raw.revision === 'string' ? raw.revision : null,
    }
  } catch {
    return null
  }
}

async function writeIndexFile(memHome, sourceId, payload) {
  const file = indexFile(memHome, sourceId)
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${String(process.pid)}.tmp`
  await writeFile(tmp, JSON.stringify({ v: INDEX_VERSION, ...payload }), 'utf8')
  await rename(tmp, file)
}

/** 老位置（DSH_HOME/cache）还有一份原始 archive 的话，直接收编，省一次全量下载。 */
async function adoptLegacy(memHome) {
  try {
    const raw = await readFile(legacyArchiveFile(), 'utf8')
    const index = buildIndex(JSON.parse(raw))
    if (index.total === 0) return null
    const now = Date.now()
    await writeIndexFile(memHome, 'bluefish', { etag: null, lastModified: null, revision: null, fetchedAt: now, works: index.works })
    return freshState(memHome, 'bluefish', index, { fetchedAt: now }, now)
  } catch {
    return null
  }
}

/**
 * 廉价探针：index.json 只有 revision + 计数（约 1 KB）。
 * revision 没变就说明全量没动，连 9.9 MB 的条件请求都不必发。
 * 探针本身失败不当致命错误——直接去拉全量，让下游按 304/200 处理。
 */
async function currentRevision({ fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(INDEX_URL, {
      headers: { 'accept-encoding': 'identity', 'user-agent': 'dsh-whalechan-herself' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const body = Buffer.from(await res.arrayBuffer())
    if (body.length > MAX_BODY) return null
    const parsed = JSON.parse(body.toString('utf8'))
    return typeof parsed?.revision === 'string' && parsed.revision.length > 0 ? parsed.revision : null
  } catch {
    return null
  }
}

/** 梗鲸的指针（约几十字节）：v 没变就不拉 3.7 MB 的全量。 */
async function currentGengjingRevision({ fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(GENGJING_POINTER_URL, {
      headers: { 'accept-encoding': 'identity', 'user-agent': 'dsh-whalechan-herself' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const body = Buffer.from(await res.arrayBuffer())
    if (body.length > MAX_BODY) return null
    const parsed = JSON.parse(body.toString('utf8'))
    return typeof parsed?.v === 'string' && parsed.v.length > 0 ? parsed.v : null
  } catch {
    return null
  }
}

/** 一次条件请求：没变就 304（几百字节），变了才把全量作品收下来。 */
async function requestArchive({ etag, lastModified, fetchImpl = fetch }) {
  const headers = { 'accept-encoding': 'identity', 'user-agent': 'dsh-whalechan-herself' }
  if (typeof etag === 'string' && etag.length > 0) headers['if-none-match'] = etag
  if (typeof lastModified === 'string' && lastModified.length > 0) headers['if-modified-since'] = lastModified

  const res = await fetchImpl(WORKS_URL, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (res.status === 304) return { unchanged: true }
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const body = Buffer.from(await res.arrayBuffer())
  if (body.length < MIN_BODY) throw new Error(`body too small (${body.length} bytes)`)
  if (body.length > MAX_BODY) throw new Error(`body too large (${body.length} bytes)`)
  return {
    unchanged: false,
    body,
    etag: res.headers?.get?.('etag') ?? null,
    lastModified: res.headers?.get?.('last-modified') ?? null,
  }
}

async function download(options) {
  let last
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await requestArchive(options)
    } catch (error) {
      last = error
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
    }
  }
  throw last
}

/** 梗鲸：先问指针要 v，没变直接判 unchanged；变了才拉内容寻址的全量。 */
async function downloadGengjing({ revision = null, fetchImpl = fetch } = {}) {
  let last
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const latest = await currentGengjingRevision({ fetchImpl })
      if (latest === null) throw new Error('index pointer unavailable')
      if (latest === revision) return { unchanged: true }
      const res = await fetchImpl(gengjingDataUrl(latest), {
        headers: { 'accept-encoding': 'identity', 'user-agent': 'dsh-whalechan-herself' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const body = Buffer.from(await res.arrayBuffer())
      if (body.length < MIN_BODY) throw new Error(`body too small (${body.length} bytes)`)
      if (body.length > MAX_BODY) throw new Error(`body too large (${body.length} bytes)`)
      return { unchanged: false, body, revision: latest }
    } catch (error) {
      last = error
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 500 * attempt))
    }
  }
  throw last
}

/**
 * 真去拉一次：没变就什么都不写，变了才重建索引落盘。
 *
 * @returns {Promise<{ unchanged: boolean, state?: object }>}
 */
async function refresh(sourceId, memHome, { etag = null, lastModified = null, revision = null, fetchImpl, now = Date.now() } = {}) {
  if (sourceId === 'gengjing') {
    const result = await downloadGengjing({ revision, fetchImpl })
    if (result.unchanged) return { unchanged: true }
    const index = buildGengjingIndex(JSON.parse(result.body.toString('utf8')))
    if (index.total === 0) throw new Error('索引里没有可用作品')
    await writeIndexFile(memHome, sourceId, {
      etag: null,
      lastModified: null,
      revision: result.revision,
      fetchedAt: now,
      works: index.works,
    })
    return {
      unchanged: false,
      state: freshState(memHome, sourceId, index, { fetchedAt: now, revision: result.revision }, now),
    }
  }

  const latest = await currentRevision({ fetchImpl })
  if (latest !== null && latest === revision) return { unchanged: true }

  const result = await download({ etag, lastModified, fetchImpl })
  if (result.unchanged) return { unchanged: true }
  const index = buildIndex(JSON.parse(result.body.toString('utf8')))
  await writeIndexFile(memHome, sourceId, {
    etag: result.etag,
    lastModified: result.lastModified,
    revision: latest,
    fetchedAt: now,
    works: index.works,
  })
  return {
    unchanged: false,
    state: freshState(
      memHome,
      sourceId,
      index,
      { fetchedAt: now, etag: result.etag, lastModified: result.lastModified, revision: latest },
      now,
    ),
  }
}

/** 后台换新：失败就继续用旧的，不吵人。 */
function refreshInBackground(sourceId, memHome, options) {
  const key = stateKey(memHome, sourceId)
  if (bgInflight.has(key)) return
  const previous = states.get(key) ?? null
  if (previous !== null) {
    if (previous.refreshing) return
    previous.refreshing = true
  }
  const task = refresh(sourceId, memHome, {
    etag: previous?.etag ?? null,
    lastModified: previous?.lastModified ?? null,
    revision: previous?.revision ?? null,
    fetchImpl: options.fetchImpl,
  })
    .then((result) => {
      if (result.unchanged) {
        if (previous !== null) previous.fetchedAt = Date.now()
        return
      }
      states.set(key, result.state)
    })
    .catch(() => {
      // 站点又握手失败了：旧索引还能用，等下一个 TTL 再说
    })
    .finally(() => {
      if (previous !== null) previous.refreshing = false
      if (bgInflight.get(key) === task) bgInflight.delete(key)
    })
  bgInflight.set(key, task)
}

/**
 * 读取单个来源的索引：内存 → 本地缓存（立刻返回，过期就后台换新）→ 真下载（只在这一步阻塞）。
 *
 * @param {'bluefish'|'gengjing'} sourceId
 * @param {{ memHome?: string, refresh?: boolean, background?: boolean, fetchImpl?: typeof fetch, now?: number }} [options]
 *   background=true 时永不阻塞下载（定时校验用），没缓存就返回 null。
 */
async function loadSourceArchive(sourceId, options = {}) {
  const memHome = typeof options.memHome === 'string' && options.memHome.length > 0 ? options.memHome : defaultMemeHome()
  const now = options.now ?? Date.now()
  const key = stateKey(memHome, sourceId)
  const current = states.get(key) ?? null

  if (options.refresh !== true && current !== null) {
    if (now - current.fetchedAt >= TTL_MS) refreshInBackground(sourceId, memHome, options)
    return current.index
  }

  if (options.refresh !== true) {
    const cached = await readIndexFile(memHome, sourceId)
    if (cached !== null) {
      const next = freshState(memHome, sourceId, cached.index, cached, now)
      states.set(key, next)
      if (now - cached.fetchedAt >= TTL_MS) refreshInBackground(sourceId, memHome, options)
      return next.index
    }
    if (sourceId === 'bluefish') {
      const adopted = await adoptLegacy(memHome)
      if (adopted !== null) {
        states.set(key, adopted)
        refreshInBackground(sourceId, memHome, options)
        return adopted.index
      }
    }
  }

  if (options.background === true) return null

  // 同一个 memHome + 来源只跑一次下载，并发调用共享结果
  let entry = loadInflight.get(key)
  if (entry === undefined) {
    const created = { promise: null }
    entry = created
    loadInflight.set(key, created)
    created.promise = (async () => {
      // 带上磁盘上那份的条件请求头 + revision：refresh 才能先拿小探针挡掉全量。
      const seed = await readIndexFile(memHome, sourceId)
      const result = await refresh(sourceId, memHome, {
        etag: seed?.etag ?? null,
        lastModified: seed?.lastModified ?? null,
        revision: seed?.revision ?? null,
        fetchImpl: options.fetchImpl,
        now,
      })
      if (result.state !== undefined) {
        states.set(key, result.state)
        return result.state
      }
      // 304：磁盘上那份就是最新的
      const cached = await readIndexFile(memHome, sourceId)
      if (cached !== null) {
        const next = freshState(memHome, sourceId, cached.index, cached, now)
        states.set(key, next)
        return next
      }
      const where = sourceId === 'gengjing' ? GENGJING_POINTER_URL : WORKS_URL
      throw new Error(`表情包索引不可用（服务端说没变，本地却没有缓存）：${where}`)
    })()
      .catch(async (error) => {
        const cached = await readIndexFile(memHome, sourceId)
        if (cached !== null) {
          const next = freshState(memHome, sourceId, cached.index, cached, now)
          states.set(key, next)
          return next
        }
        const where = sourceId === 'gengjing' ? GENGJING_POINTER_URL : WORKS_URL
        throw new Error(`表情包索引下载失败（${error.message}），本地也没有缓存：${where}`)
      })
      .finally(() => {
        if (loadInflight.get(key) === created) loadInflight.delete(key)
      })
  }
  const loaded = await entry.promise
  if (loaded === null || loaded.index === null) throw new Error(`表情包索引不可用：${sourceId}`)
  return loaded.index
}

function mergedFor(memHome, sources, parts) {
  const key = stateKey(memHome, sources.join(','))
  const previous = mergedCache.get(key)
  if (
    previous !== undefined &&
    previous.parts.length === parts.length &&
    previous.parts.every((part, index) => part.id === parts[index].id && part.index === parts[index].index)
  ) {
    return previous.index
  }
  const index = mergeIndexes(parts)
  if (mergedCache.size > 8) mergedCache.clear()
  mergedCache.set(key, { parts, index })
  return index
}

/**
 * 读取启用中的来源并按配置合并：单来源失败不影响其它来源。
 *
 * @param {{ memHome?: string, sources?: string[], refresh?: boolean, background?: boolean, fetchImpl?: typeof fetch, now?: number }} [options]
 */
export async function loadArchive(options = {}) {
  const memHome = typeof options.memHome === 'string' && options.memHome.length > 0 ? options.memHome : defaultMemeHome()
  const sources =
    options.sources === undefined
      ? [...DEFAULT_STICKER_SOURCES]
      : (normalizeStickerSources(options.sources) ?? [...DEFAULT_STICKER_SOURCES])
  if (sources.length === 0) {
    if (options.background === true) return null
    throw new Error('没有启用任何表情包来源，请在左侧栏「🐟鲸鱼娘 → 设置」勾选至少一个来源')
  }

  if (sources.length === 1) {
    const index = await loadSourceArchive(sources[0], { ...options, memHome })
    if (index === null) return null
    return mergedFor(memHome, sources, [{ id: sources[0], index }])
  }

  const budget = options.sourceWaitMs ?? MULTI_SOURCE_WAIT_MS
  const settled = await Promise.all(
    sources.map(async (id) => {
      const task = loadSourceArchive(id, { ...options, memHome }).then((index) => ({ id, index }))
      if (options.background === true) {
        try {
          return await task
        } catch (error) {
          return { id, index: null, error }
        }
      }
      // 慢来源不阻塞其它来源：超时后它继续在后台下载，下次调用直接吃缓存。
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), budget)
        timer.unref?.()
      })
      const outcome = await Promise.race([
        task.then((value) => ({ value }), (error) => ({ error })),
        timeout,
      ])
      clearTimeout(timer)
      if (outcome.timedOut === true) return { id, index: null, error: new Error(`加载超时（>${String(budget)}ms），后台继续`) }
      if (outcome.error !== undefined) return { id, index: null, error: outcome.error }
      return outcome.value
    }),
  )
  const parts = []
  let firstError = null
  for (const result of settled) {
    if (result.index !== null) parts.push(result)
    else if (firstError === null && result.error !== null) firstError = result.error
  }
  if (parts.length === 0) {
    if (options.background === true) return null
    throw firstError ?? new Error('表情包索引不可用')
  }
  return mergedFor(memHome, parts.map((part) => part.id), parts)
}

// ------------------------------------------------------------ 最近发过的 --

let usedChain = Promise.resolve()

/** 最近发过的 id，新的在前。坏文件当空表——去重是锦上添花，不该炸掉工具。 */
export async function loadUsed(memHome) {
  try {
    const raw = JSON.parse(await readFile(usedFile(memHome), 'utf8'))
    if (!Array.isArray(raw?.ids)) return []
    return raw.ids.filter((id) => typeof id === 'string').slice(0, USED_KEEP)
  } catch {
    return []
  }
}

/** 记一批新发出去的 id（串行写，避免并发调用互相覆盖）。 */
export function recordUsed(memHome, ids) {
  const list = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && id.length > 0)
  if (list.length === 0) return usedChain
  usedChain = usedChain
    .then(async () => {
      const current = await loadUsed(memHome)
      const next = [...new Set([...list, ...current])].slice(0, USED_KEEP)
      const file = usedFile(memHome)
      await mkdir(dirname(file), { recursive: true })
      const tmp = `${file}.${String(process.pid)}.tmp`
      await writeFile(tmp, `${JSON.stringify({ v: 1, ids: next })}\n`, 'utf8')
      await rename(tmp, file)
      return next
    })
    .catch(() => [])
  return usedChain
}
