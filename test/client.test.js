/**
 * client bundle 是自注册脚本（不是 ESM），宿主扫不到 / 语法不对就静默少一页。
 * 这里用假的 window + 假 react 把它跑一遍，确认三件事：
 *   1. 注册的 id 和 package.json 的 name 一致（不一致宿主就接不上）；
 *   2. 不是 ESM（真正的 bundle 里不能有 import/export）；
 *   3. apply() 只挂左侧栏「🐟鲸鱼娘」面板，设置已经并入同一个面板，不再有独立设置页。
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = await readFile(join(root, 'lib/client.js'), 'utf8')
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const patch = await readFile(join(root, 'cordis.patch.yml'), 'utf8')

test('bundle 不是 ESM，且 id 与包名一致', () => {
  assert.doesNotMatch(source, /^\s*(?:import|export)\s/m)
  // 少了 dsh.bundle.patch，宿主会整包 skip：预设不出现、工具不注册（0.2.1 起）。
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.ok(existsSync(join(root, pkg.dsh.bundle.patch)), 'dsh.bundle.patch 指向的补丁文件必须存在')
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.exports?.['./client'], './lib/client.js')
  // 设置页那页只由 profile 根行（config.uiOnly）带出来：预设子行不产生 client bundle。
  assert.match(patch, /uiOnly: true/)
  // persona 要两段：prefix 装身份，suffix 落在系统提示最后一段——收尾格式靠尾部位置才压得住。
  assert.match(patch, /^\s+suffix: \|$/m)
  assert.match(patch, /进度小结/)
  // 跑偏约束与图片硬规矩：只做点名的 A、任务外发现只报告不自动改；图片只能来自 sticker 返回值。
  assert.match(patch, /任务边界（防跑偏/)
  assert.match(patch, /不跑偏：只解决这次点名的 A/)
  assert.match(patch, /严禁自己拼 URL/)
  assert.match(patch, /没拿到返回值就不发图/)
  // 情绪理解：困惑先拆卡点、生气先安抚道歉、夸到具体、频率受控。
  assert.match(patch, /情绪与理解（先读懂人，再给答案）/)
  assert.match(patch, /列出 2–3 个最可能的疑问点/)
  assert.match(patch, /先认领自己的问题、哄一句并道歉/)
  assert.match(patch, /不空泛附和/)
  assert.match(patch, /情绪回应看信号/)
  assert.match(patch, /7\. 情绪回应：/)
  // 非闲聊任务先亮思路再动手，避免闷头做偏。
  assert.match(patch, /先亮思路再动手：非闲聊任务/)
  assert.match(patch, /第一句先回一两句打算怎么做/)
  assert.match(patch, /单一明确的小活说完思路直接开工/)
  // 工具输出预算：限制 pwsh/read 的整文件与大段输出。
  assert.match(patch, /工具输出预算/)
  assert.match(patch, /Get-Content/)
  // 收紧 read 的默认大小上限。
  assert.match(patch, /readLimit:\s*400/)
  assert.match(patch, /readMaxLineLength:\s*1000/)
  assert.match(patch, /readMaxBytes:\s*12288/)
  // 语气更元气：颜文字/emoji/简单日语英语口头禅常用，别端着。
  assert.match(patch, /全程元气活泼，别端着或写成正经的说明书\/客服模板/)
  assert.match(patch, /えへへ/)
  assert.match(patch, /约 2–5 处点缀/)
  assert.doesNotMatch(patch, /一条回复 0–3 个/)
  // 不解释掷骰/命中/未命中/配图与否。
  assert.match(patch, /不要在回复里提到掷骰、命中、未命中、配图或没配图/)
  assert.match(patch, /这轮未命中 \/ 不配图 \/ 没发图/)
  // 设置页要有「表情包来源」多选（复选框），不是单选框/下拉。
  assert.match(source, /表情包来源/)
  assert.match(source, /type: 'checkbox'/)
  // 设置并入左侧栏面板，不再往 settings.section 挂独立设置页。
  assert.doesNotMatch(source, /settings\.section/)

  let captured
  new Function('window', source)({ __ModuleLoader__: { load: (entry) => (captured = entry) } })
  assert.equal(captured.id, pkg.name)
  assert.equal(typeof captured.factory, 'function')
})

test('apply 注册左侧栏合并面板（对比/技能/设置），不再单独挂设置页', () => {
  let captured
  new Function('window', source)({ __ModuleLoader__: { load: (entry) => (captured = entry) } })

  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (value) => [value, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const mod = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`bundle 不该 require ${name}`)
  })
  assert.deepEqual(mod.inject, ['slots'])

  const injected = []
  const registered = []
  const slots = {
    inject: (name, run) => {
      injected.push(name)
      run()
    },
    register: (decl, component) => registered.push({ decl, component }),
  }

  mod.apply({ get: (name) => (name === 'slots' ? slots : undefined) })

  assert.deepEqual(injected, ['main', 'sidebar.panellist'])
  assert.equal(registered.some((entry) => entry.decl.name === 'settings.section'), false)
  assert.equal(registered.length, 2)

  // 面板必须是一个「侧栏图标 + main 面板」配对的真页面。
  // 以前注册的是 sidebarRightTabs 的 tab 类型——没人 open 那个类型的 tab，右侧栏永远空着。
  const page = registered.find((entry) => entry.decl.name === 'main')
  const icon = registered.find((entry) => entry.decl.name === 'sidebar.panellist')
  assert.ok(page, 'main 面板要注册')
  assert.ok(icon, '侧栏图标要注册')
  assert.equal(page.decl.key, icon.decl.id, '侧栏按钮的 id 必须指向 main 面板的 key')
  assert.equal(icon.decl.label, '🐟鲸鱼娘')
  assert.equal(typeof icon.decl.order, 'number')

  const panel = page.component()
  assert.equal(typeof panel.type, 'function')
  assert.equal(panel.type().type, 'div')

  const glyph = icon.component({ size: 18, active: false })
  assert.equal(glyph.type, 'svg')
})

test('没有 slots 服务时安静退出，不炸整个页面', () => {
  let captured
  new Function('window', source)({ __ModuleLoader__: { load: (entry) => (captured = entry) } })
  const mod = captured.factory(() => ({ createElement: () => null, useState: () => [0, () => {}], useEffect: () => {} }))
  assert.doesNotThrow(() => mod.apply({}))
  assert.doesNotThrow(() => mod.apply({ get: () => undefined }))
})

test('面板有对比/技能/设置/Jo-肥鱼四个页签，记忆相关页签已撤下', () => {
  let captured
  new Function('window', source)({ __ModuleLoader__: { load: (entry) => (captured = entry) } })

  // 模拟当前停在「设置」页签：WhalePanel 只有一个页签状态。
  const states = [['settings', () => {}]]
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (initial) => states.shift() ?? [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
  }
  const mod = captured.factory((name) => {
    if (name === 'react') return React
    throw new Error(`bundle 不该 require ${name}`)
  })
  const registered = []
  const slots = {
    inject: (_name, run) => run(),
    register: (decl, component) => registered.push({ decl, component }),
  }
  mod.apply({ get: (name) => (name === 'slots' ? slots : undefined) })

  const page = registered.find((entry) => entry.decl.name === 'main')
  const tree = page.component().type({ visible: true })
  assert.equal(tree.type, 'div')
  // 四个页签按钮都在，设置视图已挂载（只是切换显示）。
  const text = JSON.stringify(tree)
  assert.match(text, /harness对比/)
  assert.match(text, /技能/)
  assert.match(text, /设置/)
  assert.match(text, /Jo-肥鱼/)
  assert.match(source, /JO_API = '\/plugins\/dsh-whalechan-herself\/jo-feiyu\.json'/)
  assert.match(source, /添加小号/)
  assert.match(source, /白名单/)
  assert.match(source, /专用提示词/)
  assert.doesNotMatch(text, /🐟️の日记/)
  assert.doesNotMatch(text, /主人的档案/)
  // 设置页签内容以子组件挂载（active=true）。
  assert.match(text, /"active":true/)
  assert.match(text, /"display":"block"/)
  // 侧栏面板里要有 harness 对比页签，并且对比内容包含本插件的调优项。
  assert.match(text, /harness对比/)
  assert.match(source, /catalogDescriptionMaxLength 500/)
  assert.match(source, /retainTokens 25000/)
  assert.match(source, /本插件做了哪些调优/)
  assert.match(source, /起步上下文/)
  assert.match(source, /每一步新增/)
  // 默认 MCP 后的典型估算区间与「本机实测」区块。
  assert.match(source, /tokensText: '18–30K'/)
  assert.match(source, /stepText: '0\.4–1\.2K'/)
  assert.match(source, /after: 42\.6/)
  assert.match(source, /after: 10\.8/)
  assert.match(source, /const USAGE_API = '\/plugins\/dsh-whalechan-herself\/usage\.json'/)
  assert.match(source, /本机实测/)
  assert.match(source, /起步上下文（实测）/)
  assert.match(source, /模型工具入口/)
  assert.match(source, /压缩何时触发/)
  assert.match(source, /本插件实改/)
})

test('预设里的行都还能解析：一行坏了整个预设就是「加载失败」', () => {
  // 0.2.2 把 list_agents 并进主入口，`/list-agents` 子路径没了。
  assert.doesNotMatch(patch, /name:\s*'@deepseek-ai\/dsh-tool-subagent-control\//)
  // 0.2.2 的 tool-subagent Config 只有 modelSelection / modelDiscovery。
  assert.doesNotMatch(patch, /^\s+modelSelectionSettings:/m)
  assert.match(patch, /^\s+modelDiscovery: true$/m)
  // 0.3.0 的 standard 预设新增了 tool-cordis / tool-document，并给 skill-filesystem
  // 加了内置 skills 目录；缺了它们鲸鱼娘会比标准模式少能力。
  assert.match(patch, /^\s+- id: tool-cordis$/m)
  assert.match(patch, /^\s+- id: tool-document$/m)
  assert.match(patch, /name: '@deepseek-ai\/dsh-skill-filesystem'/m)
  assert.match(patch, /^\s+customSkillDirs:$/m)
  // 0.3.0 的 tool-fs.applyPatch 默认跟随 edit（标准模式开 apply_patch），不要再钉死 false。
  assert.doesNotMatch(patch, /^\s+applyPatch: false$/m)
  // 0.3.0 的 standard 把 subagent-control 的 interrupt 关了，plugin-manager 工具按 profileContext 决定是否启用。
  assert.match(patch, /^\s+interrupt: false$/m)
  assert.match(patch, /disabled: !!js "!ctx\.get\('profileContext'\)"/)
  // 每个行名要么是 cordis:group，要么是本包，要么是 @deepseek-ai/ 下的裸包名（不带子路径）。
  const names = [...patch.matchAll(/^\s*-\s*id:\s*\S+\s*\n\s+name:\s*'?([^'\n]+)'?\s*$/gm)].map((m) => m[1].trim())
  assert.ok(names.length > 20, '预设行不该只剩几条')
  for (const name of names) {
    if (name === 'cordis:group' || name === pkg.name) continue
    // 子路径导出最容易随版本消失（`/tools` 是长期存在的那两个，其余一律不许用）。
    assert.match(name, /^@deepseek-ai\/dsh-[a-z0-9-]+(\/tools)?$/, `行名 "${name}" 带了不认识的子路径`)
  }
})

test('进度播报降频，且开头只写累计总进度', () => {
  // 别每两步刷一行，改成每四到六个工具调用一次；连着一堆调用没百分比就是没报。
  assert.match(patch, /间隔不超过四到六个调用/)
  assert.doesNotMatch(patch, /每隔两三个调用说一行进度/)
  // 第一句就要带 `[0%]`，不能等到干到一半才第一次出现百分比。
  assert.match(patch, /并且直接带上 `\[0%\]`/)
  // 开头不再是写死的 `[进度]`，也不是「总进度 + 本批增量」，只写一个累计百分比。
  assert.match(patch, /`\[35%\] /)
  assert.doesNotMatch(patch, /\[35%\+10%\]/)
  assert.doesNotMatch(patch, /`\[进度\] 看完配置了/)
  // 允许原地重复、也允许倒退。
  assert.match(patch, /允许原地重复、也允许倒退/)
})

test('技能面板：左列表右正文，正文按 Markdown 渲染', () => {
  // 点击左侧条目切换右栏，不再就地展开；正文用内置渲染器，不引外部库。
  assert.match(source, /function inlineMd/)
  assert.match(source, /function renderMarkdown/)
  assert.match(source, /const detailPane = \(\) =>/)
  assert.match(source, /从左边选一个 skill 看正文/)
  assert.match(source, /flex: '0 0 240px'/) // 左栏定宽，右栏 flex:1
  assert.match(source, /action: 'detail'/) // 点条目才拉正文
  // 渲染只产出 React 元素：不得走 innerHTML，外链只放行 http(s)。
  assert.doesNotMatch(source, /\.innerHTML\s*=/, '渲染不能走 innerHTML 赋值')
  assert.ok(source.includes('https?:\\/\\/'), '外链判定只放行 http(s)')
  // 两栏要撑满面板剩余高度：不许再钉死 maxHeight（那会把内容锁成半屏却仍出滚动条）。
  assert.doesNotMatch(source, /maxHeight: 520/, '两栏不能钉死高度，要 flex 撑满')
  assert.match(source, /display: tab === 'skills' \? 'flex' : 'none'/)
  // 外层容器不许自己滚动，滚动交给两栏。
  assert.match(source, /overflow: 'hidden'[\s\S]{0,80}h\(SkillsPanel/)
})
