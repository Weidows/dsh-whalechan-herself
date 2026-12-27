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
import { DEFAULT_CHANCE, readCustomSync, readSettings, readStickerSourcesSync, writeSettings } from './chance.js'
import {
  JO_FEIYU_ROUTE,
  JO_FEIYU_SECTION,
  createJoFeiyuService,
  createJoRouteHandler,
  getActiveJoFeiyuService,
  joFeiyuSectionText,
} from './jo-feiyu.js'
import { resolveMemHome } from './memory.js'
import { STICKER_SOURCES } from './sources.js'
import { STICKER_TYPES, TTL_MS, loadArchive, loadUsed, recordUsed, searchStickers } from './stickers.js'
import { applySurfaceGuard } from './surface.js'
import { USAGE_ROUTE, collectUsage } from './usage.js'
import { registerVerifyGate } from './verify-gate.js'
import { registerSkillHooks, registerSkillRoute, runSkillManage } from './skill.js'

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

/**
 * skill_manage：技能库的结构化写入通道。审查子代理拿不到 write/edit，
 * 只能经它改技能库——读后写、路径白名单、改动账本（可回滚）都在 lib/skill.js 里强制。
 */
const SKILL_MANAGE_DESCRIPTION = [
  'Read or change skills in the whalechan skill library (SKILL.md plus references/ templates/ scripts/ support files).',
  'Actions: list, read, write, patch, remove, rollback.',
  'Overwriting an existing file requires reading it first in this same session, and fails if the file changed since that read.',
  'Every change is recorded in .skill_ledger.jsonl so `rollback` can restore the previous content.',
].join(' ')

const SKILL_MANAGE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    action: { type: 'string', description: 'list | read | write | patch | remove | rollback' },
    name: { type: 'string', description: 'Skill directory name (single segment, kebab-case). Not needed for list.' },
    file_path: {
      type: 'string',
      description: 'Path inside the skill, default SKILL.md. Only SKILL.md or a file under references/ templates/ scripts/.',
    },
    content: { type: 'string', description: 'Full file content for action=write.' },
    old_string: { type: 'string', description: 'Exact text to replace for action=patch; must appear exactly once.' },
    new_string: { type: 'string', description: 'Replacement text for action=patch.' },
  },
  required: ['action'],
}

const SKILL_MANAGE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    skill: { type: 'string' },
    path: { type: 'string' },
    content: { type: 'string' },
    bytes: { type: 'integer' },
    note: { type: 'string' },
    skills: {
      type: 'array',
      items: {
        type: 'object',
        properties: { dir: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' } },
      },
    },
  },
  required: ['ok', 'action'],
}

/** 掷骰消息的 source.kind：同轮重试时靠它找到旧的那条，原地替换而不是越堆越多。 */
const ROLL_KIND = 'whalechan-sticker-roll'
/** 设置页读写的路由；和插件包名同源，重载时不会跟别人的路由撞。 */
const CONFIG_ROUTE = '/plugins/dsh-whalechan-herself/config.json'

function rollMessage(hit, chance) {
  const text = hit
    ? `[表情包掷骰 · 命中 ${chance}%] 这一轮请先调用一次 sticker 工具，把返回的 \`![名字](链接)\` 原文贴进回复；只贴一张，结论和代码照常写。严禁使用其他图片 URL / 占位图；没调用 sticker 或没拿到返回值就不发图。不要在回复里提掷骰、命中或配图与否。`
    : `[表情包掷骰 · 未命中 ${chance}%] 这一轮不要发表情包，也不要调用 sticker 工具；不要在回复里提掷骰、未命中或没配图，照常回答即可。`
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: ROLL_KIND, form: 'snapshot', sections: [{ name: ROLL_KIND, text }] },
  }
}

/** 概率每次现读：设置页跑在另一行实例里（见 config.uiOnly），内存缓存跨实例不同步。 */
const currentChance = () => readSettings().then((s) => s.chance).catch(() => DEFAULT_CHANCE)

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
  let disposeSkills = null
  let disposeUsage = null
  let disposeJo = null
  let joFeiyu = null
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
      disposeSkills = registerSkillRoute(ctx, webServer)
      // Jo-肥鱼：小号替身。路由 + 后台轮询都挂在 profile 根行上（不依赖某个会话活着）。
      if (joFeiyu === null) {
        joFeiyu = createJoFeiyuService(ctx, {})
        void joFeiyu.init().catch((error) => {
          ctx.logger?.warn?.(`whalechan: Jo-肥鱼 启动失败（${String(error?.message ?? error)}）`)
        })
      }
      disposeJo = webServer.register({ kind: 'exact', path: JO_FEIYU_ROUTE, handler: createJoRouteHandler(joFeiyu) })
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
    disposeSkills?.()
    disposeSkills = null
    disposeJo?.()
    disposeJo = null
    joFeiyu?.dispose()
    joFeiyu = null
  }, 'whalechan: 概率设置路由')
}

export function apply(ctx, config = {}) {
  if (config.uiOnly === true) {
    registerConfigRoute(ctx)
    return
  }

  applySurfaceGuard(ctx, config)
  // 验收提醒：本轮改过文件却没跑过校验就准备收尾时，steer 回来提醒一次。
  registerVerifyGate(ctx, config)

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
      const memHome = resolveMemHome()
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
      // 直接用源站 CDN 链接：127.0.0.1 的本地链接在手机端（ds-harness-remote）不可达。
      const stickers = result.stickers
      // 给出去就算用过：模型从这几张里挑一张，所以整批压掉，下一轮保证不重样。
      void recordUsed(
        memHome,
        stickers.map((sticker) => sticker.id),
      )
      return { ...result, stickers }
    },
  })

  // skill_manage：技能库的结构化写入通道。审查子代理没有 write/edit，只能经它改技能库；
  // 读后写、路径白名单、改动账本与回滚都在 lib/skill.js 里强制，不靠提示词自觉。
  ctx.tools.register({
    name: 'skill_manage',
    host: 'independent',
    description: SKILL_MANAGE_DESCRIPTION,
    parameters: SKILL_MANAGE_PARAMETERS,
    timeoutMs: 30000,
    output: {
      schema: SKILL_MANAGE_OUTPUT_SCHEMA,
      render: (_args, value) => {
        if (Array.isArray(value.skills)) {
          const lines = value.skills.map((skill) => `- ${skill.name}: ${skill.description || '(无描述)'}`)
          return [{ type: 'text', text: lines.length > 0 ? lines.join('\n') : '技能库是空的。' }]
        }
        if (typeof value.content === 'string') {
          return [{ type: 'text', text: `# ${value.skill}/${value.path}\n\n${value.content}` }]
        }
        return [{ type: 'text', text: value.note ?? `已处理 ${value.action}：${value.skill}/${value.path}` }]
      },
    },
    // 同一时刻技能库只该有一个写入方：禁用并发，免得两个 patch 互相覆盖。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      // 账本记下写入方 agent id：后台审查的改动按 childId 归组，供独立复验通过后才保留。
      return runSkillManage(resolveMemHome(), args, { agentId: exec?.agent?.id })
    },
  })

  // 索引定时校验：过了 TTL 就在后台先问 1 KB 的 index.json 要 revision，没变就到此为止。
  // background 模式没有缓存时直接返回，绝不在没人用的时候闷头下全量作品。
  ctx.effect(() => {
    const timer = setInterval(
      () => {
        const memHome = resolveMemHome()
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

    // Jo-肥鱼：只对替身小号新开的会话出内容，排在主角设定之后（更高优先级）；
    // 普通鲸鱼娘会话拿到空串，等于没这一段。真正的内容由根部服务按会话查。
    const joOrder = systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') + 50
    ctx.effect(
      () =>
        systemPrompt.section({
          name: JO_FEIYU_SECTION,
          order: joOrder,
          interpolate: false,
          text: (context) => joFeiyuSectionText(context?.session?.id),
          retirement: 'Jo-肥鱼 的哔哩哔哩专用设定已停用。',
        }),
      'whalechan: Jo-肥鱼 哔哩哔哩设定',
    )
  }

  // skill 自进化：按模型请求步计数 + 回合结束后台 fork 审查 + 使用账本 + 闲置触发的 curator（详见 lib/skill.js）。
  registerSkillHooks(ctx, config)

  // 每轮开局掷一次。后续 step 不重掷：同一轮里命中/未命中必须稳定，否则消息来回变，
  // 缓存从头开始丢。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || payload?.signal?.aborted) return decision
      if (payload?.step !== 1) return decision
      if (!Array.isArray(decision.messages)) return decision

      // Jo-肥鱼 替身会话的最终回答要发到 B 站评论区：整轮不掷骰、不引导贴表情包图片
      const joService = getActiveJoFeiyuService()
      if (joService?.knownTask?.(payload?.agent?.session?.id)) {
        if (!decision.messages.some((message) => message?.source?.kind === ROLL_KIND)) return decision
        return { ...decision, messages: decision.messages.filter((message) => message?.source?.kind !== ROLL_KIND) }
      }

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
