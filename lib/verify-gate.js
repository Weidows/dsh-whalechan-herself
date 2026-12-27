/**
 * 验收提醒（verify gate）：学了榜单上「改完没验证就收尾要拦一次」的做法
 * （Pawch 的未验证收尾拦截、Tianshu 的交付门、angelX 的 verified receipts）。
 *
 * 轻量、只拦一次、不改工具面也不挡正常对话：
 *   - 本轮里成功的 write / edit / apply_patch 会把状态记成「改过、未校验」；
 *   - 改过之后只要成功跑过一条 pwsh / bash 命令，就算做过校验；
 *   - 本轮准备正常收尾（agent/turn-stopping）时如果还是「改过、未校验」，
 *     往下一步 steer 一条验收提醒，把本轮拉回来再走一步；同一轮只提醒一次。
 *
 * 只观察，不替模型跑命令；提醒文案只说事实，是否真的算校验由模型自己决定。
 */

export const VERIFY_GATE_KIND = 'whalechan:verify-gate'

/** 会改文件的工具：成功后标记「改过」。 */
export const MUTATION_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

/** 能拿来当校验的命令工具：改过之后跑过任意一条就算做过校验。 */
export const VERIFY_TOOLS = Object.freeze(['pwsh', 'bash'])

/** 每个 agent 记一条；防止长期挂着的会话表无限长。 */
const MAX_TRACKED_AGENTS = 200

/**
 * 验收提醒文案。edited 是这轮改过的文件路径/工具名（去重、已截断）。
 * @param {readonly string[]} [edited]
 */
export function verifyGateReminderText(edited) {
  const names = Array.isArray(edited) ? edited.filter((x) => typeof x === 'string' && x.length > 0).slice(0, 3) : []
  const what = names.length > 0 ? `（${names.join('、')}）` : ''
  return [
    '[验收提醒] 这一轮你用文件工具改过东西' + what + '，但之后还没跑过任何校验命令。',
    '收尾前先实际跑一条针对性检查（测试 / 语法 / 类型 / 构建，或能复现改动的最小命令），把真实输出写进回复；确实跑不了就直说原因，别写「应该好了」。',
    '这条只提醒一次，检查完再正常收尾即可。',
  ].join('')
}

/**
 * 装验收提醒。只影响本预设选中的 Agent（预设插件行里挂的就是本插件）。
 * @param {any} ctx preset plugin context
 * @param {{ verifyGate?: boolean }} [config]
 */
export function registerVerifyGate(ctx, config = {}) {
  if (config.verifyGate === false) return
  if (typeof ctx?.on !== 'function') return

  /** agent.id -> { turn, dirty, verified, reminded, edits } */
  const states = new Map()

  const keyOf = (agent) => agent?.id ?? agent?.session?.id

  const stateOf = (agent) => {
    const key = keyOf(agent)
    if (key === undefined) return null
    let state = states.get(key)
    if (!state) {
      state = { turn: undefined, dirty: false, verified: false, reminded: false, edits: [] }
      states.set(key, state)
      if (states.size > MAX_TRACKED_AGENTS) {
        const oldest = states.keys().next().value
        if (oldest !== undefined) states.delete(oldest)
      }
    }
    return state
  }

  const resetForTurn = (state, turn) => {
    state.turn = turn
    state.dirty = false
    state.verified = false
    state.reminded = false
    state.edits = []
  }

  // 新一轮第一步重置；被拒绝/已中止的步不算。
  ctx.on(
    'agent/pre-step',
    async (payload, next) => {
      const decision = await next()
      const agent = payload?.agent
      if (!agent || decision?.kind === 'reject' || payload?.signal?.aborted) return decision
      if (payload?.step !== 1) return decision
      const state = stateOf(agent)
      if (state && state.turn !== payload?.turn) resetForTurn(state, payload?.turn)
      return decision
    },
    { prepend: true },
  )

  // 只认成功的工具结果：失败的写入/命令不改变状态。
  ctx.on('tools/result', (exec, result) => {
    try {
      if (result?.isError === true) return
      const agent = exec?.agent
      if (!agent) return
      const state = stateOf(agent)
      if (!state) return
      const name = exec?.name
      if (MUTATION_TOOLS.includes(name)) {
        state.dirty = true
        state.verified = false
        const file = exec?.arguments?.file_path ?? exec?.arguments?.path
        const label = typeof file === 'string' && file.length > 0 ? file.split(/[\\/]/).pop() : name
        if (label && !state.edits.includes(label)) {
          state.edits.push(label)
          if (state.edits.length > 8) state.edits.shift()
        }
        return
      }
      if (VERIFY_TOOLS.includes(name) && state.dirty) state.verified = true
    } catch {
      // 观察者永不打断主流程
    }
  })

  // 本轮要收尾（模型没有待处理的工具调用、收件箱也空了）时检查：改过却没校验就 steer 回来一次。
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const agent = payload?.agent
      if (!agent || payload?.signal?.aborted) return
      const state = stateOf(agent)
      if (!state || !state.dirty || state.verified || state.reminded) return
      state.reminded = true
      if (typeof agent.steer !== 'function') {
        ctx?.logger?.warn?.('whalechan: 验收提醒没发出去：当前 agent 没有 steer 方法')
        return
      }
      agent.steer({
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: verifyGateReminderText(state.edits) }],
        source: { kind: VERIFY_GATE_KIND },
      })
    } catch (error) {
      ctx?.logger?.warn?.(`whalechan: 验收提醒注入失败（不影响主会话）：${String(error?.message ?? error)}`)
    }
  })

  ctx.on('agent/disposed', (payload) => {
    const key = keyOf(payload?.agent)
    if (key !== undefined) states.delete(key)
  })
}
