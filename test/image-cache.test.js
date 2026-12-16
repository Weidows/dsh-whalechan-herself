import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  MEME_IMAGE_PREFIX,
  cacheImage,
  imagesDir,
  localizeStickers,
  serveCachedImage,
} from '../lib/image-cache.js'

const IMG_URL = 'https://img.example.test/thumbs/aa/aa.webp'
const IMG_BYTES = Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])

function imageFetch(calls = []) {
  return async (url) => {
    calls.push(url)
    return {
      ok: true,
      status: 200,
      headers: { get: (key) => (key === 'content-type' ? 'image/webp' : null) },
      arrayBuffer: async () => IMG_BYTES,
    }
  }
}

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: undefined,
    headersSent: false,
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(payload) {
      this.body = payload
    },
  }
}

test('cacheImage 落盘一次，之后命中本地不再请求网络', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-img-'))
  const calls = []
  const first = await cacheImage(memHome, IMG_URL, { fetchImpl: imageFetch(calls) })
  assert.match(first, /^[0-9a-f]{40}\.webp$/)
  assert.equal(calls.length, 1)
  assert.deepEqual(await readFile(join(imagesDir(memHome), first)), IMG_BYTES)

  const boom = async () => {
    throw new Error('不该再请求网络')
  }
  const second = await cacheImage(memHome, IMG_URL, { fetchImpl: boom })
  assert.equal(second, first)
  assert.deepEqual(await readdir(imagesDir(memHome)), [first])
})

test('cacheImage 失败返回 null；坏响应不落盘', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-img-bad-'))
  const html = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/html' },
    arrayBuffer: async () => Buffer.from('<html></html>'),
  })
  assert.equal(await cacheImage(memHome, IMG_URL, { fetchImpl: html }), null)
  assert.equal(await cacheImage(memHome, IMG_URL, { fetchImpl: async () => { throw new Error('offline') } }), null)
  assert.equal(await cacheImage(memHome, 'ftp://x/a.webp', { fetchImpl: imageFetch() }), null)
})

test('localizeStickers 把 markdown 指到本地路由；失败保留远程链接', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-img-local-'))
  const sticker = { id: 'x', name: '图 [1]', tags: [], preview: IMG_URL, large: IMG_URL, markdown: `![图  1](${IMG_URL})` }
  const [local] = await localizeStickers(memHome, [sticker], {
    origin: 'http://127.0.0.1:3080/',
    fetchImpl: imageFetch(),
  })
  assert.match(local.markdown, new RegExp(`^!\\[图  1\\]\\(http://127\\.0\\.0\\.1:3080${MEME_IMAGE_PREFIX.replace(/\//g, '\\/')}[0-9a-f]{40}\\.webp\\)$`))
  assert.ok(local.preview.startsWith(`http://127.0.0.1:3080${MEME_IMAGE_PREFIX}`))

  const other = {
    ...sticker,
    preview: 'https://img.example.test/other.webp',
    markdown: '![图  1](https://img.example.test/other.webp)',
  }
  const [fallback] = await localizeStickers(memHome, [other], {
    origin: 'http://127.0.0.1:3080',
    fetchImpl: async () => { throw new Error('offline') },
  })
  assert.equal(fallback.markdown, other.markdown)
  const [noOrigin] = await localizeStickers(memHome, [sticker], { origin: '' })
  assert.equal(noOrigin, sticker)
})

test('本地图片路由：按文件名发字节，拒绝穿越/缺失/非 GET', async () => {
  const memHome = await mkdtemp(join(tmpdir(), 'whalechan-img-route-'))
  const name = await cacheImage(memHome, IMG_URL, { fetchImpl: imageFetch() })

  const ok = fakeRes()
  await serveCachedImage({ method: 'GET', url: `${MEME_IMAGE_PREFIX}${name}` }, ok, memHome)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['content-type'], 'image/webp')
  assert.equal(ok.headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.deepEqual(ok.body, IMG_BYTES)

  // 前缀被宿主剥掉时也能认
  const stripped = fakeRes()
  await serveCachedImage({ method: 'GET', url: `/${name}` }, stripped, memHome)
  assert.equal(stripped.status, 200)

  const head = fakeRes()
  await serveCachedImage({ method: 'HEAD', url: `${MEME_IMAGE_PREFIX}${name}` }, head, memHome)
  assert.equal(head.status, 200)
  assert.equal(head.body, undefined)

  for (const bad of ['../../secret.webp', 'abc.webp', `${name}.tmp`]) {
    const denied = fakeRes()
    await serveCachedImage({ method: 'GET', url: `${MEME_IMAGE_PREFIX}${bad}` }, denied, memHome)
    assert.equal(denied.status, 404, bad)
  }

  const missing = fakeRes()
  await serveCachedImage({ method: 'GET', url: `${MEME_IMAGE_PREFIX}${'a'.repeat(40)}.webp` }, missing, memHome)
  assert.equal(missing.status, 404)

  const post = fakeRes()
  await serveCachedImage({ method: 'POST', url: `${MEME_IMAGE_PREFIX}${name}` }, post, memHome)
  assert.equal(post.status, 405)
})
