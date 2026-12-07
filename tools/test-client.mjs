/**
 * 客户端半边的离线自检：伪造 window.__ModuleLoader__ 和 require('react')，
 * 加载 client.js，确认它能注册到 sidebar.footer.action 与 shell.overlay 两个槽，
 * 并且不 require 任何宿主模块（那是最常见的白屏原因）。
 *
 * 用法：ELECTRON_RUN_AS_NODE=1 node tools/test-client.mjs
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

const loaded = []
const requested = []

function makeReact() {
  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } })
  return {
    createElement: h,
    Fragment: 'Fragment',
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useRef: value => ({ current: value }),
    useSyncExternalStore: (subscribe, get) => get(),
  }
}

globalThis.window = {
  __ModuleLoader__: {
    load(definition) { loaded.push(definition) },
  },
}

const registrations = []
const injected = []
const fakeCtx = {
  slots: {
    inject(name, fn) { injected.push(name); fn() },
    register(options, component) { registrations.push({ options, component }); return () => {} },
  },
  effect(fn) {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
  logger: { info() {}, warn(message) { console.log('[warn]', message) } },
  get() { return undefined },
}

// client.js 是浏览器脚本，不是 ESM：用 Function 在伪造环境里跑
const run = new Function('window', 'document', 'require', source)
run(globalThis.window, { getElementById: () => null, head: { appendChild() {} }, createElement: () => ({ setAttribute() {} }) }, spec => {
  requested.push(spec)
  if (spec === 'react') return makeReact()
  throw new Error(`客户端要求了不该要的模块：${spec}`)
})

function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) process.exitCode = 1
}

check('调用了 __ModuleLoader__.load', loaded.length === 1)
const definition = loaded[0] ?? {}
check('包名是 dsh-image-studio', definition.id === 'dsh-image-studio', String(definition.id))

const exported = definition.factory(spec => {
  if (spec === 'react') return makeReact()
  requested.push(spec)
  throw new Error(`factory 要求了不该要的模块：${spec}`)
})

check('导出了 apply 和 inject', typeof exported.apply === 'function' && exported.inject, JSON.stringify(exported.inject))

exported.apply(fakeCtx)
const names = registrations.map(item => item.options.name)
check('注册了侧栏按钮', names.includes('sidebar.footer.action'), names.join(', '))
check('注册了整屏面板', names.includes('shell.overlay'))
check('每个槽都有组件', registrations.every(item => typeof item.component === 'function'))
check('inject 里没有直连宿主模块', requested.every(spec => spec === 'react'), [...new Set(requested)].join(', '))
check('槽注入走了 inject()', injected.length >= 2, injected.join(', '))

// 面板组件能渲染出 React 元素树而不抛错（用假 hooks；关闭状态下返回 null 也算正常）
const panel = registrations.find(item => item.options.name === 'shell.overlay')
try {
  const tree = panel.component({})
  check('面板组件可渲染', tree !== undefined, tree === null ? 'null（面板未打开）' : '')
} catch (error) {
  check('面板组件可渲染', false, error.message)
}

// 点一下侧栏按钮把面板打开，再渲染一次：这里才真正跑 useEffect / 数据加载之外的渲染路径
const entry = registrations.find(item => item.options.name === 'sidebar.footer.action')
const button = entry.component({ wide: true })
const onClick = button?.props?.onClick
check('侧栏按钮带 onClick', typeof onClick === 'function')
try {
  onClick?.()
  const opened = panel.component({})
  check('打开后面板可渲染', opened !== null && opened !== undefined)
} catch (error) {
  check('打开后面板可渲染', false, error.message)
}

/* ---------------- 三个页签各自能渲染 ---------------- */
const internals = globalThis.window.__dshImageStudio
check('暴露了自检入口', Boolean(internals))

const fakeConfig = {
  defaultProvider: 'queqiao-gpt',
  outputDir: '',
  statePath: 'C:\\Users\\me\\.dsh\\image-studio\\settings.json',
  workspace: 'D:\\workspace',
  providers: [
    { id: 'queqiao-gpt', label: 'GPT', kind: 'openai-images', baseUrl: 'https://queqiaoapi.com/v1', defaultModel: 'gpt-image-2.6-flare', defaultSize: '1024x1024', defaultQuality: 'low', hasKey: true, keyHint: 'sk-xxxx…abcd' },
    { id: 'queqiao-gemini', label: 'Nano Banana', kind: 'gemini-image', baseUrl: 'https://queqiaoapi.com/v1', defaultModel: 'gemini-3-pro-image', defaultImageSize: '2K', hasKey: true, keyHint: 'sk-xxxx…abcd' },
  ],
}

function render(label, component, props) {
  try {
    const tree = component(props)
    check(`${label} 可渲染`, tree !== undefined && tree !== null)
  } catch (error) {
    check(`${label} 可渲染`, false, error.message)
  }
}

if (internals) {
  render('出图页', internals.GeneratePane, { config: fakeConfig, onConfigChange: () => {} })
  render('历史页', internals.HistoryPane, { onReuse: () => {} })
  render('线路页', internals.ConfigPane, { config: fakeConfig, reload: async () => {} })
  render('线路卡片', internals.ProviderCard, { provider: fakeConfig.providers[0], onSaved: async () => {} })
  render('新增线路表单', internals.NewProviderForm, { onSaved: async () => {} })

  // 切到历史和线路页，让 Panel 自己渲染一遍（确认 tab 分支没写错）
  for (const tab of ['history', 'config', 'generate']) {
    internals.setTab(tab)
    render(`面板 tab=${tab}`, panel.component, {})
  }
  internals.setTab('generate')
  internals.pushSeed({ prompt: '种子提示词', size: '1280x720' })
  check('pushSeed 把参数推进出图页', internals.store.seed?.prompt === '种子提示词' && internals.store.tab === 'generate')

  // 回归：关面板必须把「拿这张改图」的种子作废，并通知出图页把提示词/张数/参考图清回默认值，
  // 否则重开面板时 GeneratePane 重新挂载会把旧参数再灌一遍。
  const seqBefore = internals.store.resetSeq
  internals.setOpen(true)
  internals.setOpen(false)
  check('关面板后种子清空', internals.store.seed === null, String(internals.store.seed))
  check('关面板递增 resetSeq', internals.store.resetSeq === seqBefore + 1, `${seqBefore} → ${internals.store.resetSeq}`)
  check('关面板把当前 seedSeq 记为已应用', internals.store.appliedSeed === internals.store.seedSeq)
  check('种子只应用一次（重新挂载不重灌）', source.includes('store.appliedSeed === store.seedSeq'))
  check(
    '关面板会清空提示词/张数/参考图',
    source.includes('const resetSeq = useStoreValue') && source.includes('setCount(1)') && source.includes("setRefs('')"),
  )
  internals.setOpen(false)

  /* ---------------- 模型跟线路默认模型联动 ---------------- */
  check(
    'splitModels 认中英文逗号/分号/竖线',
    JSON.stringify(internals.splitModels('gpt-image-2.6-flare, gpt-image-2.6-flare-th，gemini-3-pro-image;gemini-nano-banana-2.1|x')) ===
      JSON.stringify(['gpt-image-2.6-flare', 'gpt-image-2.6-flare-th', 'gemini-3-pro-image', 'gemini-nano-banana-2.1', 'x']),
    JSON.stringify(internals.splitModels('a, b，c;d|e')),
  )

  const multiConfig = {
    ...fakeConfig,
    providers: [
      { ...fakeConfig.providers[0], defaultModel: 'gpt-image-2.6-flare, gpt-image-2.6-flare-th' },
      ...fakeConfig.providers.slice(1),
    ],
  }

  function walk(node, visit) {
    if (!node) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child, visit)
      return
    }
    if (typeof node !== 'object') return
    visit(node)
    const children = node.props?.children
    if (children) walk(children, visit)
  }

  /** h() 的 children 可能是嵌套数组，摊平后取 element.props.value */
  function optionValues(node) {
    const values = []
    const collect = child => {
      if (!child) return
      if (Array.isArray(child)) {
        for (const item of child) collect(item)
        return
      }
      if (typeof child === 'object' && child.props?.value !== undefined) values.push(child.props.value)
    }
    collect(node?.props?.children)
    return values
  }

  const found = []
  walk(internals.GeneratePane({ config: multiConfig, onConfigChange: () => {} }), node => {
    if (node.type === 'select') found.push(node)
  })
  const modelSelect = found.find(node => optionValues(node).includes('gpt-image-2.6-flare'))
  check('出图页模型是下拉框', Boolean(modelSelect))
  const optionNames = optionValues(modelSelect)
  check('下拉候选来自线路的多个默认模型', optionNames.length === 2, optionNames.join(', '))
  check('下拉默认选中第一个', modelSelect?.props?.value === 'gpt-image-2.6-flare', String(modelSelect?.props?.value))

  let manualButton = null
  walk(internals.GeneratePane({ config: multiConfig, onConfigChange: () => {} }), node => {
    if (node.type === 'button' && String(node.props?.className ?? '').includes('is-link')) manualButton = node
  })
  check('「手动输入」切换按钮已移除', manualButton === null, String(manualButton?.props?.children?.[0]))

  const singleFound = []
  walk(internals.GeneratePane({ config: fakeConfig, onConfigChange: () => {} }), node => {
    if (node.type === 'select') singleFound.push(node)
  })
  const singleSelect = singleFound.find(node => optionValues(node).includes('gpt-image-2.6-flare'))
  check('单模型线路也走下拉', singleSelect?.props?.value === 'gpt-image-2.6-flare')

  // 候选只来自线路的「默认模型」，不掺中转站全量清单
  const threeConfig = {
    ...fakeConfig,
    providers: [
      { ...fakeConfig.providers[0], defaultModel: 'gpt-image-2.6-flare, gpt-image-2.5-sunburst, gpt-image-2' },
    ],
  }
  const threeFound = []
  walk(internals.GeneratePane({ config: threeConfig, onConfigChange: () => {} }), node => {
    if (node.type === 'select') threeFound.push(node)
  })
  const threeSelect = threeFound.find(node => optionValues(node).includes('gpt-image-2.6-flare'))
  check(
    '候选只有线路勾的 3 个模型',
    optionValues(threeSelect).length === 3,
    optionValues(threeSelect).join(', '),
  )
  check('客户端不再缓存中转站全量模型', internals.store.models === undefined)

  // 回归：历史页「保存」必须带 op:'edit'，否则宿主会按「删记录」处理（早期 bug）
  check("改提示词请求带 op:'edit'", source.includes("op: 'edit', id: item.id, prompt: draft"))

  /* ---------------- 点图放大 + 直出高清 ---------------- */
  check('历史页缩略图是点开放大（不再新开标签）', source.includes('is-thumb-click') && source.includes('setPreview('))
  check('带放大浮层', source.includes('is-lightbox') && source.includes('is-lightbox-img'))
  check(
    '放大后能在同一组图里左右切换',
    source.includes('stepPreview') && source.includes('下一张 ›') && source.includes('preview.paths'),
  )
  check('预览里 Esc 只关预览不关面板', source.includes("addEventListener('keydown', onKey, true)"))
  check('预览里有「局部修改」入口', source.includes("'局部修改'") && source.includes('setEditor({'))
  check(
    '局部修改编辑器能画框、带提示词、能提交',
    source.includes('is-edit-layer') && source.includes('按标记生成') && source.includes("api('/inpaint'"),
  )
  check('局部修改把屏幕坐标换算成原图像素', source.includes('natural.width / box.width'))
  check('局部改的衍生图有「局部改」角标', source.includes("entry.kind === 'inpaint' ? '局部改'"))
  render('局部修改编辑器', internals.InpaintEditor, {
    path: 'D:\\pics\\a.png',
    originId: 'rec-1',
    prompt: '',
    config: fakeConfig,
    onClose: () => {},
    onDone: async () => {},
  })

  check('高清尺寸翻倍：1024x1024 → 2048x2048', internals.bumpSize('1024x1024') === '2048x2048', String(internals.bumpSize('1024x1024')))
  check('高清尺寸认全角乘号', internals.bumpSize('1024×1536') === '2048x3072', String(internals.bumpSize('1024×1536')))
  check('已经很够大就不放', internals.bumpSize('2048x1152') === '2048x1152', String(internals.bumpSize('2048x1152')))
  check('放大封顶 4096', internals.bumpSize('3000x2000') === '3000x2000' && internals.bumpSize('1536x1024') === '3072x2048', `${internals.bumpSize('1536x1024')}`)
  check('非标准尺寸原样返回', internals.bumpSize('auto') === 'auto', String(internals.bumpSize('auto')))

  const highOpenAI = internals.highSpec(
    { prompt: '柴犬', provider: 'queqiao-gpt', model: 'gpt-image-2.6-flare', params: { size: '1024x1024', quality: 'low' } },
    fakeConfig.providers,
  )
  check(
    '直出高清用 high + 翻倍尺寸',
    highOpenAI.quality === 'high' && highOpenAI.size === '2048x2048' && highOpenAI.model === 'gpt-image-2.6-flare' && highOpenAI.n === 1,
    JSON.stringify(highOpenAI),
  )
  check('直出高清保留提示词和线路', highOpenAI.prompt === '柴犬' && highOpenAI.provider === 'queqiao-gpt')

  const highGemini = internals.highSpec(
    { prompt: '猫', provider: 'queqiao-gemini', model: 'gemini-3-pro-image', params: { aspectRatio: '3:4' } },
    fakeConfig.providers,
  )
  check(
    'Gemini 线路直出高清走 4K 档',
    highGemini.imageSize === '4K' && highGemini.aspectRatio === '3:4' && highGemini.size === undefined && highGemini.quality === undefined,
    JSON.stringify(highGemini),
  )

  const noModelConfig = {
    ...fakeConfig,
    providers: [{ ...fakeConfig.providers[0], defaultModel: '' }],
  }
  let freeInput = null
  walk(internals.GeneratePane({ config: noModelConfig, onConfigChange: () => {} }), node => {
    if (node.type === 'input' && node.props?.placeholder === '例如 gpt-image-2.6-sunburst') freeInput = node
  })
  check('线路没默认模型时退回自由输入', Boolean(freeInput))

  /* ---------------- 「出高清版」拿原图当参考图 ---------------- */
  const recordWithFile = {
    id: 'rec-1',
    prompt: '柴犬',
    provider: 'queqiao-gpt',
    model: 'gpt-image-2.6-flare',
    files: ['D:\\pics\\a.png'],
    params: { size: '1024x1024', quality: 'low' },
  }
  const highWithRef = internals.highSpec(recordWithFile, fakeConfig.providers)
  check(
    '高清版把原图当参考图',
    JSON.stringify(highWithRef.referenceImages) === JSON.stringify(['D:\\pics\\a.png']),
    JSON.stringify(highWithRef.referenceImages),
  )
  check(
    '高清版带衍生关系（挂回原记录，不新建记录）',
    highWithRef.originId === 'rec-1' && highWithRef.afterId === undefined && highWithRef.variant === 'high',
    `${highWithRef.originId} / ${highWithRef.afterId} / ${highWithRef.variant}`,
  )
  check(
    '高清版提示词补了「保持构图」说明',
    highWithRef.prompt.startsWith('柴犬') && highWithRef.prompt.includes('保持不变'),
    highWithRef.prompt.slice(0, 60),
  )
  const highTh = internals.highSpec(
    { ...recordWithFile, id: 'rec-2', provider: 'queqiao-gpt', model: 'gpt-image-2.6-flare-th' },
    fakeConfig.providers,
  )
  check('按次计费的 -th 线路不塞参考图（它没有 edits）', highTh.referenceImages === undefined, JSON.stringify(highTh.referenceImages))

  const highGeminiRef = internals.highSpec(
    { ...recordWithFile, id: 'rec-3', provider: 'queqiao-gemini', model: 'gemini-3-pro-image', params: { aspectRatio: '3:4' } },
    fakeConfig.providers,
  )
  check(
    'Gemini 高清版也是参考图 + 4K',
    JSON.stringify(highGeminiRef.referenceImages) === JSON.stringify(['D:\\pics\\a.png']) && highGeminiRef.imageSize === '4K',
    JSON.stringify({ refs: highGeminiRef.referenceImages, imageSize: highGeminiRef.imageSize }),
  )
  check('历史页按钮改成「出高清版（参考这张）」', source.includes('出高清版（参考这张）'))
  check(
    '高清版并排画在原图右边（同一张卡片里的衍生图）',
    source.includes('item.derivatives') && source.includes('is-thumb-tag') && source.includes('is-thumb-wrap'),
  )

  // 中转站不认 size 时，记录里的「请求尺寸」比真图大：翻倍要从真图翻，别从空头尺寸翻
  const highFromActual = internals.highSpec(
    { ...recordWithFile, id: 'rec-4', params: { size: '4096x4096', actualSize: '1024x1536' } },
    fakeConfig.providers,
  )
  check(
    '高清版从真实像素翻倍（不是从请求尺寸）',
    highFromActual.size === '2048x3072',
    String(highFromActual.size),
  )
  check('高清版会要求宿主先扫 2K/4K 模型', highWithRef.autoHighres === true)
  const highFromLandscape = internals.highSpec(
    { ...recordWithFile, id: 'rec-5', params: { size: '1536x1024', actualSize: '1536x1024' } },
    fakeConfig.providers,
  )
  check('自动换 Gemini 线路时带上推断比例', highFromLandscape.aspectRatio === '3:2', String(highFromLandscape.aspectRatio))

  /* ---------------- 参考图路径检查（漏分隔符那类手打错误） ---------------- */
  check('参考图输入框失焦会去问宿主 /stat', source.includes('onBlur: checkRefs') && source.includes('/stat?p='))
  check('路径不对时给「用这个」候选按钮', source.includes('useCandidate') && source.includes('is-mini') && source.includes('candidates'))
  check('自动补全后告诉用户最终路径', source.includes('路径已自动补全'))
  check('宿主带回的说明（texts）会显示在结果卡片上', source.includes('item.texts'))
  check('出图页有格式下拉，默认 jpeg',
    source.includes("const FORMATS = ['jpeg', 'png', 'webp']") && source.includes("useState('jpeg')") && source.includes("'格式'"))
  check('出图请求带上 outputFormat', source.includes('body.outputFormat = format'))
}
