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
 * 整页里分三个页签：🐟️の日记 / 主人的档案 / 设置（概率、来源、自定义设定、存储位置）。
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
          '日记、主人的档案和表情包索引都存在这个目录（跨会话、跨项目共享，子目录 meme/ 放表情包）。支持 ~ 开头；留空用默认（$DSH_HOME/whalechan-herself，和 config.json 同一层）。改完对新会话生效。',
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
      const entries = drafts === null || isSettings ? [] : (drafts[tab] ?? [])
      const usage = data === null || isSettings ? null : data[tab].usage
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
          { style: { padding: '6px 12px 0', fontSize: 12, opacity: 0.7, display: tab === 'settings' ? 'none' : 'block' } },
          usage === null
            ? '…'
            : `${String(usage.count)} 条 · ${String(usage.chars)}/${String(usage.limit)} 字 · ${String(usage.pct)}%${data.memHome ? `　@ ${data.memHome}` : ''}`,
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px 12px', display: tab === 'settings' ? 'none' : 'flex', flexDirection: 'column', gap: 8 } },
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
          { style: { borderTop: '1px solid', padding: '8px 12px 10px', maxHeight: '38%', overflowY: 'auto', display: tab === 'settings' ? 'none' : 'block' } },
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
