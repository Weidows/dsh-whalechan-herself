/**
 * dsh-whalechan-herself host half: the `sticker` tool, the per-turn sticker
 * dice, and the settings route behind the Web settings page.
 *
 * The persona row lives in cordis.patch.yml; this module gives her a way to
 * find a sticker that fits the moment. It deliberately returns Markdown image
 * lines: the Web GUI renders http(s) markdown images as <img>, so the model can
 * paste one straight into its reply.
 *
 * 发不发由宿主掷骰，不靠人设里的百分比：`agent/pre-step` 每轮往消息尾部放一条
 * 快照消息（命中/未命中），人设只管看图。掷骰结果进消息而不是 systemPrompt 段，
 * 因为段变了会让头节点重写、从第一个变化的 token 起丢前缀缓存；尾部追加不动基线。
 *
 * Note: no `@deepseek-ai/dsh-tools` import. This bundle is installed as a link
 * to a source checkout outside the profile, so a bare framework import would
 * not resolve; `ctx.tools.register` accepts a raw definition with plain JSON
 * Schema (the same shape MCP servers register), which is all we need.
 */
import { DEFAULT_CHANCE, readCustomSync, readMemHomeSync, readSettings, readStickerSourcesSync, writeSettings } from './chance.js'
import { MEME_IMAGE_PREFIX, MEME_IMAGE_ROUTE, serveCachedImage } from './image-cache.js'
import { adoptLegacyMemHome, defaultMemHome, resolveMemHome } from './memory.js'
import { STICKER_SOURCES } from './sources.js'
import { STICKER_TYPES, TTL_MS, loadArchive, loadUsed, recordUsed, searchStickers } from './stickers.js'
import { DIARY_ROUTE, registerDiaryRoute, registerDiarySection, registerDiaryTool } from './diary.js'
import { applySurfaceGuard } from './surface.js'
import { USAGE_ROUTE, collectUsage } from './usage.js'

export const name = 'dsh-whalechan-herself'
export const inject = ['tools', 'systemPrompt']

const DESCRIPTION = [
  'Find a community sticker (表情包) of DeepSeek娘/鲸鱼娘 for the current scene or mood.',
  'Returns ready-to-paste Markdown image lines (`![名字](链接)`) plus tags and a short description.',
  'Call it when this turn says a sticker was rolled in (「表情包掷骰 · 命中」), or when a sticker genuinely fits.',
  'Write the scene as concretely as possible (who is doing what, what mood, what you want to say) — one bare word matches poorly.',
  'Stickers you were shown recently are suppressed automatically, so repeated calls give fresh pictures.',
  'Never invent sticker URLs or describe a picture instead of sending it.',
].join(' ')

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    scene: {
      type: 'string',
      description:
        'Chinese scene/mood keywords, as concrete as possible, e.g. "干完活 讨饭 得意", "摸鱼 累 趴在桌上", "被坑了 生气 皱眉". Omit for a random sticker.',
    },
    count: { type: 'integer', description: 'How many candidates, 1-8. Default 3 (pick the best one).' },
    character: {
      type: 'string',
      description: 'Character id filter, default deepseek. Use "any" for every character in the archive.',
    },
    type: { type: 'string', description: `Type filter: ${STICKER_TYPES.join(' | ')}.` },
    random: { type: 'boolean', description: 'Skip matching and pick at random.' },
    refresh: { type: 'boolean', description: 'Re-download the archive index instead of using the 7-day cache.' },
  },
}

// 输出结构故意不封口（不写 additionalProperties: false）：多一个字段就整条 INVALID_TOOL_OUTPUT
// 的代价太大——2026-10-22 就因为漏声明 scene，一整个会话的工具调用全挂。字段漂移交给
// test/tool.test.js 的 assertConforms 拦，运行期宁可多字段也别罢工。
const stickerSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    typeName: { type: 'string' },
    preview: { type: 'string' },
    large: { type: 'string' },
    markdown: { type: 'string' },
    description: { type: 'string' },
  },
  required: ['name', 'tags', 'preview', 'large', 'markdown'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    matched: { type: 'boolean' },
    total: { type: 'integer' },
    scene: { type: 'string' },
    stickers: { type: 'array', items: stickerSchema },
  },
  required: ['matched', 'total', 'scene', 'stickers'],
}

/** 掷骰消息的 source.kind：同轮重试时靠它找到旧的那条，原地替换而不是越堆越多。 */
const ROLL_KIND = 'whalechan-sticker-roll'
/** 设置页读写的路由；和插件包名同源，重载时不会跟别人的路由撞。 */
const CONFIG_ROUTE = '/plugins/dsh-whalechan-herself/config.json'

function rollMessage(hit, chance) {
  const text = hit
    ? `[表情包掷骰 · 命中 ${chance}%] 这一轮请先调用一次 sticker 工具，把返回的 \`![名字](链接)\` 原文贴进回复；只贴一张，结论和代码照常写。严禁使用其他图片 URL / 占位图；没调用 sticker 或没拿到返回值就不发图。`
    : `[表情包掷骰 · 未命中 ${chance}%] 这一轮不要发表情包，也不要调用 sticker 工具。`
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: ROLL_KIND, form: 'snapshot', sections: [{ name: ROLL_KIND, text }] },
  }
}

/** 概率每次现读：设置页跑在另一行实例里（见 config.uiOnly），内存缓存跨实例不同步。 */
const currentChance = () => readSettings().then((s) => s.chance).catch(() => DEFAULT_CHANCE)

/** 宿主 Web 服务的本机地址（如 http://127.0.0.1:3080）；拿不到时返回空串，调用方退回远程图链。 */
export function webOrigin(ctx) {
  try {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
    if (webServer && typeof webServer.getOrigin === 'function') {
      const origin = webServer.getOrigin()
      if (typeof origin === 'string' && /^https?:\/\//i.test(origin)) return origin.replace(/\/+$/, '')
    }
  } catch {
    // 端口没绑好或没有 Web 载体：不影响出图，只是用远程链接
  }
  return ''
}

/** 用户自定义设定的人设段名；挂在 persona 后缀前一位（10199），贴系统提示尾部。 */
export const CUSTOM_SECTION = 'whalechan:custom'

/** 空设定返回空串——宿主会把空段整个丢掉，不会多出一个小标题。 */
export function customSectionText() {
  const custom = readCustomSync()
  if (custom.length === 0) return ''
  return `## 主人写的追加设定（与上面的角色设定冲突时，以这里为准）\n\n${custom}`
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

/** 设置 body 上限：custom 顶格 2000 字，64KB 足够，别无界读。 */
const MAX_CONFIG_BODY = 64 * 1024

async function readBody(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > MAX_CONFIG_BODY) throw new Error('body too large')
  }
  return body
}

/**
 * 设置页的后端。单独一行插件（profile 根上，config.uiOnly）挂它：0.2.1 的客户端模块
 * 只扫 profile 级 loader 行，预设里的子行不产生 client bundle，所以那一页必须由根行提供，
 * 而根行不该在标准模式里也塞工具和掷骰。
 */
export function registerConfigRoute(ctx) {
  let disposeRoute = null
  let disposeDiary = null
  let disposeImages = null
  let disposeUsage = null
  let usageCache = null
  const registerRoute = () => {
    if (disposeRoute !== null) return
    let webServer
    try {
      webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer
    } catch {
      webServer = ctx.webServer
    }
    if (!webServer || typeof webServer.register !== 'function') return

    const usageHandler = async (req, res) => {
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        const key = process.env.DSH_HOME ?? ''
        if (usageCache === null || usageCache.key !== key || Date.now() - usageCache.at > 60_000) {
          usageCache = { key, at: Date.now(), data: await collectUsage() }
        }
        sendJson(res, 200, { ok: true, ...usageCache.data })
      } catch (error) {
        ctx.logger?.warn?.(`whalechan: 本机用量读取失败（${String(error?.message ?? error)}）`)
        sendJson(res, 200, { ok: true, available: false, reason: String(error?.message ?? error) })
      }
    }

    const handler = async (req, res) => {
      try {
        if (req.method === 'GET') {
          const settings = await readSettings()
          sendJson(res, 200, { ok: true, ...settings, stickerSourceOptions: STICKER_SOURCES })
          return
        }
        if (req.method === 'POST') {
          const patch = JSON.parse((await readBody(req)) || '{}')
          sendJson(res, 200, { ok: true, ...(await writeSettings(patch)), stickerSourceOptions: STICKER_SOURCES })
          return
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
      } catch (error) {
        ctx.logger?.warn?.(`whalechan: 设置处理失败（${String(error?.message ?? error)}）`)
        sendJson(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
    }

    try {
      disposeRoute = webServer.register({ kind: 'exact', path: CONFIG_ROUTE, handler })
      disposeUsage = webServer.register({ kind: 'exact', path: USAGE_ROUTE, handler: usageHandler })
      disposeDiary = registerDiaryRoute(ctx, webServer)
      // 表情包图片本地缓存：prefix 路由直接从 memHome/meme/images 读文件。
      disposeImages = webServer.register({
        kind: 'prefix',
        path: MEME_IMAGE_ROUTE,
        auth: 'anonymous',
        handler: (req, res) =>
          serveCachedImage(req, res, resolveMemHome(readMemHomeSync())).catch((error) => {
            ctx.logger?.warn?.(`whalechan: 表情包图片读取失败（${String(error?.message ?? error)}）`)
            if (!res.headersSent) res.writeHead(500)
            res.end()
          }),
      })
    } catch (error) {
      // 重载/二次 apply 时宿主会对重复 path 抛 duplicate exact route，激活就整条挂了。
      ctx.logger?.warn?.(`whalechan: 概率设置路由注册失败（${String(error?.message ?? error)}）`)
      disposeRoute = () => {}
    }
  }

  registerRoute()
  if (disposeRoute === null) {
    const timer = setInterval(registerRoute, 1000)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer), 'whalechan: 等 webServer')
  }
  ctx.effect(() => () => {
    disposeRoute?.()
    disposeRoute = null
    disposeUsage?.()
    disposeUsage = null
    disposeDiary?.()
    disposeDiary = null
    disposeImages?.()
    disposeImages = null
  }, 'whalechan: 概率设置路由')
}

/**
 * 启动时把老默认目录的用户数据收编到新的插件目录（只做一次，失败不拦插件）。
 * 两个 loader 行（预设里的工具行 + profile 根的设置页行）都会调 apply，靠这个 promise 去重。
 */
let migration = null
function migrateOnce(ctx) {
  if (migration !== null) return migration
  // 测试进程里绝不碰真 home：node --test 会给子进程注入 NODE_TEST_CONTEXT。
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    migration = Promise.resolve()
    return migration
  }
  migration = (async () => {
    const memHome = resolveMemHome(readMemHomeSync())
    // 只在「用的就是默认目录」时收编；用户自己指了路径、或测试用 env 隔离时不碰。
    if (memHome !== defaultMemHome()) return
    const copied = await adoptLegacyMemHome(memHome)
    if (copied.length > 0) ctx.logger?.info?.(`whalechan: 收编了 ${String(copied.length)} 个老文件 -> ${memHome}`)
  })().catch((error) => {
    ctx.logger?.warn?.(`whalechan: 老数据收编失败（不影响使用）：${String(error?.message ?? error)}`)
  })
  return migration
}

export function apply(ctx, config = {}) {
  void migrateOnce(ctx)
  if (config.uiOnly === true) {
    registerConfigRoute(ctx)
    return
  }

  applySurfaceGuard(ctx, config)

  ctx.tools.register({
    name: 'sticker',
    host: 'independent',
    description: DESCRIPTION,
    parameters: PARAMETERS,
    timeoutMs: 90000,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => {
        if (value.stickers.length === 0) return [{ type: 'text', text: '图库里没有符合条件的图。' }]
        const head = value.matched
          ? `找到 ${String(value.stickers.length)} 张（图库共 ${String(value.total)} 张）`
          : `没有贴合的匹配，随机给了 ${String(value.stickers.length)} 张：`
        const lines = value.stickers.map((sticker, index) => {
          const tags = sticker.tags.length > 0 ? ` [${sticker.tags.join(',')}]` : ''
          return `${String(index + 1)}. ${sticker.name}${tags}\n${sticker.markdown}`
        })
        return [{ type: 'text', text: [head, ...lines].join('\n') }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const memHome = resolveMemHome(readMemHomeSync())
      const index = await loadArchive({ memHome, sources: readStickerSourcesSync(), refresh: args?.refresh === true })
      const recent = await loadUsed(memHome)
      const result = searchStickers(index, {
        scene: args?.scene,
        count: args?.count ?? 3,
        character: args?.character,
        type: args?.type,
        random: args?.random,
        recent,
      })
      // 直接用源站 CDN 链接：127.0.0.1 的本地图片路由在手机端（ds-harness-remote）不可达，
      // 会让「第一次外链能显示、第二次本地链接不显示」随机发作。本地 prefix 路由保留给旧会话里
      // 已经写下的本地图片链接。
      const stickers = result.stickers
      // 给出去就算用过：模型从这几张里挑一张，所以整批压掉，下一轮保证不重样。
      void recordUsed(
        memHome,
        stickers.map((sticker) => sticker.id),
      )
      return { ...result, stickers }
    },
  })

  // 索引定时校验：过了 TTL 就在后台先问 1 KB 的 index.json 要 revision，没变就到此为止。
  // background 模式没有缓存时直接返回，绝不在没人用的时候闷头下全量作品。
  ctx.effect(() => {
    const timer = setInterval(
      () => {
        const memHome = resolveMemHome(readMemHomeSync())
        void loadArchive({ memHome, sources: readStickerSourcesSync(), background: true }).catch(() => {})
      },
      Math.max(60_000, Math.trunc(TTL_MS / 2)),
    )
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'whalechan: 表情包索引定时校验')

  // 用户自定义设定挂成人设段：text 是同步函数，每次装配现读配置文件，
  // 所以改完设置不必重开会话。ctx 里没 systemPrompt（测试桩子）就静默跳过。
  const systemPrompt = (typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined) ?? ctx.systemPrompt
  if (typeof systemPrompt?.section === 'function' && typeof systemPrompt.getSectionOrder === 'function') {
    const order = systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') - 1
    ctx.effect(() => systemPrompt.section({ name: CUSTOM_SECTION, order, text: customSectionText }), 'whalechan: 自定义设定')
  }

  // 🐟️の日记：跨会话记忆的写工具 + 会话冻结快照段（详见 lib/diary.js 顶部注释）。
  registerDiaryTool(ctx)
  registerDiarySection(ctx, systemPrompt)

  // 每轮开局掷一次。后续 step 不重掷：同一轮里命中/未命中必须稳定，否则消息来回变，
  // 缓存从头开始丢。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || payload?.signal?.aborted) return decision
      if (payload?.step !== 1) return decision
      if (!Array.isArray(decision.messages)) return decision

      const pct = await currentChance()
      const messages = [...decision.messages]
      const at = messages.findIndex((message) => message?.source?.kind === ROLL_KIND)

      if (pct <= 0) {
        if (at === -1) return decision
        messages.splice(at, 1)
        return { ...decision, messages }
      }

      const message = rollMessage(Math.random() * 100 < pct, pct)
      if (at === -1) messages.push(message)
      else messages[at] = message
      return { ...decision, messages }
    },
    { prepend: true },
  )

}
