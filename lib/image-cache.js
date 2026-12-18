/**
 * 表情包图片本地缓存。
 *
 * 图片按源 URL 的 SHA-1 落到 memHome/meme/images/<hash>.<ext>，由插件自己的
 * prefix 路由（/plugins/dsh-whalechan-herself/meme/<file>）直接发给浏览器。
 * CDN 的缓存 TTL 原本只有几天且时好时坏，本地文件不过期、命中直接读盘。
 * 下载失败不影响出图：调用方保留远程 URL。
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MEME_IMAGE_ROUTE = '/plugins/dsh-whalechan-herself/meme'
export const MEME_IMAGE_PREFIX = `${MEME_IMAGE_ROUTE}/`

const FILENAME_RE = /^[0-9a-f]{40}\.(webp|png|jpg|jpeg|gif)$/
const EXT_TYPES = {
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
}
const EXT_LIST = ['webp', 'png', 'jpg', 'jpeg', 'gif']
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const FETCH_TIMEOUT_MS = 10000

export function imagesDir(memHome) {
  return join(memHome, 'meme', 'images')
}

function keyOf(url) {
  return createHash('sha1').update(url).digest('hex')
}

function extFromUrl(url) {
  try {
    const match = /\.(webp|png|jpe?g|gif)$/i.exec(new URL(url).pathname)
    return match === null ? null : match[1].toLowerCase()
  } catch {
    return null
  }
}

function extFromType(type) {
  switch (type) {
    case 'image/webp':
      return 'webp'
    case 'image/png':
      return 'png'
    case 'image/jpeg':
      return 'jpg'
    case 'image/gif':
      return 'gif'
    default:
      return null
  }
}

/** 按 URL 哈希找已经落盘的文件；扩展名可能随响应头变化，逐个试。 */
async function findCached(memHome, url) {
  const dir = imagesDir(memHome)
  const key = keyOf(url)
  const hinted = extFromUrl(url)
  const candidates = hinted === null ? EXT_LIST : [hinted, ...EXT_LIST.filter((ext) => ext !== hinted)]
  for (const ext of candidates) {
    const name = `${key}.${ext}`
    try {
      const info = await stat(join(dir, name))
      if (info.isFile() && info.size > 0) return name
    } catch {
      // 继续试下一个扩展名
    }
  }
  return null
}

const inflight = new Map()

/**
 * 确保图片在本地有一份。返回缓存文件名；失败返回 null（调用方退回远程 URL）。
 * 同一个 URL 的并发请求共享一次下载。
 */
export function cacheImage(memHome, url, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return Promise.resolve(null)
  const key = `${memHome}\u0000${url}`
  const running = inflight.get(key)
  if (running !== undefined) return running
  const task = (async () => {
    const cached = await findCached(memHome, url)
    if (cached !== null) return cached
    const res = await fetchImpl(url, {
      headers: { 'user-agent': 'dsh-whalechan-herself', accept: 'image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`)
    const type = String(res.headers?.get?.('content-type') ?? '').split(';')[0].trim().toLowerCase()
    if (!type.startsWith('image/')) throw new Error(`不是图片响应（${type || 'unknown'}）`)
    const body = Buffer.from(await res.arrayBuffer())
    if (body.length === 0) throw new Error('空图片')
    if (body.length > MAX_IMAGE_BYTES) throw new Error(`图片太大（${String(body.length)} 字节）`)
    const ext = extFromType(type) ?? extFromUrl(url) ?? 'webp'
    if (!EXT_LIST.includes(ext)) throw new Error(`不支持的图片类型（${ext}）`)
    const name = `${keyOf(url)}.${ext}`
    const dir = imagesDir(memHome)
    await mkdir(dir, { recursive: true })
    const file = join(dir, name)
    const tmp = `${file}.${String(process.pid)}.tmp`
    await writeFile(tmp, body)
    await rename(tmp, file)
    return name
  })()
    .catch(() => null)
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
  inflight.set(key, task)
  return task
}

/**
 * 把候选表情包的 markdown 换成指向本地路由的地址。
 * origin 为空（没有 webServer / 拿不到本机地址）时原样返回。
 */
export async function localizeStickers(memHome, stickers, { origin, fetchImpl, timeoutMs } = {}) {
  if (typeof origin !== 'string' || !/^https?:\/\//i.test(origin)) return stickers
  const base = origin.replace(/\/+$/, '')
  return Promise.all(
    stickers.map(async (sticker) => {
      const name = await cacheImage(memHome, sticker.preview, { fetchImpl, timeoutMs })
      if (name === null) return sticker
      const local = `${base}${MEME_IMAGE_PREFIX}${name}`
      const safeName = String(sticker.name).replace(/[[\]]/g, ' ').trim()
      return { ...sticker, preview: local, markdown: `![${safeName}](${local})` }
    }),
  )
}

/** 本地图片路由的处理函数：只认 <sha1>.<ext> 文件名，拒绝任何路径成分。 */
export async function serveCachedImage(req, res, memHome) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' })
    res.end()
    return
  }
  let pathname = '/'
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname
  } catch {
    pathname = '/'
  }
  let name = ''
  if (pathname.startsWith(MEME_IMAGE_PREFIX)) {
    name = pathname.slice(MEME_IMAGE_PREFIX.length)
  } else {
    name = pathname.replace(/^\/+/, '')
  }
  try {
    name = decodeURIComponent(name)
  } catch {
    name = ''
  }
  if (!FILENAME_RE.test(name)) {
    res.writeHead(404, { 'cache-control': 'no-store' })
    res.end()
    return
  }
  let body
  try {
    body = await readFile(join(imagesDir(memHome), name))
  } catch {
    res.writeHead(404, { 'cache-control': 'no-store' })
    res.end()
    return
  }
  const ext = name.slice(name.lastIndexOf('.') + 1)
  res.writeHead(200, {
    'content-type': EXT_TYPES[ext] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': 'public, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  })
  res.end(req.method === 'HEAD' ? undefined : body)
}
