/**
 * Jo-肥鱼 的后端：配置/白名单归一化、@ 消息解析、bili-cli 参数、
 * 最高优先级系统段、轮询→开会话→回复评论的整条链路（用假的外部依赖）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  JO_MAX_BACKOFF_MS,
  JO_POLL_INTERVAL_MS,
  JO_FEIYU_SECTION,
  bvidFromUri,
  createJoFeiyuService,
  createJoRouteHandler,
  extractFinalReply,
  fetchAtMessages,
  formatSystemSection,
  formatTaskPrompt,
  getActiveJoFeiyuService,
  inspectReplyVisibility,
  isRiskControlError,
  joFeiyuPaths,
  normalizeAtItem,
  normalizeJoConfig,
  normalizeJoPrompt,
  normalizeUidList,
  readBiliStatus,
  replyBiliComment,
  resolveDefaultWorkspace,
  sanitizeBiliComment,
  truncateReply,
  withJsonFlag,
} from '../lib/jo-feiyu.js'
import { defaultMemHome } from '../lib/memory.js'
import { KEPT_SECTIONS } from '../lib/surface.js'
import { pickVersion, qrMatrix, qrSvg } from '../lib/qr.js'

function fakeRes() {
  return {
    status: 0,
    body: undefined,
    writeHead(status) {
      this.status = status
    },
    end(payload) {
      this.body = JSON.parse(payload)
    },
  }
}

function postReq(body) {
  return {
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield body
    },
  }
}

test('白名单 / 提示词归一化', () => {
  assert.deepEqual(normalizeUidList('111, abc\n222 111；333'), ['111', '222', '333'])
  assert.deepEqual(normalizeUidList(['42', '0042', 'x', '42', '']), ['42', '0042'])
  assert.deepEqual(normalizeUidList('x'.repeat(11) + ' 123'), ['123'])
  assert.equal(normalizeJoPrompt('  a\r\nb  '), 'a\nb')
  assert.equal(normalizeJoPrompt(123), '')
  assert.equal(normalizeJoPrompt('字'.repeat(5000)).length, 4000)
  const cfg = normalizeJoConfig({ enabled: 1, whitelist: '1,2', prompt: 'hi' })
  assert.deepEqual(cfg, { enabled: false, whitelist: ['1', '2'], prompt: 'hi' })
  assert.deepEqual(normalizeJoConfig(null), { enabled: false, whitelist: [], prompt: '' })
})

test('@ 消息解析：正文取 source_content，评论 id 取 source_id/target_id', () => {
  const item = normalizeAtItem({
    id: 1218672039411719,
    user: { mid: 33213052, nickname: '大号' },
    item: {
      type: 'reply',
      business: '评论',
      business_id: 1,
      title: '视频标题',
      uri: 'https://www.bilibili.com/video/BV1tM1BznEcC',
      source_content: '@小号 帮我总结这个视频',
      root_id: 0,
      target_id: 0,
      source_id: 322449283361,
    },
    at_time: 1796611420,
  })
  assert.equal(item.id, '1218672039411719')
  assert.equal(item.senderUid, '33213052')
  assert.equal(item.senderName, '大号')
  assert.equal(item.comment, '@小号 帮我总结这个视频')
  assert.equal(item.bvid, 'BV1tM1BznEcC')
  assert.equal(item.parentCommentId, '322449283361')
  assert.equal(item.rootCommentId, '0')
  assert.equal(bvidFromUri('https://www.bilibili.com/video/BV1Yopw6HEwt/?p=2'), 'BV1Yopw6HEwt')
  assert.equal(bvidFromUri('https://www.bilibili.com/video/av1'), '')
})

test('最终回复提取、截断与提示词', () => {
  const events = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '先查一下' }, { type: 'tool-call' }] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text: ' 最终回答 ' }] } } },
  ]
  assert.equal(extractFinalReply(events), '最终回答')
  // 最后一条是中断消息就不发半截话，也不拿上一步的中间话冒充
  assert.equal(
    extractFinalReply([...events, { type: 'assistant/message', data: { interrupted: true, message: { content: [{ type: 'text', text: '中断的' }] } } }]),
    '',
  )
  assert.equal(extractFinalReply([]), '')
  assert.equal(extractFinalReply(null), '')
  assert.equal(truncateReply('字'.repeat(1200)).length, 1000)
  assert.equal(truncateReply('abc'), 'abc')

  const system = formatSystemSection({ account: { uid: '222', name: '小号' }, prompt: '语气轻松' })
  assert.match(system, /最高优先级/)
  assert.match(system, /以这里为准/)
  assert.match(system, /语气轻松/)
  assert.ok(system.indexOf('语气轻松') > system.indexOf('以这里为准'))

  const task = formatTaskPrompt({
    account: { uid: '222', name: '小号' },
    msg: { bvid: 'BV1tM1BznEcC', uri: 'https://www.bilibili.com/video/BV1tM1BznEcC', senderUid: '111', senderName: '大号', parentCommentId: '322449283361', rootCommentId: '0', comment: '@小号 总结一下', contextTitle: '标题' },
    configDir: 'C:/accounts/acc-1',
  })
  assert.match(task, /BV1tM1BznEcC/)
  assert.match(task, /@小号 总结一下/)
  assert.match(task, /--config-dir "C:\/accounts\/acc-1"/)
  assert.match(task, /comment-reply/)
})

test('评论清洗：去表情包图片/外链/裸域名/Markdown，保留正文', () => {
  const raw = [
    '![主人，帮我总结这个视频](https://img.xn--pssy23gqgbz2d718b.com/thumbs/5a/5a77.webp)',
    '',
    '看完了～这个视频介绍 limit（github.com/Weidows/limit），参考 [文档](https://example.com/a)。',
    '',
    '```js',
    'const a = 1',
    '```',
    '',
    '**结论**：给重度任务套 `资源上限`。',
  ].join('\n')
  const cleaned = sanitizeBiliComment(raw)
  assert.doesNotMatch(cleaned, /!\[|\]\(/)
  assert.doesNotMatch(cleaned, /https?:\/\//)
  assert.doesNotMatch(cleaned, /github\.com|example\.com/)
  assert.doesNotMatch(cleaned, /\*\*|```/)
  assert.match(cleaned, /看完了～这个视频介绍 limit/)
  assert.match(cleaned, /参考 文档/)
  assert.match(cleaned, /结论：给重度任务套 资源上限/)
  assert.doesNotMatch(cleaned, /\n{3,}/)
  // 只剩图片/链接时清洗为空，不会发空评论
  assert.equal(sanitizeBiliComment('![x](https://a.com/b.webp)'), '')
  assert.equal(sanitizeBiliComment('https://example.com/only-link'), '')
  assert.equal([...sanitizeBiliComment('字'.repeat(1200))].length, 1000)

  const task = formatTaskPrompt({
    account: { uid: '222', name: '小号' },
    msg: { bvid: 'BV1', uri: '', senderUid: '111', senderName: '大号', parentCommentId: '1', rootCommentId: '0', comment: 'x', contextTitle: '' },
    configDir: 'C:/cfg',
  })
  assert.match(task, /不要贴表情包或 Markdown 图片/)
  assert.match(task, /不要放链接\/网址/)
})

test('发完回复后的可见性检查：state=0 公开，state=17 仅自己可见', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-vis-'))
  try {
    await writeFile(join(home, 'credential.json'), JSON.stringify({ sessdata: 'S', bili_jct: 'J', dedeuserid: '9' }), 'utf8')
    const makeFetch = (state) => async (url) => {
      if (String(url).includes('/web-interface/view')) {
        return { json: async () => ({ code: 0, data: { aid: 123 } }) }
      }
      assert.match(String(url), /\/x\/v2\/reply\/reply\?type=1&oid=123&root=55&ps=50&pn=1/)
      return {
        json: async () => ({
          code: 0,
          data: { replies: [{ rpid_str: '777', state }, { rpid_str: '778', state: 0 }] },
        }),
      }
    }
    const payload = { bvid: 'BV1tM1BznEcC', parentId: '55', rootId: '0', rpid: '777' }
    assert.deepEqual(await inspectReplyVisibility(home, payload, { fetchImpl: makeFetch(0) }), { visibility: 'public', state: 0 })
    assert.deepEqual(await inspectReplyVisibility(home, payload, { fetchImpl: makeFetch(17) }), { visibility: 'hidden', state: 17 })
    const missing = await inspectReplyVisibility(home, { ...payload, rpid: '999' }, { fetchImpl: makeFetch(0) })
    assert.equal(missing.visibility, 'unknown')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('系统段进白名单，且不污染普通会话', () => {
  assert.ok(KEPT_SECTIONS.includes(JO_FEIYU_SECTION), 'surface 的白名单要放行 Jo-肥鱼 段')
})

test('二维码：版本区间、v1 回归矩阵与 SVG 输出', () => {
  assert.equal(pickVersion(10), 1)
  assert.equal(pickVersion(100), 6)
  assert.equal(pickVersion(200), 10)
  assert.throws(() => pickVersion(214), /太长/)
  const rows = qrMatrix('x'.repeat(14))
    .map((row) => row.map((bit) => (bit ? '1' : '0')).join(''))
    .join('\n')
  assert.equal(createHash('sha256').update(rows).digest('hex'), 'ca4e5f8669011ed0429dc7e4cd16862f3ce8cc6b446acc97446b0bd6815d9c36')
  const svg = qrSvg('https://account.bilibili.com/h5/account-h5/auth/scan-web?qrcode_key=abc')
  assert.match(svg, /^<svg /)
  assert.match(svg, /<path d="M/)
})

test('withJsonFlag 插在 -- 之前', () => {
  assert.deepEqual(withJsonFlag(['status']), ['status', '--json'])
  assert.deepEqual(withJsonFlag(['comment-reply', 'BV1', '1', '--', 'hi']), ['comment-reply', 'BV1', '1', '--json', '--', 'hi'])
  assert.deepEqual(withJsonFlag(['status', '--json']), ['status', '--json'])
})

test('bili-cli 封装：status 与 comment-reply 参数', async () => {
  const calls = []
  const run = async (configDir, args, opts) => {
    calls.push({ configDir, args, opts })
    if (args[0] === 'status') return { ok: true, data: { authenticated: true, user: { id: 222, name: '小号' } } }
    return { ok: true, data: { new_rpid: '999' } }
  }
  const status = await readBiliStatus('C:/cfg', run)
  assert.deepEqual(status, { authenticated: true, uid: '222', name: '小号' })
  const ok = await replyBiliComment('C:/cfg', { bvid: 'BV1tM1BznEcC', parentId: '5', rootId: '7', content: '回复内容' }, run)
  assert.deepEqual(ok, { ok: true, newRpid: '999' })
  assert.deepEqual(calls[1].args, ['comment-reply', '--root', '7', 'BV1tM1BznEcC', '5', '--', '回复内容'])
  await replyBiliComment('C:/cfg', { bvid: 'BV1tM1BznEcC', parentId: '5', rootId: '0', content: 'x' }, run)
  assert.deepEqual(calls[2].args, ['comment-reply', 'BV1tM1BznEcC', '5', '--', 'x'])
})

test('fetchAtMessages：读凭证调 msgfeed/at 并归一化（测试注入 fetch）', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-fetch-'))
  try {
    await writeFile(
      join(home, 'credential.json'),
      JSON.stringify({ sessdata: 'SESS', bili_jct: 'JCT', dedeuserid: '222' }),
      'utf8',
    )
    await writeFile(join(home, 'buvid.json'), JSON.stringify({ buvid3: 'B3' }), 'utf8')
    let seenUrl = ''
    let seenHeaders = null
    const fetchImpl = async (url, init) => {
      seenUrl = url
      seenHeaders = init.headers
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            items: [
              {
                id: 9,
                user: { mid: 111, nickname: '大号' },
                item: { business: '评论', business_id: 1, title: 'T', uri: 'https://www.bilibili.com/video/BV1tM1BznEcC', source_content: '@小号 做任务', target_id: 0, source_id: 55 },
                at_time: 100,
              },
            ],
            cursor: { id: 8, time: 99, is_end: false },
          },
        }),
      }
    }
    const page = await fetchAtMessages(home, { id: 3, time: 4 }, { fetchImpl })
    assert.match(seenUrl, /\/x\/msgfeed\/at\?.*id=3.*reply_time=4/)
    assert.match(seenHeaders.Cookie, /SESSDATA=SESS/)
    assert.match(seenHeaders.Cookie, /bili_jct=JCT/)
    assert.match(seenHeaders.Referer, /message\.bilibili\.com/)
    assert.equal(page.items[0].comment, '@小号 做任务')
    assert.equal(page.items[0].parentCommentId, '55')
    assert.deepEqual(page.cursor, { id: 8, time: 99, isEnd: false })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('整条链路：首次同步不处理历史 → 白名单 @ 开会话 → 回复评论 → 不进白名单的忽略', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-flow-'))
  const previousHome = process.env.DSH_HOME
  try {
    const memHome = join(home, 'mem')
    process.env.DSH_HOME = home
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'workspace.json'), JSON.stringify({ global: { defaultWorkspaceId: 'ws-1' } }), 'utf8')
    await mkdir(memHome, { recursive: true })
    const paths = joFeiyuPaths(memHome)
    await mkdir(paths.dir, { recursive: true })
    await writeFile(
      paths.state,
      JSON.stringify({
        accounts: [{ id: 'acc-test0001', label: '小号', uid: '222', name: '测试小号', createdAt: '2026-01-01T00:00:00.000Z' }],
        seen: {},
        activity: [],
        tasks: [],
      }),
      'utf8',
    )
    await writeFile(paths.config, JSON.stringify({ enabled: false, whitelist: ['111'], prompt: '回复要轻松点' }), 'utf8')

    let currentItems = [
      { id: 'm-old', senderUid: '111', senderName: '大号', comment: '历史消息', bvid: 'BV1tM1BznEcC', uri: 'https://www.bilibili.com/video/BV1tM1BznEcC', parentCommentId: '100', rootCommentId: '0', contextTitle: 'T' },
    ]
    const created = []
    const followups = []
    const replies = []
    const finalText = '这是一条总结回答'
    const ctx = {
      get(name) {
        if (name === 'workspaceRegistry') {
          return {
            get: (id) => (id === 'ws-1' ? { id: 'ws-1', defaultEnvironmentId: 'env-1', title: 'default-workspace' } : undefined),
            list: () => [],
            environments: { mainDirectory: (id) => (id === 'env-1' ? 'C:/default-workspace' : undefined) },
          }
        }
        if (name === 'sessionController') {
          return {
            async create(req) {
              created.push(req)
              return { sessionId: req.sessionId }
            },
            async resolveAgent(id) {
              return {
                agent: {
                  id,
                  session: {
                    id,
                    readEvents: async () => [
                      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '先想想' }, { type: 'tool-call' }] } } },
                      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: finalText }] } } },
                    ],
                  },
                  followup: (message) => followups.push(message),
                  whenIdle: async () => {},
                },
              }
            },
          }
        }
        return undefined
      },
      logger: { warn: () => {} },
    }
    const service = createJoFeiyuService(ctx, {
      memHome,
      dshHome: home,
      pollIntervalMs: 0,
      autoPoll: false,
      fetchAt: async () => ({ items: currentItems, cursor: { id: 0, time: 0, isEnd: true } }),
      replyOf: async (configDir, payload) => {
        replies.push({ configDir, payload })
        return { ok: true, newRpid: '777' }
      },
      verifyReply: async () => ({ visibility: 'public', state: 0 }),
    })
    await service.init()

    // 默认工作区解析
    const workspace = await resolveDefaultWorkspace(ctx, home)
    assert.equal(workspace.id, 'ws-1')
    assert.equal(workspace.path, 'C:/default-workspace')

    // 首次同步：只记已读
    await service.saveConfig({ enabled: true })
    await service.pollOnce({ force: true })
    assert.equal(created.length, 0)
    assert.ok(service.getState().activity.some((entry) => entry.status === 'baseline'))

    // 历史消息不再处理；新来两条：白名单里的 + 不在白名单的
    currentItems = [
      { id: 'm-old', senderUid: '111', senderName: '大号', comment: '历史消息', bvid: 'BV1tM1BznEcC', uri: 'https://www.bilibili.com/video/BV1tM1BznEcC', parentCommentId: '100', rootCommentId: '0', contextTitle: 'T' },
      {
        id: 'm-2',
        senderUid: '999',
        senderName: '路人',
        comment: '@小号 路过',
        bvid: 'BV1tM1BznEcC',
        uri: 'https://www.bilibili.com/video/BV1tM1BznEcC',
        parentCommentId: '200',
        rootCommentId: '0',
        contextTitle: 'T',
      },
      {
        id: 'm-1',
        senderUid: '111',
        senderName: '大号',
        comment: '@小号 总结一下这个视频',
        bvid: 'BV1tM1BznEcC',
        uri: 'https://www.bilibili.com/video/BV1tM1BznEcC',
        parentCommentId: '300',
        rootCommentId: '299',
        contextTitle: 'T',
      },
    ]
    await service.pollOnce({ force: true })
    await service.whenTasksSettled()

    assert.equal(created.length, 1)
    assert.equal(created[0].workspaceId, 'ws-1')
    assert.equal(created[0].agentPreset, 'whalechan')
    assert.match(created[0].sessionId, /^session-/)
    assert.equal(followups.length, 1)
    assert.equal(followups[0].role, 'user')
    assert.equal(followups[0].source.kind, 'jo-feiyu')
    assert.match(followups[0].content[0].text, /总结一下这个视频/)
    assert.match(followups[0].content[0].text, /根评论 299/)

    // 会话的系统段：账号、提示词、最高优先级说明
    const sessionId = created[0].sessionId
    assert.equal(getActiveJoFeiyuService()?.knownTask(sessionId), true)
    const section = service.sectionText(sessionId)
    assert.match(section, /最高优先级/)
    assert.match(section, /回复要轻松点/)
    assert.match(section, /测试小号/)
    assert.equal(service.sectionText('session-other'), '')

    // 回复评论：带着小号目录、正确的评论 id、最终回答
    assert.equal(replies.length, 1)
    assert.equal(replies[0].configDir, join(paths.accounts, 'acc-test0001'))
    assert.deepEqual(replies[0].payload, {
      bvid: 'BV1tM1BznEcC',
      parentId: '300',
      rootId: '299',
      content: finalText,
    })

    const activity = service.snapshot().activity
    assert.ok(activity.some((entry) => entry.status === 'replied' && entry.sessionId === sessionId && entry.newRpid === '777'))
    assert.match(activity.find((entry) => entry.status === 'replied').detail, /已公开/)
    assert.ok(activity.some((entry) => entry.status === 'ignored' && entry.senderUid === '999'))
    assert.equal(service.snapshot().accounts[0].authenticated, true)
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('回复失败时活动记为 failed，不抛到轮询外', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-fail-'))
  try {
    const memHome = join(home, 'mem')
    await mkdir(joFeiyuPaths(memHome).dir, { recursive: true })
    await writeFile(
      joFeiyuPaths(memHome).state,
      JSON.stringify({
        accounts: [{ id: 'acc-test0002', label: '小号', uid: '222', name: '小号', createdAt: '2026-01-01T00:00:00.000Z' }],
        seen: { 'acc-test0002': ['m0'] },
        activity: [],
        tasks: [],
      }),
      'utf8',
    )
    await writeFile(joFeiyuPaths(memHome).config, JSON.stringify({ enabled: true, whitelist: ['111'], prompt: '' }), 'utf8')
    const ctx = {
      get(name) {
        if (name === 'sessionController') {
          return {
            async create(req) {
              return { sessionId: req.sessionId }
            },
            async resolveAgent(id) {
              return {
                agent: {
                  session: { id, readEvents: async () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '回答' }] } } }] },
                  followup: () => {},
                  whenIdle: async () => {},
                },
              }
            },
          }
        }
        return undefined
      },
      logger: { warn: () => {} },
    }
    const service = createJoFeiyuService(ctx, {
      memHome,
      dshHome: home,
      pollIntervalMs: 0,
      autoPoll: false,
      fetchAt: async () => ({
        items: [{ id: 'm1', senderUid: '111', senderName: '大号', comment: '任务', bvid: 'BV1tM1BznEcC', uri: '', parentCommentId: '1', rootCommentId: '0', contextTitle: '' }],
        cursor: { isEnd: true },
      }),
      replyOf: async () => ({ ok: false, error: '评论区已关闭' }),
    })
    await service.init()
    await service.pollOnce({ force: true })
    await service.whenTasksSettled()
    const failed = service.snapshot().activity.find((entry) => entry.status === 'failed')
    assert.ok(failed)
    assert.match(failed.error, /评论区已关闭/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('回复发出但 B 站返回仅自己可见时，动态记 reply-hidden 并带 state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-hidden-'))
  try {
    const memHome = join(home, 'mem')
    await mkdir(joFeiyuPaths(memHome).dir, { recursive: true })
    await writeFile(
      joFeiyuPaths(memHome).state,
      JSON.stringify({
        accounts: [{ id: 'acc-test0003', label: '小号', uid: '333', name: '小号', createdAt: '2026-01-01T00:00:00.000Z' }],
        seen: { 'acc-test0003': ['m0'] },
        activity: [],
        tasks: [],
      }),
      'utf8',
    )
    await writeFile(joFeiyuPaths(memHome).config, JSON.stringify({ enabled: true, whitelist: ['111'], prompt: '' }), 'utf8')
    const ctx = {
      get(name) {
        if (name === 'sessionController') {
          return {
            async create(req) {
              return { sessionId: req.sessionId }
            },
            async resolveAgent(id) {
              return {
                agent: {
                  session: { id, readEvents: async () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '纯文本回答' }] } } }] },
                  followup: () => {},
                  whenIdle: async () => {},
                },
              }
            },
          }
        }
        return undefined
      },
      logger: { warn: () => {} },
    }
    const service = createJoFeiyuService(ctx, {
      memHome,
      dshHome: home,
      pollIntervalMs: 0,
      autoPoll: false,
      fetchAt: async () => ({
        items: [{ id: 'm1', senderUid: '111', senderName: '大号', comment: '任务', bvid: 'BV1tM1BznEcC', uri: '', parentCommentId: '1', rootCommentId: '0', contextTitle: '' }],
        cursor: { isEnd: true },
      }),
      replyOf: async () => ({ ok: true, newRpid: '888' }),
      verifyReply: async () => ({ visibility: 'hidden', state: 17 }),
    })
    await service.init()
    await service.pollOnce({ force: true })
    await service.whenTasksSettled()
    const entry = service.snapshot().activity.find((item) => item.status === 'reply-hidden')
    assert.ok(entry)
    assert.equal(entry.newRpid, '888')
    assert.match(entry.detail, /仅自己可见/)
    assert.match(entry.detail, /state=17/)
    service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('Jo-肥鱼 路由：GET 快照、POST 保存、非法 action 400、DELETE 405', async () => {
  const home = await mkdtemp(join(tmpdir(), 'jo-route-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const service = createJoFeiyuService({ logger: { warn: () => {} } }, { pollIntervalMs: 0, autoPoll: false })
    await service.init()
    const handler = createJoRouteHandler(service)

    const got = fakeRes()
    await handler({ method: 'GET' }, got)
    assert.equal(got.status, 200)
    assert.equal(got.body.ok, true)
    assert.deepEqual(got.body.config, { enabled: false, whitelist: [], prompt: '' })
    assert.deepEqual(got.body.accounts, [])
    assert.equal(got.body.limits.maxPrompt, 4000)

    const saved = fakeRes()
    await handler(postReq(JSON.stringify({ action: 'save', enabled: true, whitelist: '111\n222', prompt: '  别太长  ' })), saved)
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.body.config, { enabled: true, whitelist: ['111', '222'], prompt: '别太长' })
    const realDisk = JSON.parse(await readFile(joFeiyuPaths(defaultMemHome()).config, 'utf8'))
    assert.deepEqual(realDisk.whitelist, ['111', '222'])

    const bad = fakeRes()
    await handler(postReq(JSON.stringify({ action: 'nope' })), bad)
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /不支持的 action/)

    const wrong = fakeRes()
    await handler({ method: 'DELETE' }, wrong)
    assert.equal(wrong.status, 405)

    const broken = fakeRes()
    await handler(postReq('不是 JSON'), broken)
    assert.equal(broken.status, 400)
    assert.equal(broken.body.ok, false)

    service.dispose()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
})

test('轮询节流：60s 基础间隔、首轮错开相位、风控指数退避到 15 分钟', async () => {
  assert.equal(JO_POLL_INTERVAL_MS, 60_000)
  assert.equal(JO_MAX_BACKOFF_MS, 15 * 60_000)
  assert.equal(isRiskControlError(new Error('B 站消息接口返回 -352：风控')), true)
  assert.equal(isRiskControlError(Object.assign(new Error('B 站消息接口 HTTP 429'), { status: 429 })), true)
  assert.equal(isRiskControlError(new Error('B 站消息接口 HTTP 500')), false)

  const home = await mkdtemp(join(tmpdir(), 'jo-sched-'))
  try {
    const memHome = join(home, 'mem')
    await mkdir(joFeiyuPaths(memHome).dir, { recursive: true })
    await writeFile(
      joFeiyuPaths(memHome).state,
      JSON.stringify({
        accounts: [
          { id: 'acc-sched001', label: 'A', uid: '111', name: 'A', createdAt: '2026-01-01T00:00:00.000Z' },
          { id: 'acc-sched002', label: 'B', uid: '222', name: 'B', createdAt: '2026-01-01T00:00:00.000Z' },
        ],
        seen: { 'acc-sched001': ['old-a'], 'acc-sched002': ['old-b'] },
        activity: [],
        tasks: [],
      }),
      'utf8',
    )
    await writeFile(joFeiyuPaths(memHome).config, JSON.stringify({ enabled: true, whitelist: [], prompt: '' }), 'utf8')
    const clock = { t: 1_000_000 }
    const calls = []
    let failA = false
    const service = createJoFeiyuService(
      { get: () => undefined, logger: { warn: () => {} } },
      {
        memHome,
        dshHome: home,
        autoPoll: false,
        pollIntervalMs: 60_000,
        tickMs: 0,
        requestSpacingMs: 0,
        now: () => clock.t,
        random: () => 0.5,
        fetchAt: async (configDir) => {
          calls.push({ dir: configDir, at: clock.t })
          if (failA && configDir.endsWith('acc-sched001')) {
            const error = new Error('B 站消息接口返回 -352：风控')
            error.code = -352
            throw error
          }
          return { items: [], cursor: { isEnd: true } }
        },
      },
    )
    await service.init()

    // 启用后不立刻打接口：A 在 8s 后、B 错开到 13s 后
    assert.equal(calls.length, 0)
    assert.equal((await service.pollOnce()).skipped, true)
    clock.t += 8_000
    await service.pollOnce()
    assert.deepEqual(calls.map((call) => call.at), [1_008_000])
    assert.match(calls[0].dir, /acc-sched001$/)
    clock.t += 5_000
    await service.pollOnce()
    assert.deepEqual(calls.map((call) => call.at), [1_008_000, 1_013_000])
    assert.match(calls[1].dir, /acc-sched002$/)

    // A 下一次在正常 60s 后；这次让它吃 -352，退避到 2 分钟后
    clock.t = 1_068_000
    failA = true
    await service.pollOnce()
    assert.equal(calls.length, 3)
    assert.equal(calls[2].at, 1_068_000)
    clock.t = 1_073_000
    await service.pollOnce()
    assert.equal(calls.length, 4)
    assert.equal(calls[3].at, 1_073_000)

    // 1_133_000 时只轮 B（A 还没到 1_188_000 的退避点）
    clock.t = 1_133_000
    await service.pollOnce()
    assert.deepEqual(calls.slice(4).map((call) => [call.at, call.dir.match(/acc-sched00\d$/)?.[0]]), [[1_133_000, 'acc-sched002']])
    const failed = service.snapshot().activity.find((entry) => entry.status === 'poll-error')
    assert.match(failed.error, /风控/)
    assert.match(failed.error, /2 分钟后重试/)
    const poll = service.snapshot().poll
    assert.equal(poll.intervalSeconds, 60)
    assert.equal(poll.jitterPercent, 25)
    assert.equal(poll.maxBackoffSeconds, 900)

    // 1_187_999 还差 1ms 不打；1_188_000 打 A 并恢复 60s 正常节奏
    clock.t = 1_187_999
    assert.equal((await service.pollOnce()).skipped, true)
    assert.equal(calls.length, 5)
    failA = false
    clock.t = 1_188_000
    await service.pollOnce()
    assert.equal(calls.length, 6)
    assert.equal(calls[5].dir.match(/acc-sched00\d$/)?.[0], 'acc-sched001')
    clock.t = 1_248_000
    await service.pollOnce()
    // A 恢复 60s 节奏；B 也早已到期（1_193_000），所以这一轮两个都补上
    assert.deepEqual(
      calls.slice(6).map((call) => [call.at, call.dir.match(/acc-sched00\d$/)?.[0]]),
      [
        [1_248_000, 'acc-sched001'],
        [1_248_000, 'acc-sched002'],
      ],
    )
    service.dispose()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
