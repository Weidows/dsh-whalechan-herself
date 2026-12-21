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
 * 整页里分四个页签：🐟️の日记 / 主人的档案 / harness对比 / 设置（概率、来源、自定义设定、存储位置）。
 *
 * 页面不轮询，输入框先放本地草稿再显式保存：轮询 + 直接绑服务端值会把
 * 用户正在编辑的条目冲回去。活动流用低频轮询（8s），只在页面可见时跑。
 */
window.__ModuleLoader__.load({
  id: 'dsh-whalechan-herself',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const CONFIG_API = '/plugins/dsh-whalechan-herself/config.json'
    const DIARY_API = '/plugins/dsh-whalechan-herself/diary.json'
    const USAGE_API = '/plugins/dsh-whalechan-herself/usage.json'

    /** 侧栏图标和 main 面板靠这个 id 配对；带作者后缀，不跟别人的面板撞。 */
    const PANEL_ID = 'whalechan-diary-by-weidows'
    const PANEL_LABEL = '🐟鲸鱼娘'
    const STYLE_ID = 'whalechan-diary-style'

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
    const input = { ...area, resize: 'none' }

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
              memHome: data.memHome ?? '',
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
      const memHome = draft === null ? '' : draft.memHome
      const stickerSources = draft === null ? [] : draft.stickerSources
      const disabled = busy || draft === null
      const patch = (next) => setDraft({ chance: value, custom, memHome, stickerSources, ...next })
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
          const data = await api(CONFIG_API, 'POST', { chance: value, custom, memHome, stickerSources })
          if (Array.isArray(data.stickerSourceOptions)) setSourceOptions(data.stickerSourceOptions)
          setDraft({
            chance: data.chance,
            custom: data.custom ?? '',
            memHome: data.memHome ?? '',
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
        h('div', { style: { fontSize: 16, fontWeight: 600, margin: '28px 0 6px' } }, '🐟️の日记 位置'),
        h(
          'div',
          { style: { fontSize: 13, opacity: 0.7, lineHeight: 1.7, marginBottom: 10 } },
          '日记、主人的档案和表情包索引都存在这个目录（跨会话、跨项目共享，子目录 meme/ 放表情包索引）。支持 ~ 开头；留空用默认（$DSH_HOME/whalechan-herself，和 config.json 同一层）。改完对新会话生效。',
        ),
        h('input', {
          value: memHome,
          disabled,
          placeholder: '~/.dsh/whalechan-herself',
          onChange: (event) => patch({ memHome: event.target.value }),
          style: input,
        }),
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

    // ------------------------------------------------------------ 日记页面 --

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

    const TARGET_META = {
      diary: { title: '🐟️の日记', hint: '鲸鱼娘的记事本：常用工具、目录嵌套、图的存放规则、命名格式、服务器连接习惯、禁止的点、alias 叫法、教训。' },
      master: { title: '主人的档案', hint: '主人的稳定偏好：称呼、作息、禁忌（比如禁止打满 CPU/GPU）、喜欢的工作方式。' },
    }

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
        role: '20 常用工具 + 默认 MCP + 人设 / 日记 / 早压缩',
        tokens: [18, 30],
        tokensText: '18–30K',
        step: [0.4, 1.2],
        stepText: '0.4–1.2K',
        tools: '20 个常用工具 + 默认 MCP',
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
      ['工具表面 / 去重', 'standard 工具行全继承：schema + tool:* 指导 + CUA/UI 说明多层', '每 Agent 20 常用工具 + 默认 MCP，其余隐藏 + 系统段只留身份/人设/日记/MCP 等（lib/surface.js）', '同一工具只在 schema 出现一份，固定前缀明显缩短'],
      ['压缩触发阈值', 'thresholdRatio 0.8（1M 窗口约 80 万）', 'thresholdRatio 0.5（约 50 万，对齐 Hermes）', '长会话提前封顶，避免一路涨到 80 万'],
      ['压缩后保留尾部', 'retainRatio 0.16（1M 窗口约 15.5 万）', 'retainTokens 25000（Hermes lean 尾部约 25K）', '压完不再背超大尾巴'],
      ['摘要上限 / headroom', '默认 maxTokens 65536 / headroom 65536', 'maxTokens 8192 / headroomTokens 16384', '摘要更短，压力预算更合理'],
      ['工具结果裁剪', '8192 / head 4096 / tail 1024 字符', '4096 / head 2048 / tail 512 字符', '压缩时大结果裁得更短'],
      ['技能目录描述', 'catalogDescriptionMaxLength 500（约 39KB）', '150（典型约 6KB，约省数 K token/请求）', '降低每次请求的固定前缀'],
      ['执行方式', '默认 PTC run_code 批量打包', '鲸鱼娘预设走原生工具调用', '避免单步把多个工具输出合并，降低单步增量'],
      ['人设 / 记忆', '无', '鲸鱼娘人设 + 日记（2200 字）/ 档案（1375 字）+ 表情包', '能力不打折，增加陪伴与跨会话记忆'],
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
          '同一工具只在 request/header.tools 的 schema 出现一份；系统段只留身份、人设、日记、文件引用、运行时来源与 MCP 服务器说明（按当前默认 MCP 估算）。',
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

    /** 侧边栏正文。visible=false 时（better-sidebar 挂载但不显示）停掉轮询。 */
    function DiaryPanel(props) {
      const visible = props?.visible !== false
      const [tab, setTab] = React.useState('diary')
      const [data, setData] = React.useState(null)
      const [drafts, setDrafts] = React.useState(null) // { diary: [...], master: [...] } 本地编辑态
      const [note, setNote] = React.useState('读取中…')
      const [busy, setBusy] = React.useState(false)
      const [activity, setActivity] = React.useState([])

      const load = React.useCallback(() => {
        return api(DIARY_API, 'GET')
          .then((next) => {
            setData(next)
            setDrafts((prev) => prev ?? { diary: next.diary.entries, master: next.master.entries })
            setNote(null)
          })
          .catch((error) => setNote(`读取失败：${error.message}`))
      }, [])

      React.useEffect(() => {
        if (!visible) return
        load()
      }, [visible, load])

      // 活动流低频轮询：页面可见才跑，8s 足够「直观」，不至于刷请求。
      React.useEffect(() => {
        if (!visible) return
        const fetchActivity = () => {
          const memHome = data?.memHome
          if (!memHome) return
          api(`${DIARY_API}?view=activity`, 'GET')
            .then((payload) => setActivity(payload.activity ?? []))
            .catch(() => {})
        }
        fetchActivity()
        const timer = setInterval(fetchActivity, 8000)
        return () => clearInterval(timer)
      }, [visible, data?.memHome])

      const isSettings = tab === 'settings'
      const isCompare = tab === 'compare'
      const hideEditor = isSettings || isCompare
      const entries = drafts === null || hideEditor ? [] : (drafts[tab] ?? [])
      const usage = data === null || hideEditor ? null : data[tab].usage
      const meta = TARGET_META[tab] ?? TARGET_META.diary

      const editEntry = (index, value) => {
        setDrafts({ ...drafts, [tab]: drafts[tab].map((e, i) => (i === index ? value : e)) })
      }
      const removeEntry = (index) => {
        setDrafts({ ...drafts, [tab]: drafts[tab].filter((_, i) => i !== index) })
      }
      const addEntry = () => {
        setDrafts({ ...drafts, [tab]: [...drafts[tab], ''] })
      }

      const save = async () => {
        setBusy(true)
        setNote(null)
        try {
          await api(DIARY_API, 'POST', { target: tab, entries })
          await load()
          setDrafts({ diary: (tab === 'diary' ? entries : data.diary.entries), master: (tab === 'master' ? entries : data.master.entries) })
          setNote('已保存')
        } catch (error) {
          setNote(`保存失败：${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, font: 'inherit' } },
        // 三个页签的切换 + 日记/档案用量
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 6, padding: '10px 12px 0' } },
          ...Object.entries(TARGET_META).map(([key, m]) =>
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
              `${m.title}${data === null ? '' : ` ${String(data[key].usage.count)}`}`,
            ),
          ),
          h(
            'button',
            {
              key: 'compare',
              type: 'button',
              onClick: () => setTab('compare'),
              style: {
                ...button,
                padding: '4px 10px',
                opacity: tab === 'compare' ? 1 : 0.55,
                fontWeight: tab === 'compare' ? 600 : 400,
              },
            },
            'harness对比',
          ),
          h(
            'button',
            {
              key: 'settings',
              type: 'button',
              onClick: () => setTab('settings'),
              style: {
                ...button,
                padding: '4px 10px',
                opacity: tab === 'settings' ? 1 : 0.55,
                fontWeight: tab === 'settings' ? 600 : 400,
              },
            },
            '设置',
          ),
        ),
        h(
          'div',
          { style: { padding: '6px 12px 0', fontSize: 12, opacity: 0.7, display: hideEditor ? 'none' : 'block' } },
          usage === null
            ? '…'
            : `${String(usage.count)} 条 · ${String(usage.chars)}/${String(usage.limit)} 字 · ${String(usage.pct)}%${data.memHome ? `　@ ${data.memHome}` : ''}`,
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 12px', display: hideEditor ? 'none' : 'flex', flexDirection: 'column', gap: 8 } },
          h('div', { style: { fontSize: 12, opacity: 0.6, lineHeight: 1.6 } }, meta.hint),
          ...entries.map((entry, index) =>
            h(
              'div',
              { key: String(index), style: { display: 'flex', gap: 6, alignItems: 'flex-start' } },
              h('textarea', {
                value: entry,
                rows: Math.max(2, Math.min(8, Math.ceil((entry.length + 1) / 34))),
                onChange: (event) => editEntry(index, event.target.value),
                style: { ...area, flex: 1, padding: '6px 8px', fontSize: 13 },
              }),
              h(
                'button',
                {
                  type: 'button',
                  title: '删除这条',
                  onClick: () => removeEntry(index),
                  style: { ...button, padding: '4px 8px', opacity: 0.6 },
                },
                '✕',
              ),
            ),
          ),
          h(
            'div',
            { style: row },
            h('button', { type: 'button', onClick: addEntry, style: button }, '+ 加一条'),
            h(
              'button',
              { type: 'button', onClick: save, disabled: busy || drafts === null, style: { ...button, opacity: busy ? 0.5 : 1 } },
              busy ? '保存中…' : '保存',
            ),
            note === null ? null : h('span', { style: { fontSize: 12, opacity: 0.75 } }, note),
          ),
        ),
        // 活动时间线：记忆的触发/更新/关联直观可见
        h(
          'div',
          { style: { borderTop: '1px solid', padding: '8px 12px 10px', maxHeight: '38%', overflowY: 'auto', display: hideEditor ? 'none' : 'block' } },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, '最近活动'),
          activity.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.55 } }, '（还没有记录：会话注入和日记写入都会出现在这里）')
            : activity.map((item, index) =>
                h(
                  'div',
                  { key: String(index), style: { fontSize: 12, opacity: 0.8, lineHeight: 1.7, borderBottom: index === activity.length - 1 ? 'none' : '1px dashed rgba(128,128,128,.25)' } },
                  h('span', { style: { opacity: 0.55, marginRight: 6 } }, timeOf(item.t)),
                  h('span', { style: { marginRight: 6 } }, activityGlyph(item)),
                  activityText(item),
                ),
              ),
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
      )
    }

    function timeOf(iso) {
      if (typeof iso !== 'string') return ''
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso)
      return m === null ? '' : `${m[2]}-${m[3]} ${m[4]}:${m[5]}`
    }

    function activityGlyph(item) {
      if (item.kind === 'inject') return '🧠'
      if (item.kind === 'write') return '✍️'
      return '✏️'
    }

    function activityText(item) {
      if (item.kind === 'inject') return `注入会话（日记 ${String(item.diary)} 条 · 档案 ${String(item.master)} 条）`
      const where = item.target === 'master' ? '主人的档案' : '日记'
      const via = item.via === 'ui' ? '' : ''
      const ops = Array.isArray(item.ops) ? item.ops.join('；') : ''
      return `${where}${via} ${ops}`
    }

    function ensureStyles() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = `
#${STYLE_ID}-scope textarea, [data-whalechan-diary] textarea { line-height: 1.6; }
`
      document.head.appendChild(style)
    }

    /** main 面板的整页内容。 */
    function DiaryPage() {
      return h(DiaryPanel, { visible: true })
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
    function mountDiary(slots, disposers) {
      ensureStyles()

      disposers.push(slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DiaryPage)))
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
          mountDiary(slots, disposers)
        } catch (error) {
          console.warn('whalechan: 日记页挂载失败', error)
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
