/**
 * dsh-whalechan-herself —— 浏览器半端
 * ============================================================================
 * client bundle 不是 ESM，是自注册脚本（约定与 dsh-bili-scroll 一致）：
 *
 *     window.__ModuleLoader__.load({
 *       id: '<包名>',                       // 必须等于 package.json 的 name
 *       factory: (require) => ({ inject: [...], apply(ctx) {...} }),
 *     })
 *
 * 一个页面：左侧栏 🐟鲸鱼娘 → 图标（slot `sidebar.panellist`）+ 整页（slot `main`），
 * 两边靠同一个 PANEL_ID 配对；id 带作者后缀，不跟别人的面板撞（dsh-git 的教训）。
 * 整页里分四个页签：harness对比 / 技能 / 设置（概率、来源、自定义设定）/ Jo-肥鱼（B 站小号替身）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-whalechan-herself',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const CONFIG_API = '/plugins/dsh-whalechan-herself/config.json'
    const USAGE_API = '/plugins/dsh-whalechan-herself/usage.json'
    const SKILLS_API = '/plugins/dsh-whalechan-herself/skills.json'
    const JO_API = '/plugins/dsh-whalechan-herself/jo-feiyu.json'
    const JO_STATUS_LABEL = {
      queued: '排队',
      thinking: '处理中',
      replying: '回复中',
      replied: '已回复',
      'reply-hidden': '仅自己可见',
      failed: '失败',
      ignored: '忽略',
      baseline: '首次同步',
      bound: '已绑定',
      unbound: '已解绑',
      'poll-error': '轮询失败',
    }
    const MAX_JO_PROMPT = 4000

    /** 侧栏图标和 main 面板靠这个 id 配对；带作者后缀，不跟别人的面板撞。 */
    const PANEL_ID = 'whalechan-diary-by-weidows'
    const PANEL_LABEL = '🐟鲸鱼娘'

    const row = { display: 'flex', alignItems: 'center', gap: 12, margin: '10px 0' }
    const button = {
      padding: '6px 16px',
      borderRadius: 6,
      border: '1px solid currentColor',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      cursor: 'pointer',
    }
    const area = {
      width: '100%',
      padding: '8px 10px',
      borderRadius: 6,
      border: '1px solid currentColor',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      lineHeight: 1.6,
      resize: 'vertical',
      boxSizing: 'border-box',
    }
    async function api(path, method, body) {
      const res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      // 必须查 res.ok：服务端 500 时 body 也可能是 {ok:false}，不查就会把失败当保存成功。
      if (!res.ok || data.ok === false) throw new Error(data.error || `HTTP ${res.status}`)
      return data
    }

    /** 自定义设定的长度上限，和 lib/chance.js 的 MAX_CUSTOM 对齐（超了服务端会截）。 */
    const MAX_CUSTOM = 2000

    // ------------------------------------------------------------ 设置页签 --

    function SettingsPanel(props) {
      const active = props?.active !== false
      const [draft, setDraft] = React.useState(null)
      const [sourceOptions, setSourceOptions] = React.useState([])
      const [note, setNote] = React.useState('读取中…')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        if (!active) return
        let alive = true
        setNote('读取中…')
        api(CONFIG_API, 'GET')
          .then((data) => {
            if (!alive) return
            setSourceOptions(Array.isArray(data.stickerSourceOptions) ? data.stickerSourceOptions : [])
            setDraft({
              chance: data.chance,
              custom: data.custom ?? '',
              stickerSources: Array.isArray(data.stickerSources) ? data.stickerSources : [],
            })
            setNote(null)
          })
          .catch((error) => {
            if (alive) setNote(`读取失败：${error.message}`)
          })
        return () => {
          alive = false
        }
      }, [active])

      const value = draft === null ? 0 : draft.chance
      const custom = draft === null ? '' : draft.custom
      const stickerSources = draft === null ? [] : draft.stickerSources
      const disabled = busy || draft === null
      const patch = (next) => setDraft({ chance: value, custom, stickerSources, ...next })
      const toggleSource = (id) => {
        const next = stickerSources.includes(id)
          ? stickerSources.filter((item) => item !== id)
          : [...stickerSources, id]
        patch({ stickerSources: next })
      }

      const save = async () => {
        setBusy(true)
        setNote(null)
        try {
          const data = await api(CONFIG_API, 'POST', { chance: value, custom, stickerSources })
          if (Array.isArray(data.stickerSourceOptions)) setSourceOptions(data.stickerSourceOptions)
          setDraft({
            chance: data.chance,
            custom: data.custom ?? '',
            stickerSources: Array.isArray(data.stickerSources) ? data.stickerSources : [],
          })
          setNote('已保存')
        } catch (error) {
          setNote(`保存失败：${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { padding: '4px 2px', maxWidth: 560 } },
        h('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: 6 } }, '表情包概率'),
        h(
          'div',
          { style: { fontSize: 13, opacity: 0.7, lineHeight: 1.7, marginBottom: 16 } },
          '每轮对话开始时掷一次骰：命中就这一轮发一张表情包，未命中就不发。0 = 关闭，100 = 每轮都发。',
        ),
        h(
          'div',
          { style: row },
          h('input', {
            type: 'range',
            min: 0,
            max: 100,
            step: 0.1,
            value,
            disabled,
            onChange: (event) => patch({ chance: Math.round(Number(event.target.value) * 10) / 10 }),
            style: { flex: 1 },
          }),
          h('input', {
            type: 'number',
            min: 0,
            max: 100,
            step: 0.1,
            value,
            disabled,
            onChange: (event) => {
              const next = Number(event.target.value)
              patch({ chance: Number.isFinite(next) ? Math.max(0, Math.min(100, Math.round(next * 10) / 10)) : 0 })
            },
            style: { width: 76, padding: '4px 8px', borderRadius: 6, border: '1px solid currentColor', background: 'transparent', color: 'inherit', font: 'inherit' },
          }),
          h('span', { style: { fontSize: 13, opacity: 0.7 } }, '%'),
        ),
        h('div', { style: { fontSize: 16, fontWeight: 600, margin: '28px 0 6px' } }, '表情包来源'),
        h(
          'div',
          { style: { fontSize: 13, opacity: 0.7, lineHeight: 1.7, marginBottom: 10 } },
          '勾选参与出图的表情包库，可多选；保存后对下一轮调用的 sticker 工具直接生效。一个都不勾就等于没有图源。',
        ),
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          ...sourceOptions.map((option) => {
            const checked = stickerSources.includes(option.id)
            return h(
              'label',
              {
                key: option.id,
                style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1 },
              },
              h('input', {
                type: 'checkbox',
                checked,
                disabled,
                onChange: () => toggleSource(option.id),
                style: { marginTop: 3 },
              }),
              h(
                'span',
                { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
                h('span', { style: { fontSize: 14 } }, option.label),
                option.description ? h('span', { style: { fontSize: 12, opacity: 0.6 } }, option.description) : null,
              ),
            )
          }),
        ),
        h('div', { style: { fontSize: 16, fontWeight: 600, margin: '28px 0 6px' } }, '自定义设定'),
        h(
          'div',
          { style: { fontSize: 13, opacity: 0.7, lineHeight: 1.7, marginBottom: 10 } },
          '写在这里的话会追加进她的系统提示（跟在角色设定后面）。可以定名字、怎么称呼你、口癖、额外规矩；留空就清掉。改完对新一轮直接生效。',
        ),
        h('textarea', {
          value: custom,
          disabled,
          maxLength: MAX_CUSTOM,
          rows: 7,
          placeholder: '例：\n你叫阿鲸，喊我老板。\n别叫我助手，也别自称 AI。\n汇报时先给结论，再给细节。',
          onChange: (event) => patch({ custom: event.target.value }),
          style: area,
        }),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.55, margin: '6px 0 0', textAlign: 'right' } },
          `${String(custom.length)} / ${String(MAX_CUSTOM)}`,
        ),
        h(
          'div',
          { style: { ...row, marginTop: 18 } },
          h(
            'button',
            {
              type: 'button',
              onClick: save,
              disabled,
              style: { ...button, opacity: disabled ? 0.5 : 1 },
            },
            busy ? '保存中…' : '保存',
          ),
          note === null ? null : h('span', { style: { fontSize: 12, opacity: 0.75 } }, note),
        ),
      )
    }

    const whaleIcon = (size = 16) =>
      h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, style: { flex: 'none', display: 'block' } },
        h('path', {
          d: 'M2 8.5c0-3 2.4-5.3 5.6-5.3 3.1 0 5.4 2 5.4 4.7 0 2.4-1.9 4-4.4 4-1.2 0-1.9-.3-2.6-.8L4 12.3l.5-1.6C3.5 10 2 9.5 2 8.5Z',
          stroke: 'currentColor',
          strokeWidth: 1.2,
        }),
        h('circle', { cx: 6.2, cy: 7.6, r: 0.8, fill: 'currentColor' }),
        h('path', { d: 'M9.6 6.4c.6.5 1.5.5 2.1 0M9.8 9c.5.4 1.3.4 1.8 0', stroke: 'currentColor', strokeWidth: 0.9, strokeLinecap: 'round' }),
      )

    // -------------------------------------------------------- harness 对比 --
    // 给其他用户看的透明说明：同一套 DSH 上几个预设/harness 的模型侧开销量级，
    // 以及本插件具体改了哪些默认值。这里给的是典型场景下的估算范围，不绑定
    // 某一台机器；实际值取决于 DSH 版本、profile 已装插件、技能目录、AGENTS
    // 内容和模型窗口，不能当作公平跑分。
    const COMPARE_COLORS = {
      whalechan: '#4f8cff',
      ptc: '#f59e0b',
      pi: '#34d399',
      hermes: '#a78bfa',
    }

    // 图表的原始量级（典型估算）；数值用于画条，文本用于展示范围。
    const COMPARE_SPECS = [
      {
        key: 'whalechan',
        name: '🐟 鲸鱼娘',
        badge: '本插件',
        role: '19 常用工具 + 默认 MCP + 人设 / 早压缩',
        tokens: [18, 30],
        tokensText: '18–30K',
        step: [0.4, 1.2],
        stepText: '0.4–1.2K',
        tools: '19 个常用工具 + 默认 MCP',
        bigTool: '20+',
        toolUnit: '常用工具 + MCP',
        calls: '1–2 次 / 步',
        skills: '全量 · ≤150 字',
        triggerText: '50% 窗口（约 500K）',
        retainText: '尾部留约 25K',
        trigger: 0.5,
      },
      {
        key: 'ptc',
        name: 'PTC 预设',
        badge: 'Web 默认',
        role: 'run_code 打包工具调用，复杂编排强',
        tokens: [40, 55],
        tokensText: '40–55K',
        step: [1.2, 2],
        stepText: '1.2–2K',
        tools: '1 个 run_code',
        bigTool: '1',
        toolUnit: '个 run_code 入口',
        calls: '2–4 次打包 / 步',
        skills: '全量 · ≤500 字',
        triggerText: '80% 窗口（约 800K）',
        retainText: '尾部留约 160K',
        trigger: 0.8,
      },
      {
        key: 'pi',
        name: 'Pi',
        badge: '极简',
        role: '4 个基础工具、懒加载技能、无重型内建',
        tokens: [2, 5],
        tokensText: '2–5K',
        step: [0.2, 0.9],
        stepText: '<1K',
        tools: '4 个基础工具',
        bigTool: '4',
        toolUnit: '个基础工具',
        calls: '1 次 / 步',
        skills: '懒加载 · 一行菜单',
        triggerText: '无重型内建压缩',
        retainText: '依靠小上下文',
        trigger: null,
      },
      {
        key: 'hermes',
        name: 'Hermes',
        badge: '网关',
        role: '模型路由 + 内建压缩 + 按需挂工具',
        tokens: [15, 30],
        tokensText: '15–30K',
        step: [0.8, 1],
        stepText: '0.8–1K',
        tools: '按任务 / 配置挂载',
        bigTool: '按需',
        toolUnit: '挂载工具',
        calls: '1–2 次 / 步',
        skills: '按需加载',
        triggerText: '50% 窗口（lean 尾部）',
        retainText: '尾部留约 25K',
        trigger: 0.5,
      },
    ]

    const COMPARE_BY_KEY = Object.fromEntries(COMPARE_SPECS.map((spec) => [spec.key, spec]))

    // 插件改前 / 改后（字符数与配置值），条形长度按“改后 / 改前”画。
    const SURFACE_GAINS = [
      { label: '工具 schema', before: 88.2, after: 42.6, unit: 'KB', digits: 1 },
      { label: '系统提示段', before: 34.7, after: 10.8, unit: 'KB', digits: 1 },
      { label: '技能目录', before: 38.9, after: 5.8, unit: 'KB', digits: 1 },
      { label: '压缩后保留尾部', before: 160, after: 25, unit: 'K', digits: 0 },
    ]

    const TUNING_ROWS = [
      ['工具表面 / 去重', 'standard 工具行全继承：schema + tool:* 指导 + CUA/UI 说明多层', '每 Agent 19 常用工具 + 默认 MCP，其余隐藏 + 系统段只留身份/人设/MCP 等（lib/surface.js）', '同一工具只在 schema 出现一份，固定前缀明显缩短'],
      ['压缩触发阈值', 'thresholdRatio 0.8（1M 窗口约 80 万）', 'thresholdRatio 0.5（约 50 万，对齐 Hermes）', '长会话提前封顶，避免一路涨到 80 万'],
      ['压缩后保留尾部', 'retainRatio 0.16（1M 窗口约 15.5 万）', 'retainTokens 25000（Hermes lean 尾部约 25K）', '压完不再背超大尾巴'],
      ['摘要上限 / headroom', '默认 maxTokens 65536 / headroom 65536', 'maxTokens 8192 / headroomTokens 16384', '摘要更短，压力预算更合理'],
      ['工具结果裁剪', '8192 / head 4096 / tail 1024 字符', '4096 / head 2048 / tail 512 字符', '压缩时大结果裁得更短'],
      ['工具输出预算', 'read 2000 行 / 2000 字符 / 51200 字节；pwsh 提醒较少', 'read 400 行 / 1000 字符 / 12288 字节；提示词禁止整文件与全量输出', '控制约占每步新增 53%–67% 的工具结果'],
      ['技能目录描述', 'catalogDescriptionMaxLength 500（约 39KB）', '150（典型约 6KB，约省数 K token/请求）', '降低每次请求的固定前缀'],
      ['执行方式', '默认 PTC run_code 批量打包', '鲸鱼娘预设走原生工具调用', '避免单步把多个工具输出合并，降低单步增量'],
      ['人设', '无', '鲸鱼娘人设 + 表情包', '能力不打折，增加陪伴'],
    ]

    const tableCell = { padding: '6px 8px', borderBottom: '1px solid rgba(128,128,128,.22)', verticalAlign: 'top', textAlign: 'left' }
    const tableHead = { ...tableCell, fontWeight: 600, fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap' }

    function ComparePanel(props) {
      const active = props?.active !== false
      const [usage, setUsage] = React.useState(null)
      React.useEffect(() => {
        if (!active) return
        let alive = true
        setUsage(null)
        api(USAGE_API, 'GET')
          .then((data) => {
            if (alive) setUsage(data)
          })
          .catch((error) => {
            if (alive) setUsage({ available: false, reason: error.message })
          })
        return () => {
          alive = false
        }
      }, [active])

      const card = {
        border: '1px solid rgba(128,128,128,.25)',
        borderRadius: 12,
        padding: '12px 14px',
        background: 'rgba(128,128,128,.045)',
        minWidth: 0,
      }
      const track = {
        position: 'relative',
        height: 12,
        borderRadius: 999,
        background: 'rgba(128,128,128,.16)',
        overflow: 'hidden',
        minWidth: 0,
      }
      const sectionHead = (title, hint) =>
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 10 } },
          h('div', { style: { fontSize: 14, fontWeight: 600 } }, title),
          hint ? h('div', { style: { fontSize: 11, opacity: 0.55 } }, hint) : null,
        )
      const legend = h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 12px', fontSize: 11, opacity: 0.75 } },
        ...COMPARE_SPECS.map((spec) =>
          h(
            'span',
            { key: spec.key, style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
            h('span', { style: { width: 8, height: 8, borderRadius: 999, background: COMPARE_COLORS[spec.key], flex: 'none' } }),
            h('span', { style: { fontWeight: spec.key === 'whalechan' ? 600 : 400 } }, spec.name),
            h('span', { style: { opacity: 0.55 } }, spec.badge),
          ),
        ),
      )

      const live = usage !== null && usage.available === true ? usage : null
      const formatK = (tokens) => `${(Number(tokens) / 1000).toFixed(1)}K`
      const formatInt = (value) => Number(value).toLocaleString('en-US')
      const actualStartupK = live && Number.isFinite(live.startupTokens?.median) ? live.startupTokens.median / 1000 : null
      const actualStepK = live && Number.isFinite(live.stepTokens?.median) ? live.stepTokens.median / 1000 : null
      const estimateSpec = COMPARE_BY_KEY.whalechan
      const rangeNote = (value, range, text) => {
        if (!Number.isFinite(value)) return ''
        if (value < range[0] * 1000) return `低于典型估算 ${text}`
        if (value > range[1] * 1000) return `高于典型估算 ${text}`
        return `在典型估算 ${text} 内`
      }
      const metricTile = (label, value, hint) =>
        h(
          'div',
          { style: { border: '1px solid rgba(128,128,128,.2)', borderRadius: 8, padding: '7px 9px', background: 'rgba(128,128,128,.035)', minWidth: 0 } },
          h('div', { style: { fontSize: 10, opacity: 0.6 } }, label),
          h('div', { style: { fontSize: 18, fontWeight: 700, margin: '2px 0', fontVariantNumeric: 'tabular-nums' } }, value),
          h('div', { style: { fontSize: 10, opacity: 0.6, lineHeight: 1.5 } }, hint),
        )

      const rangeRow = (spec, range, scaleMax, text, actual = null) => {
        const [low, high] = range
        const left = Math.min(100, Math.max(0, (low / scaleMax) * 100))
        const width = Math.max(1.5, Math.min(100 - left, ((high - low) / scaleMax) * 100))
        const color = COMPARE_COLORS[spec.key]
        const markerLeft = Number.isFinite(actual) ? Math.min(100, Math.max(0, (actual / scaleMax) * 100)) : null
        const marker =
          markerLeft === null
            ? null
            : h('div', {
                title: `${spec.name} 本机实测中位 ${actual.toFixed(1)}`,
                style: {
                  position: 'absolute',
                  left: `${markerLeft}%`,
                  top: 0,
                  bottom: 0,
                  width: 2,
                  marginLeft: -1,
                  borderRadius: 2,
                  background: '#f8fafc',
                  boxShadow: '0 0 0 1px rgba(15,23,42,.55)',
                  zIndex: 2,
                },
              })
        return h(
          'div',
          { key: spec.key, style: { display: 'grid', gridTemplateColumns: 'minmax(80px, 104px) minmax(0, 1fr) 62px', alignItems: 'center', gap: 8, margin: '7px 0' } },
          h(
            'div',
            { style: { minWidth: 0 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: spec.key === 'whalechan' ? 600 : 500 } },
              h('span', { style: { width: 8, height: 8, borderRadius: 999, background: color, flex: 'none' } }),
              h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, spec.name),
            ),
            h('div', { style: { fontSize: 10, opacity: 0.5, paddingLeft: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: spec.role }, spec.role),
          ),
          h(
            'div',
            { style: track, title: `${spec.name} ${text}${markerLeft === null ? '' : ` · 本机实测中位 ${actual.toFixed(1)}K`}` },
            h('div', {
              style: {
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: `${left}%`,
                width: `${width}%`,
                borderRadius: 999,
                background: color,
                opacity: spec.key === 'whalechan' ? 0.95 : 0.7,
              },
            }),
            marker,
          ),
          h('div', { style: { fontSize: 12, fontWeight: 600, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, text),
        )
      }

      const sortedByTokens = [...COMPARE_SPECS].sort((a, b) => a.tokens[0] - b.tokens[0])
      const sortedByStep = [...COMPARE_SPECS].sort((a, b) => a.step[0] - b.step[0])

      const priceChart = h(
        'div',
        { style: card },
        sectionHead('起步上下文', '每次请求固定带上的前缀（K token，典型估算；白线为本机实测中位）'),
        ...sortedByTokens.map((spec) =>
          rangeRow(spec, spec.tokens, 60, spec.tokensText, spec.key === 'whalechan' ? actualStartupK : null),
        ),
      )

      const stepChart = h(
        'div',
        { style: card },
        sectionHead('每一步新增', 'K token / 步'),
        ...sortedByStep.map((spec) =>
          rangeRow(spec, spec.step, 2.4, spec.stepText, spec.key === 'whalechan' ? actualStepK : null),
        ),
      )

      const toolTiles = h(
        'div',
        { style: { ...card, display: 'flex', flexDirection: 'column' } },
        sectionHead('模型工具入口', '模型实际看到的工具数量'),
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, flex: 1 } },
          ...COMPARE_SPECS.map((spec) => {
            const color = COMPARE_COLORS[spec.key]
            const liveTools = spec.key === 'whalechan' && live !== null ? live.tools : null
            const big = liveTools === null ? spec.bigTool : String(liveTools.median)
            const unit = liveTools === null ? spec.toolUnit : '实测 · 常用 + MCP'
            const detail =
              liveTools === null
                ? `${spec.calls} · 技能 ${spec.skills}`
                : `${String(liveTools.base)} 基础 + ${String(liveTools.mcp)} MCP + ${String(liveTools.resource)} 资源`
            return h(
              'div',
              {
                key: spec.key,
                style: {
                  border: '1px solid rgba(128,128,128,.22)',
                  borderLeft: `3px solid ${color}`,
                  borderRadius: 8,
                  padding: '8px 10px',
                  background: spec.key === 'whalechan' ? 'rgba(79,140,255,.08)' : 'rgba(128,128,128,.03)',
                  minWidth: 0,
                },
              },
              h('div', { style: { fontSize: 11, opacity: 0.65, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, spec.name),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'baseline', gap: 4, margin: '2px 0' } },
                h('span', { style: { fontSize: big.length > 2 ? 18 : 22, fontWeight: 700, color, lineHeight: 1.15 } }, big),
                h('span', { style: { fontSize: 10, opacity: 0.65 } }, unit),
              ),
              h('div', { style: { fontSize: 10, opacity: 0.6, lineHeight: 1.55 } }, detail),
            )
          }),
        ),
      )

      const compression = h(
        'div',
        { style: card },
        sectionHead('压缩何时触发', '1M 上下文窗口示意：竖线为触发点，右侧阴影区为触发后的区间'),
        ...['ptc', 'hermes', 'whalechan', 'pi'].map((key) => {
          const spec = COMPARE_BY_KEY[key]
          const color = COMPARE_COLORS[key]
          if (spec.trigger === null) {
            return h(
              'div',
              { key, style: { display: 'grid', gridTemplateColumns: 'minmax(80px, 104px) minmax(0, 1fr)', alignItems: 'center', gap: 8, margin: '7px 0' } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 500 } },
                h('span', { style: { width: 8, height: 8, borderRadius: 999, background: color, flex: 'none' } }), spec.name),
              h(
                'div',
                null,
                h('div', { style: track },
                  h('div', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: '18%', borderRadius: 999, background: color, opacity: 0.55 } }),
                ),
                h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 10, opacity: 0.6, marginTop: 4 } },
                  h('span', null, spec.triggerText), h('span', null, spec.retainText)),
              ),
            )
          }
          const pct = Math.round(spec.trigger * 100)
          return h(
            'div',
            { key, style: { display: 'grid', gridTemplateColumns: 'minmax(80px, 104px) minmax(0, 1fr)', alignItems: 'center', gap: 8, margin: '9px 0' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: key === 'whalechan' ? 600 : 500 } },
              h('span', { style: { width: 8, height: 8, borderRadius: 999, background: color, flex: 'none' } }),
              h('span', null, spec.name),
            ),
            h(
              'div',
              null,
              h(
                'div',
                { style: { ...track, overflow: 'visible' } },
                h('div', { style: { position: 'absolute', left: `${pct}%`, right: 0, top: 0, bottom: 0, borderRadius: '0 999px 999px 0', background: 'rgba(239,68,68,.14)' } }),
                h('div', { style: { position: 'absolute', left: `${pct}%`, top: -3, bottom: -3, width: 2, marginLeft: -1, borderRadius: 2, background: color } }),
                h('div', { style: { position: 'absolute', left: 0, top: 3, bottom: 3, width: `${pct}%`, borderRadius: 999, background: color, opacity: 0.45 } }),
              ),
              h(
                'div',
                { style: { display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 10, opacity: 0.65, marginTop: 4 } },
                h('span', null, `${pct}% 触发 · ${spec.triggerText.replace(/^[^（]*/, '').replace(/[（）]/g, '') || spec.triggerText}`),
                h('span', null, spec.retainText),
              ),
            ),
          )
        }),
      )

      const usageBody =
        live !== null
          ? h(
              'div',
              null,
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.75, lineHeight: 1.65 } },
                `最近 ${String(live.sessions)} 个鲸鱼娘会话 · ${String(live.steps)} 步${live.models?.length ? ` · ${live.models.join(' / ')}` : ''}${live.contextWindow ? ` · 窗口 ${formatInt(live.contextWindow)}` : ''}`,
              ),
              h(
                'div',
                { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, margin: '8px 0' } },
                metricTile(
                  '起步上下文（实测）',
                  `${formatK(live.startupTokens.median)} token`,
                  `中位 · 范围 ${formatK(live.startupTokens.min)}–${formatK(live.startupTokens.max)}`,
                ),
                metricTile(
                  '每步新增（实测）',
                  live.stepTokens.count > 0 ? `${formatK(live.stepTokens.median)} token` : '—',
                  live.stepTokens.count > 0 ? `中位 · p90 ${formatK(live.stepTokens.p90)}` : '单步会话暂无差值',
                ),
                metricTile(
                  '模型工具入口（实测）',
                  `${String(live.tools.median)} 个`,
                  `${String(live.tools.base)} 基础 + ${String(live.tools.mcp)} MCP + ${String(live.tools.resource)} 资源`,
                ),
                metricTile(
                  '固定字符量（实测）',
                  `schema ${String(live.schemaKB)}KB`,
                  `系统段 ${String(live.systemKB)}KB${live.skillKB === null ? '' : ` · 技能目录 ${String(live.skillKB)}KB`}`,
                ),
              ),
              h(
                'div',
                { style: { fontSize: 11, opacity: 0.6, lineHeight: 1.65 } },
                `白线 = 本机实测中位：起步${rangeNote(live.startupTokens.median, estimateSpec.tokens, estimateSpec.tokensText)}，每步${rangeNote(live.stepTokens.median, estimateSpec.step, estimateSpec.stepText)}。`,
              ),
            )
          : h(
              'div',
              { style: { fontSize: 12, opacity: 0.65, lineHeight: 1.6 } },
              usage === null
                ? '正在读本机最近鲸鱼娘会话用量…'
                : usage.reason === 'no-sessions'
                  ? '还没有本机鲸鱼娘会话记录；开一个鲸鱼娘会话后会在这里出现实测值，先看下面的典型估算。'
                  : usage.reason === 'zstd-unavailable'
                    ? '当前运行环境不支持 zstd，读不到本机会话日志；先看下面的典型估算。'
                    : `暂时读不到本机用量（${String(usage.reason ?? '读取失败')}），先看下面的典型估算。`,
            )

      const usageCard = h(
        'div',
        { style: card },
        sectionHead('本机实测', '读本机最近的鲸鱼娘会话日志（只在本机页面展示，不上传）'),
        usageBody,
      )

      const tuning = h(
        'div',
        { style: card },
        sectionHead('本插件实改（相对 standard 默认）', '灰底 = 改前长度，蓝条 = 改后长度'),
        ...SURFACE_GAINS.map((item) => {
          const ratio = Math.max(0.02, item.after / item.before)
          const saved = Math.round((1 - ratio) * 100)
          const format = (value) => `${value.toFixed(item.digits)}${item.unit}`
          return h(
            'div',
            { key: item.label, style: { margin: '10px 0' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, fontSize: 12, marginBottom: 5 } },
              h('span', { style: { fontWeight: 500 } }, item.label),
              h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontVariantNumeric: 'tabular-nums', opacity: 0.85 } },
                h('span', null, `${format(item.before)} → ${format(item.after)}`),
                h('span', { style: { fontSize: 10, fontWeight: 600, color: '#22c55e', background: 'rgba(34,197,94,.12)', borderRadius: 999, padding: '1px 6px' } }, `−${saved}%`),
              ),
            ),
            h(
              'div',
              { style: { ...track, height: 9, overflow: 'hidden' } },
              h('div', { style: { position: 'absolute', inset: 0, background: 'rgba(128,128,128,.28)' } }),
              h('div', { style: { position: 'absolute', left: 0, top: 0, bottom: 0, width: `${ratio * 100}%`, background: '#4f8cff', borderRadius: 999 } }),
            ),
          )
        }),
        h(
          'div',
          { style: { fontSize: 11, opacity: 0.6, lineHeight: 1.65, marginTop: 2 } },
          '同一工具只在 request/header.tools 的 schema 出现一份；系统段只留身份、人设、文件引用、运行时来源与 MCP 服务器说明（按当前默认 MCP 估算）。',
        ),
      )

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13, lineHeight: 1.6, maxWidth: 980 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 16, fontWeight: 600 } }, 'harness 对比'),
          h('div', { style: { fontSize: 11, opacity: 0.55 } }, '典型量级估算 · 非公平跑分'),
        ),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.65 } },
          '同一套 DeepSeek Harness 上，几个预设 / harness 每轮典型带多少上下文，以及鲸鱼娘插件做了哪些精简；安装后上方会读本机最近会话给出实测。',
        ),
        legend,
        usageCard,
        priceChart,
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10, alignItems: 'stretch' } },
          stepChart,
          toolTiles,
        ),
        compression,
        tuning,
        h(
          'details',
          { style: { ...card, padding: '10px 14px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: 13, fontWeight: 600, userSelect: 'none' } }, '本插件做了哪些调优（展开明细）'),
          h(
            'div',
            { style: { overflowX: 'auto', marginTop: 8 } },
            h(
              'table',
              { style: { borderCollapse: 'collapse', width: '100%', fontSize: 12, minWidth: 680 } },
              h('thead', null, h('tr', null, ...['调优项', '默认 / 之前', '现在', '目的'].map((x) => h('th', { key: x, style: tableHead }, x)))),
              h(
                'tbody',
                null,
                ...TUNING_ROWS.map((row) =>
                  h('tr', { key: row[0] }, ...row.map((cell, index) => h(index === 0 ? 'th' : 'td', { key: String(index), style: index === 0 ? { ...tableCell, fontWeight: 400, opacity: 0.65, whiteSpace: 'nowrap' } : tableCell }, cell))),
                ),
              ),
            ),
          ),
        ),
        h(
          'div',
          { style: { fontSize: 11, opacity: 0.55, lineHeight: 1.65 } },
          '实际值随 DSH 版本、已装插件、技能数量、AGENTS 内容与模型窗口浮动；表面守卫只作用于鲸鱼娘预设，不改其他预设与 profile。Pi / Hermes 为外部参考。',
        ),
      )
    }

    /** SKILL.md 去掉 frontmatter：name/description 上面已经显示过一遍了。 */
    function skillBodyOf(content) {
      if (typeof content !== 'string') return ''
      return content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim()
    }

    // ------------------------------------------------------ Markdown 渲染 --
    // 客户端 bundle 只能 require 宿主暴露的模块，所以不引外部依赖；这里只实现
    // SKILL.md 用得到的语法子集：标题 / 列表 / 代码块 / 引用 / 表格 / 行内强调。
    // 全部产出 React 元素，不走 innerHTML，正文里的 HTML 标签一律当纯文本。

    /** 行内语法：`code`、**bold**、*italic*、[text](url)（只放行 http/https）。 */
    function inlineMd(text, keyPrefix) {
      const out = []
      const pattern = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_|\[[^\]]+\]\([^)\s]+\))/g
      const prefix = keyPrefix ?? 'i'
      let last = 0
      let n = 0
      let match = pattern.exec(text)
      while (match !== null) {
        if (match.index > last) out.push(text.slice(last, match.index))
        const token = match[0]
        const key = `${prefix}-${n++}`
        if (token.startsWith('`')) {
          out.push(
            h(
              'code',
              { key, style: { padding: '1px 4px', borderRadius: 4, background: 'rgba(128,128,128,.18)', fontSize: 12 } },
              token.slice(1, -1),
            ),
          )
        } else if (token.startsWith('**') || token.startsWith('__')) {
          out.push(h('strong', { key, style: { fontWeight: 600 } }, token.slice(2, -2)))
        } else if (token.startsWith('[')) {
          const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token)
          const href = link === null ? '' : link[2]
          out.push(
            /^https?:\/\//i.test(href)
              ? h(
                  'a',
                  { key, href, target: '_blank', rel: 'noreferrer noopener', style: { color: 'inherit', textDecoration: 'underline' } },
                  inlineMd(link[1], key),
                )
              : h('span', { key }, link === null ? token : link[1]),
          )
        } else {
          out.push(h('em', { key }, token.slice(1, -1)))
        }
        last = match.index + token.length
        match = pattern.exec(text)
      }
      if (last < text.length) out.push(text.slice(last))
      return out
    }

    /** 按行切块渲染 Markdown，返回 React 元素数组。 */
    function renderMarkdown(source, keyPrefix) {
      const prefix = keyPrefix ?? 'md'
      const lines = String(source ?? '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
      const blocks = []
      let i = 0
      let n = 0
      while (i < lines.length) {
        const line = lines[i]
        if (/^\s*$/.test(line)) {
          i += 1
          continue
        }
        const key = `${prefix}-${n++}`

        // 代码块（```lang ... ```）
        if (/^\s*```/.test(line)) {
          i += 1
          const buf = []
          while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
            buf.push(lines[i])
            i += 1
          }
          i += 1
          blocks.push(
            h(
              'pre',
              {
                key,
                style: {
                  margin: '8px 0',
                  padding: '8px 10px',
                  borderRadius: 6,
                  background: 'rgba(128,128,128,.12)',
                  fontSize: 12,
                  lineHeight: 1.55,
                  overflowX: 'auto',
                },
              },
              h('code', null, buf.join('\n')),
            ),
          )
          continue
        }

        // 标题
        const heading = /^(#{1,6})\s+(.*)$/.exec(line)
        if (heading !== null) {
          const level = heading[1].length
          blocks.push(
            h(
              'div',
              {
                key,
                style: {
                  margin: '12px 0 5px',
                  fontWeight: 600,
                  fontSize: level <= 1 ? 17 : level === 2 ? 15 : 13.5,
                  lineHeight: 1.45,
                },
              },
              inlineMd(heading[2], key),
            ),
          )
          i += 1
          continue
        }

        // 分隔线
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
          blocks.push(h('hr', { key, style: { border: 0, borderTop: '1px solid rgba(128,128,128,.35)', margin: '10px 0' } }))
          i += 1
          continue
        }

        // 表格（首行表头 + 分隔行 + 数据行）
        if (/^\s*\|/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
          const cellsOf = (row) =>
            row
              .trim()
              .replace(/^\|/, '')
              .replace(/\|$/, '')
              .split('|')
              .map((cell) => cell.trim())
          const head = cellsOf(line)
          i += 2
          const rows = []
          while (i < lines.length && /^\s*\|/.test(lines[i])) {
            rows.push(cellsOf(lines[i]))
            i += 1
          }
          const cellStyle = { padding: '4px 8px', borderBottom: '1px solid rgba(128,128,128,.25)', textAlign: 'left', fontSize: 12, lineHeight: 1.55 }
          blocks.push(
            h(
              'div',
              { key, style: { margin: '8px 0', overflowX: 'auto' } },
              h(
                'table',
                { style: { borderCollapse: 'collapse', width: '100%' } },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    ...head.map((cell, ci) =>
                      h(
                        'th',
                        { key: `${key}-h${ci}`, style: { ...cellStyle, fontWeight: 600, borderBottom: '1px solid rgba(128,128,128,.45)' } },
                        inlineMd(cell, `${key}-h${ci}`),
                      ),
                    ),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  ...rows.map((cells, ri) =>
                    h(
                      'tr',
                      { key: `${key}-r${ri}` },
                      ...cells.map((cell, ci) =>
                        h('td', { key: `${key}-r${ri}c${ci}`, style: cellStyle }, inlineMd(cell, `${key}-r${ri}c${ci}`)),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          )
          continue
        }

        // 引用块
        if (/^\s*>/.test(line)) {
          const buf = []
          while (i < lines.length && /^\s*>/.test(lines[i])) {
            buf.push(lines[i].replace(/^\s*>\s?/, ''))
            i += 1
          }
          blocks.push(
            h(
              'blockquote',
              { key, style: { margin: '8px 0', paddingLeft: 10, borderLeft: '3px solid rgba(128,128,128,.4)', opacity: 0.9 } },
              ...renderMarkdown(buf.join('\n'), `${key}-q`),
            ),
          )
          continue
        }

        // 列表（嵌套只靠缩进给左边距）
        if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
          const items = []
          while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
            const item = /^(\s*)([-*+]|\d+\.)\s+(.*)$/.exec(lines[i])
            items.push({ indent: Math.floor(item[1].replace(/\t/g, '  ').length / 2), marker: item[2], text: item[3] })
            i += 1
          }
          blocks.push(
            h(
              'div',
              { key, style: { margin: '6px 0', display: 'flex', flexDirection: 'column', gap: 3 } },
              ...items.map((item, ii) =>
                h(
                  'div',
                  { key: `${key}-l${ii}`, style: { display: 'flex', gap: 6, paddingLeft: item.indent * 14, lineHeight: 1.65 } },
                  h('span', { style: { opacity: 0.6, flex: '0 0 auto' } }, /^\d/.test(item.marker) ? item.marker : '•'),
                  h('span', { style: { flex: 1, minWidth: 0 } }, inlineMd(item.text, `${key}-l${ii}`)),
                ),
              ),
            ),
          )
          continue
        }

        // 段落：连续非空、且不是块级起点的行
        const buf = [line]
        i += 1
        while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^\s*(#{1,6}\s|```|>|\||([-*+]|\d+\.)\s)/.test(lines[i])) {
          buf.push(lines[i])
          i += 1
        }
        blocks.push(h('div', { key, style: { margin: '6px 0', lineHeight: 1.7 } }, inlineMd(buf.join(' '), key)))
      }
      return blocks
    }

    /** 技能面板：左侧列表，右侧按 Markdown 样式渲染选中 skill 的 SKILL.md。 */
    function SkillsPanel(props) {
      const active = props?.active === true
      const [data, setData] = React.useState(null)
      const [note, setNote] = React.useState('')
      // 当前选中的目录名 + 详情缓存（同一条目只请求一次）
      const [selected, setSelected] = React.useState('')
      const [details, setDetails] = React.useState({})
      const load = React.useCallback(() => {
        return api(SKILLS_API, 'GET')
          .then((next) => {
            setData(next)
            setDetails({})
            setNote('')
          })
          .catch((error) => setNote(`读取失败：${error.message}`))
      }, [])
      React.useEffect(() => {
        if (active) load()
      }, [active, load])

      const restore = async (dir) => {
        try {
          const next = await api(SKILLS_API, 'POST', { action: 'restore', name: dir })
          setData(next)
          setNote(`已恢复：${dir}`)
        } catch (error) {
          setNote(`恢复失败：${error.message}`)
        }
      }

      // 点列表项就切换右侧正文；正文按目录名缓存，选过的条目不重复拉。
      const select = async (dir) => {
        if (selected === dir) return
        setSelected(dir)
        if (details[dir] !== undefined) return
        setDetails((prev) => ({ ...prev, [dir]: null }))
        try {
          const next = await api(SKILLS_API, 'POST', { action: 'detail', name: dir })
          setDetails((prev) => ({ ...prev, [dir]: next.skill }))
        } catch (error) {
          setDetails((prev) => ({ ...prev, [dir]: { error: error.message } }))
        }
      }

      /** 右栏：没选 / 读取中 / 失败 / 按 Markdown 样式渲染的正文。 */
      const detailPane = () => {
        if (selected === '') {
          return h('div', { style: { fontSize: 12, opacity: 0.55, padding: '6px 2px' } }, '← 从左边选一个 skill 看正文')
        }
        const detail = details[selected]
        if (detail === null) return h('div', { style: { fontSize: 12, opacity: 0.6 } }, '读取中…')
        if (detail === undefined) return null
        if (detail.error) return h('div', { style: { fontSize: 12, opacity: 0.8 } }, `读取失败：${detail.error}`)
        const meta = skills.find((item) => item.dir === selected)
        const body = skillBodyOf(detail.content)
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 15, fontWeight: 600 } }, detail.name),
            meta === undefined ? null : h('span', { style: { fontSize: 11, opacity: 0.6 } }, meta.state),
            meta === undefined ? null : h('span', { style: { fontSize: 11, opacity: 0.55 } }, `用了 ${String(meta.use_count)} 次`),
          ),
          detail.description === '' ? null : h('div', { style: { fontSize: 12, opacity: 0.75 } }, detail.description),
          h('div', { style: { fontSize: 11, opacity: 0.45, wordBreak: 'break-all' } }, detail.path),
          detail.files.length === 0
            ? null
            : h('div', { style: { fontSize: 11, opacity: 0.6, lineHeight: 1.7 } }, `附属文件：${detail.files.join(' · ')}`),
          h('hr', { style: { border: 0, borderTop: '1px solid rgba(128,128,128,.25)', margin: '4px 0 2px' } }),
          body === ''
            ? h('div', { style: { fontSize: 12, opacity: 0.55 } }, '（SKILL.md 正文是空的）')
            : h('div', { style: { fontSize: 13 } }, ...renderMarkdown(body, `md-${selected}`)),
        )
      }

      const skills = data?.skills ?? []
      const archived = data?.archived ?? []
      const listItem = (skill) =>
        h(
          'div',
          {
            key: skill.dir,
            role: 'button',
            tabIndex: 0,
            title: '点一下在右侧看 SKILL.md 正文',
            onClick: () => void select(skill.dir),
            style: {
              display: 'flex',
              flexDirection: 'column',
              gap: 3,
              padding: '6px 8px',
              borderRadius: 6,
              cursor: 'pointer',
              border: '1px solid',
              borderColor: selected === skill.dir ? 'rgba(128,128,128,.55)' : 'rgba(128,128,128,.22)',
              background: selected === skill.dir ? 'rgba(128,128,128,.16)' : 'transparent',
            },
          },
          h(
            'div',
            { style: { display: 'flex', gap: 6, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('strong', { style: { fontWeight: 600 } }, skill.name),
            h('span', { style: { fontSize: 11, opacity: 0.6 } }, skill.state),
            h('span', { style: { fontSize: 11, opacity: 0.5 } }, `${String(skill.use_count)} 次`),
          ),
          skill.description === '' ? null : h('div', { style: { fontSize: 11.5, opacity: 0.7, lineHeight: 1.5 } }, skill.description),
        )

      return h(
        'div',
        { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, overflow: 'hidden' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
          h('div', { style: { fontSize: 16, fontWeight: 600 } }, `技能（自动沉淀）${data === null ? '' : ` ${String(skills.length)} 个`}`),
          h('button', { type: 'button', onClick: load, style: { ...button, padding: '4px 10px' } }, '刷新'),
        ),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.7, lineHeight: 1.6 } },
          '每 15 次模型请求步累计后，回合结束会另起后台子代理独立审查并沉淀 skill；14 天未用标为 stale，30 天未用挪进 .archive（可恢复）。目录只给 agent 写。',
          data?.skillsDir ? ` @ ${data.skillsDir}` : '',
        ),
        note === '' ? null : h('div', { style: { fontSize: 12, opacity: 0.8 } }, note),
        // 左右两栏：撑满面板剩余高度（flex: 1 + minHeight: 0），两栏各自滚动；
        // 别再钉 maxHeight —— 那会把两栏锁成半屏，明明还有空间也出内部滚动条。
        h(
          'div',
          { style: { flex: 1, minHeight: 0, display: 'flex', gap: 12, alignItems: 'stretch' } },
          h(
            'div',
            {
              style: {
                flex: '0 0 240px',
                maxWidth: 300,
                minHeight: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                overflowY: 'auto',
              },
            },
            skills.length === 0
              ? h('div', { style: { fontSize: 12, opacity: 0.55 } }, '（还没有沉淀出 skill）')
              : skills.map(listItem),
            archived.length === 0
              ? null
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 5, marginTop: 6 } },
                  h('div', { style: { fontSize: 12, fontWeight: 600 } }, `已归档 ${String(archived.length)} 个`),
                  ...archived.map((item) =>
                    h(
                      'div',
                      { key: item.dir, style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, opacity: 0.8 } },
                      h('span', { style: { flex: 1, wordBreak: 'break-all' } }, item.dir),
                      h('button', { type: 'button', onClick: () => restore(item.dir), style: { ...button, padding: '2px 7px', fontSize: 11.5 } }, '恢复'),
                    ),
                  ),
                ),
          ),
          h(
            'div',
            {
              style: {
                flex: 1,
                minWidth: 0,
                minHeight: 0,
                overflowY: 'auto',
                padding: '10px 12px',
                borderRadius: 8,
                border: '1px solid rgba(128,128,128,.22)',
                background: 'rgba(128,128,128,.05)',
              },
            },
            detailPane(),
          ),
        ),
      )
    }

    // ------------------------------------------------------------ Jo-肥鱼页签 --

    function JoFeiyuPanel(props) {
      const active = props?.active !== false
      const [data, setData] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [note, setNote] = React.useState('读取中…')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        if (!active) return
        let alive = true
        const load = async () => {
          try {
            const res = await api(JO_API, 'GET')
            if (!alive) return
            setData(res)
            setDraft((prev) =>
              prev === null
                ? {
                    enabled: res.config?.enabled === true,
                    whitelist: Array.isArray(res.config?.whitelist) ? res.config.whitelist.join('\n') : '',
                    prompt: res.config?.prompt ?? '',
                  }
                : prev,
            )
            setNote((prev) => (prev === '读取中…' ? null : prev))
          } catch (error) {
            if (alive) setNote(`读取失败：${error.message}`)
          }
        }
        void load()
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || document.visibilityState !== 'hidden') void load()
        }, 2500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [active])

      const act = async (action, extra) => {
        setBusy(true)
        setNote(null)
        try {
          const res = await api(JO_API, 'POST', { action, ...(extra || {}) })
          setData(res)
          if (action === 'save') {
            setDraft({
              enabled: res.config?.enabled === true,
              whitelist: Array.isArray(res.config?.whitelist) ? res.config.whitelist.join('\n') : '',
              prompt: res.config?.prompt ?? '',
            })
            setNote('已保存')
          }
          return res
        } catch (error) {
          setNote(`操作失败：${error.message}`)
          return null
        } finally {
          setBusy(false)
        }
      }

      const conf = data?.config ?? { enabled: false, whitelist: [], prompt: '' }
      const accounts = Array.isArray(data?.accounts) ? data.accounts : []
      const activity = Array.isArray(data?.activity) ? data.activity : []
      const current =
        draft === null
          ? { enabled: conf.enabled, whitelist: (conf.whitelist || []).join('\n'), prompt: conf.prompt || '' }
          : draft
      const setDraftField = (key, value) => setDraft({ ...current, [key]: value })
      const canSave = busy || draft === null

      const sectionTitle = (text, extra) =>
        h('div', { style: { fontSize: 15, fontWeight: 600, margin: '22px 0 6px', ...(extra || {}) } }, text)
      const hint = (text) => h('div', { style: { fontSize: 12.5, opacity: 0.65, lineHeight: 1.7, marginBottom: 8 } }, text)
      const smallButton = (label, onClick, extra) =>
        h(
          'button',
          {
            type: 'button',
            disabled: busy || extra?.disabled === true,
            onClick,
            style: { ...button, padding: '4px 12px', fontSize: 12, opacity: busy || extra?.disabled ? 0.5 : 1, ...(extra?.style || {}) },
          },
          label,
        )

      const renderAccount = (acc) => {
        const login = acc.login
        return h(
          'div',
          {
            key: acc.id,
            style: { border: '1px solid rgba(128,128,128,.28)', borderRadius: 8, padding: '10px 12px', marginBottom: 10 },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
            h('strong', { style: { fontSize: 14 } }, acc.name || acc.label || '新小号'),
            acc.uid
              ? h('span', { style: { fontSize: 12, opacity: 0.65 } }, `UID ${acc.uid}`)
              : h('span', { style: { fontSize: 12, opacity: 0.65 } }, '未登录'),
            acc.authenticated
              ? h(
                  'span',
                  { style: { fontSize: 11, padding: '1px 6px', borderRadius: 9, background: 'rgba(47,158,68,.16)', color: '#2f9e44' } },
                  '已绑定',
                )
              : null,
            h('span', { style: { flex: 1 } }),
            acc.authenticated
              ? smallButton(login ? '重新登录中…' : '重新登录', () => act('login-start', { accountId: acc.id }), { disabled: Boolean(login) })
              : login
                ? null
                : smallButton('扫码登录', () => act('login-start', { accountId: acc.id })),
            smallButton('移除', () => act('remove-account', { accountId: acc.id })),
          ),
          acc.lastError
            ? h('div', { style: { fontSize: 12, marginTop: 6, color: '#e5484d', wordBreak: 'break-word' } }, `最近错误：${acc.lastError}`)
            : null,
          acc.lastPollAt
            ? h('div', { style: { fontSize: 11, opacity: 0.55, marginTop: 4 } }, `最近检查：${timeOf(acc.lastPollAt) || acc.lastPollAt}`)
            : null,
          login
            ? h(
                'div',
                { style: { marginTop: 10, display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' } },
                login.qrDataUrl
                  ? h('img', {
                      src: login.qrDataUrl,
                      width: 168,
                      height: 168,
                      alt: 'B 站登录二维码',
                      style: { borderRadius: 6, background: '#fff', padding: 4, flex: 'none' },
                    })
                  : null,
                h(
                  'div',
                  { style: { fontSize: 12, lineHeight: 1.7, minWidth: 180, flex: 1 } },
                  h(
                    'div',
                    { style: { fontWeight: 600 } },
                    login.status === 'failed'
                      ? '登录失败'
                      : login.status === 'scanned'
                        ? '已扫码，请在手机上确认登录'
                        : '请用 B 站 App 扫码登录',
                  ),
                  login.url
                    ? h(
                        'div',
                        { style: { wordBreak: 'break-all', opacity: 0.7, marginTop: 4 } },
                        h(
                          'a',
                          { href: login.url, target: '_blank', rel: 'noreferrer', style: { color: 'inherit' } },
                          '在手机上打开登录链接',
                        ),
                      )
                    : null,
                  login.error ? h('div', { style: { color: '#e5484d', wordBreak: 'break-word' } }, login.error) : null,
                  h('div', { style: { opacity: 0.55, marginTop: 4 } }, '二维码几分钟内有效；过期或失败后再点一次「重新登录」。'),
                ),
              )
            : null,
        )
      }

      return h(
        'div',
        { style: { padding: '4px 2px', maxWidth: 620 } },
        h('div', { style: { fontSize: 16, fontWeight: 600, marginBottom: 6 } }, 'Jo-肥鱼'),
        hint(
          '把 B 站小号变成鲸鱼娘的替身：大号在视频评论区 @ 小号，小号收到后会在默认工作区新开一个鲸鱼娘会话处理任务，再把最终回答以小号身份回复到那条评论下。',
        ),

        sectionTitle('小号'),
        hint('每个小号用 bili-cli 独立登录（独立的凭证目录），可以绑多个。点「添加小号」后用 B 站 App 扫码。'),
        ...accounts.map(renderAccount),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 4 } },
          smallButton('＋ 添加小号（扫码登录）', () => act('login-start', {})),
          data?.polling ? h('span', { style: { fontSize: 12, opacity: 0.6 } }, '正在检查消息…') : null,
        ),

        sectionTitle('谁可以指挥小号（白名单）'),
        hint('填发送者 UID，每行一个或用逗号/空格分隔。只处理名单里 UID 的 @；留空 = 一条都不处理。'),
        h('textarea', {
          value: current.whitelist,
          disabled: busy || draft === null,
          rows: 3,
          placeholder: '例：\n38283369',
          onChange: (event) => setDraftField('whitelist', event.target.value),
          style: area,
        }),

        sectionTitle('面向哔哩哔哩的专用提示词'),
        hint(
          '只对 Jo-肥鱼 开的会话生效，作为最高优先级的补充系统提示词：跟鲸鱼娘人设或插件说明冲突时以这里为准。适合写回复语气、长度、格式、禁忌。',
        ),
        h('textarea', {
          value: current.prompt,
          disabled: busy || draft === null,
          maxLength: MAX_JO_PROMPT,
          rows: 8,
          placeholder: '例：\n用轻松一点的语气回复，先给结论，别超过 200 字。\n不确定的事直说不确定，别编。\n不要提到自己是 AI 或助手。',
          onChange: (event) => setDraftField('prompt', event.target.value),
          style: area,
        }),
        h(
          'div',
          { style: { fontSize: 12, opacity: 0.55, margin: '6px 0 0', textAlign: 'right' } },
          `${String(current.prompt.length)} / ${String(MAX_JO_PROMPT)}`,
        ),

        h(
          'label',
          { style: { display: 'flex', alignItems: 'center', gap: 8, margin: '16px 0 0', fontSize: 14, cursor: canSave ? 'default' : 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: current.enabled === true,
            disabled: canSave,
            onChange: (event) => setDraftField('enabled', event.target.checked),
          }),
          '启用 Jo-肥鱼（保存后开始轮询小号的 @ 消息）',
        ),
        h(
          'div',
          { style: { ...row, marginTop: 12, flexWrap: 'wrap' } },
          h(
            'button',
            { type: 'button', onClick: () => act('save', { enabled: current.enabled, whitelist: current.whitelist, prompt: current.prompt }), disabled: canSave, style: { ...button, opacity: canSave ? 0.5 : 1 } },
            busy ? '保存中…' : '保存',
          ),
          smallButton('立即检查一次', () => act('poll-now'), { disabled: conf.enabled !== true }),
          note === null ? null : h('span', { style: { fontSize: 12, opacity: 0.75 } }, note),
        ),
        hint(
          `提示：每个小号默认每 ${String(data?.poll?.intervalSeconds ?? 60)} 秒左右检查一次（±${String(data?.poll?.jitterPercent ?? 25)}% 随机抖动、小号间错开请求；触发风控/限流会退避重试，最长 ${String(Math.round((data?.poll?.maxBackoffSeconds ?? 900) / 60))} 分钟）。首次检查只把小号已有的 @ 消息标为已读、不回复历史消息，启用后再让大号发评论。`,
        ),

        sectionTitle('最近动态'),
        activity.length === 0
          ? h('div', { style: { fontSize: 13, opacity: 0.6 } }, '还没有记录。绑定小号、设置白名单并启用后，新收到的 @ 会出现在这里。')
          : h(
              'div',
              null,
              ...activity.map((item, index) => {
                const label = JO_STATUS_LABEL[item.status] || item.status
                const color =
                  item.status === 'failed' || item.status === 'poll-error'
                    ? '#e5484d'
                    : item.status === 'replied'
                      ? '#2f9e44'
                      : item.status === 'reply-hidden'
                        ? '#d97706'
                      : item.status === 'thinking' || item.status === 'replying' || item.status === 'queued'
                        ? '#4b8bf5'
                        : 'rgba(128,128,128,.6)'
                return h(
                  'div',
                  {
                    key: item.key || `${item.at}-${index}`,
                    style: { borderLeft: `3px solid ${color}`, padding: '4px 0 4px 8px', marginBottom: 8, fontSize: 12, lineHeight: 1.6 },
                  },
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'baseline' } },
                    h('span', { style: { fontWeight: 600, color } }, label),
                    h('span', { style: { opacity: 0.6 } }, timeOf(item.at) || item.at || ''),
                    item.accountName ? h('span', { style: { opacity: 0.75 } }, `@${item.accountName}`) : null,
                    item.senderName ? h('span', { style: { opacity: 0.75 } }, `← ${item.senderName}`) : null,
                  ),
                  item.comment ? h('div', { style: { opacity: 0.8, wordBreak: 'break-word' } }, `「${item.comment}」`) : null,
                  item.reply ? h('div', { style: { opacity: 0.9, wordBreak: 'break-word' } }, `→ ${item.reply}`) : null,
                  item.detail ? h('div', { style: { opacity: 0.6 } }, item.detail) : null,
                  item.error ? h('div', { style: { color: '#e5484d', wordBreak: 'break-word' } }, item.error) : null,
                  item.sessionId
                    ? h('div', { style: { opacity: 0.45, fontSize: 11, wordBreak: 'break-all' } }, `会话 ${item.sessionId}`)
                    : null,
                )
              }),
            ),
      )
    }

    /** 侧边栏正文：harness对比 / 技能 / 设置 / Jo-肥鱼。 */
    function WhalePanel() {
      const [tab, setTab] = React.useState('compare')
      const tabButton = (key, label) =>
        h(
          'button',
          {
            key,
            type: 'button',
            onClick: () => setTab(key),
            style: {
              ...button,
              padding: '4px 10px',
              opacity: tab === key ? 1 : 0.55,
              fontWeight: tab === key ? 600 : 400,
            },
          },
          label,
        )

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, font: 'inherit' } },
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6, padding: '10px 12px 0' } },
          tabButton('compare', 'harness对比'),
          tabButton('skills', '技能'),
          tabButton('jo', 'Jo-肥鱼'),
          tabButton('settings', '设置'),
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px 16px', display: tab === 'settings' ? 'block' : 'none' } },
          h(SettingsPanel, { active: tab === 'settings' }),
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px 16px', display: tab === 'compare' ? 'block' : 'none' } },
          h(ComparePanel, { active: tab === 'compare' }),
        ),
        // 技能页自己管滚动（左右两栏各滚各的），这层别再 overflowY: auto，
        // 否则会多出一条外层滚动条，把两栏高度压成半屏。
        h(
          'div',
          {
            style: {
              flex: 1,
              minHeight: 0,
              padding: '10px 12px 16px',
              display: tab === 'skills' ? 'flex' : 'none',
              flexDirection: 'column',
              overflow: 'hidden',
            },
          },
          h(SkillsPanel, { active: tab === 'skills' }),
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px 16px', display: tab === 'jo' ? 'block' : 'none' } },
          h(JoFeiyuPanel, { active: tab === 'jo' }),
        ),
      )
    }

    function timeOf(iso) {
      if (typeof iso !== 'string') return ''
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso)
      return m === null ? '' : `${m[2]}-${m[3]} ${m[4]}:${m[5]}`
    }

    /** main 面板的整页内容。 */
    function WhalePage() {
      return h(WhalePanel, null)
    }

    /** 侧栏图标：壳子传的是 { size, active }，不是裸数字。 */
    function PanelIcon(props) {
      return whaleIcon(typeof props?.size === 'number' ? props.size : 16)
    }

    /**
     * 0.2.1 的原生页面挂法：`sidebar.panellist` 出一个侧栏按钮（点了调
     * `layout.selectPanel(id)`），`main` 按同一个 id 出整页内容。
     *
     * 之前走的是 `sidebarRightTabs` + `sidebar.right.pane.tab`：那只注册了一个 tab
     * *类型*，可没人 open 一个该类型的 tab，右侧栏里就永远什么都不显示；
     * better-sidebar 那条也只是它底部工作台里的一个按钮。所以「加过页面」却谁也看不见。
     */
    function mountPanel(slots, disposers) {
      disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, WhalePage)))
      disposers.push(
        slots.inject('sidebar.panellist', () =>
          slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: PANEL_LABEL }, PanelIcon),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const disposers = []

        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return () => {}

        try {
          mountPanel(slots, disposers)
        } catch (error) {
          console.warn('whalechan: 面板挂载失败', error)
        }

        return () => {
          for (const dispose of disposers.reverse()) {
            try {
              dispose()
            } catch {
              // 安静收尾
            }
          }
        }
      },
    }
  },
})
