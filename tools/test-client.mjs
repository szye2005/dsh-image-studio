/**
 * 客户端半边的离线自检：伪造 window.__ModuleLoader__ 和 require('react')，
 * 加载 client.js，确认它注册了主面板（main，key=image-studio）、侧栏入口
 * （sidebar.panellist，id 必须等于那个 key）和两个浮层，并且不 require 任何宿主模块
 * （那是最常见的白屏原因）。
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
check('注册了主面板 main', names.includes('main'), names.join(', '))
check('注册了侧栏入口 sidebar.panellist', names.includes('sidebar.panellist'))
check('注册了两个浮层（放大 / 局部修改）', registrations.filter(item => item.options.name === 'shell.overlay').length === 2)
check('每个槽都有组件', registrations.every(item => typeof item.component === 'function'))
check('inject 里没有直连宿主模块', requested.every(spec => spec === 'react'), [...new Set(requested)].join(', '))
check('槽注入走了 inject()', injected.length >= 4, injected.join(', '))

// 最要命的一条不变量：侧栏入口的 id 必须等于 main 的 key。
// 宿主拿这个字符串调 selectPanel（layout service 会查实时注册表，查不到直接抛错），
// 两边不一致 = 点侧栏那个图标什么也不会发生。
const page = registrations.find(item => item.options.name === 'main')
const entry = registrations.find(item => item.options.name === 'sidebar.panellist')
check('侧栏 id == main key', Boolean(page && entry) && page.options.key === entry.options.id, `${page?.options.key} / ${entry?.options.id}`)
check('侧栏入口带 label 与 order', typeof entry?.options.label === 'function' && typeof entry?.options.order === 'number', String(entry?.options.order))
check('侧栏入口只交图标（按钮由宿主画，不该带 onClick）',
  typeof entry?.component === 'function' && entry.component({ size: 16, active: false })?.props?.onClick === undefined)

const pageProps = { panelInfo: { getSnapshot: () => ({ activePanelId: 'image-studio' }), subscribe: () => () => {} } }
const pageTree = () => page.component(pageProps)
try {
  const tree = pageTree()
  check('主面板可渲染', tree !== undefined && tree !== null)
} catch (error) {
  check('主面板可渲染', false, error.message)
}

/* ---------------- 主面板与各区块各自能渲染 ---------------- */
const internals = globalThis.window.__dshImageStudio
check('暴露了自检入口', Boolean(internals))

// cordis 的 service 是声明式依赖：inject 里没列 'layout'，访问 ctx.layout 直接抛错；
// main 的 inject 一抛，宿主对这个 entry 就什么都渲染不出来（中栏一片空白）。
check('声明了 layout 依赖', Array.isArray(exported.inject) && exported.inject.includes('layout'), JSON.stringify(exported.inject))
const mainInject = page?.options.inject
check('main 注册带了 inject face', typeof mainInject === 'function')
if (typeof mainInject === 'function') {
  const panelInfo = { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId: 'image-studio' }) }
  fakeCtx.layout = { panelInfo }
  check('main inject 交出 panelInfo', mainInject()?.panelInfo === panelInfo)
  // 拿不到服务时必须降级，不能把整个面板炸掉
  Object.defineProperty(fakeCtx, 'layout', { configurable: true, get() { throw new Error('missing dependency: layout') } })
  let degraded
  try {
    degraded = mainInject()
    check('layout 缺失时降级而不是抛错', true)
  } catch (error) {
    check('layout 缺失时降级而不是抛错', false, error.message)
  }
  check('降级时 panelInfo 为空并记下原因',
    degraded?.panelInfo === undefined && internals?.layoutError === 'missing dependency: layout', String(internals?.layoutError))
  delete fakeCtx.layout
  fakeCtx.layout = { panelInfo }
  mainInject()
  check('服务回来后 layoutError 清空', internals?.layoutError === null, String(internals?.layoutError))
}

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
  render('出图表单', internals.GenerateForm, { config: fakeConfig })
  render('历史列表', internals.HistoryList, { config: fakeConfig })
  render('历史卡片', internals.HistoryCard, { item: { id: 'rec-1', prompt: '柴犬', files: ['D:\\pics\\a.png'] }, config: fakeConfig, on: false })
  render('图片区', internals.ImageStage, { config: fakeConfig })
  render('线路页', internals.ConfigPane, { config: fakeConfig, reload: async () => {} })
  render('线路卡片', internals.ProviderCard, { provider: fakeConfig.providers[0], onSaved: async () => {} })
  render('新增线路表单', internals.NewProviderForm, { onSaved: async () => {} })

  // 切菜单项，让主面板自己渲染一遍（确认 section 分支没写错）
  for (const section of ['history', 'config', 'generate']) {
    internals.setSection(section)
    render(`主面板 section=${section}`, pageTree)
  }
  internals.setSection('generate')
  internals.pushSeed({ prompt: '种子提示词', size: '1280x720' })
  check('pushSeed 把参数推进出图表单并切到出图', internals.store.seed?.prompt === '种子提示词' && internals.store.section === 'generate')

  // 回归：进面板（挂载 / 被切走再回来）必须把上一次的种子作废，
  // 否则出图表单重新挂载时会把旧提示词、张数、参考图再灌一遍。
  internals.resetTransient()
  check('resetTransient 清空种子', internals.store.seed === null, String(internals.store.seed))
  check('resetTransient 把当前 seedSeq 记为已应用', internals.store.appliedSeed === internals.store.seedSeq)
  check('resetTransient 清掉右栏当前图与本次结果', internals.stage.focus === null && internals.stage.results.length === 0)
  check('种子只应用一次（重新挂载不重灌）', source.includes('store.appliedSeed === store.seedSeq'))
  check('主面板挂载即置 open 并 resetTransient', source.includes('store.open = true') && source.includes('resetTransient()'))
  check('被切走时也当一次离开', source.includes('activePanelId === PANEL_ID') && source.includes('panelInfo.subscribe'))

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
  walk(internals.GenerateForm({ config: multiConfig }), node => {
    if (node.type === 'select') found.push(node)
  })
  const modelSelect = found.find(node => optionValues(node).includes('gpt-image-2.6-flare'))
  check('出图页模型是下拉框', Boolean(modelSelect))
  const optionNames = optionValues(modelSelect)
  check('下拉候选来自线路的多个默认模型', optionNames.length === 2, optionNames.join(', '))
  check('下拉默认选中第一个', modelSelect?.props?.value === 'gpt-image-2.6-flare', String(modelSelect?.props?.value))

  let manualButton = null
  walk(internals.GenerateForm({ config: multiConfig }), node => {
    if (node.type === 'button' && String(node.props?.className ?? '').includes('is-link')) manualButton = node
  })
  check('「手动输入」切换按钮已移除', manualButton === null, String(manualButton?.props?.children?.[0]))

  const singleFound = []
  walk(internals.GenerateForm({ config: fakeConfig }), node => {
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
  walk(internals.GenerateForm({ config: threeConfig }), node => {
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
  check('右栏大图点开放大（不再新开标签）', source.includes('is-stage-img') && source.includes('onClick: openLightbox'))
  check('带放大浮层', source.includes('is-lightbox') && source.includes('is-lightbox-img'))
  check(
    '放大后能在同一组图里左右切换',
    source.includes('stepLightbox') && source.includes('下一张 ›') && source.includes('value.paths'),
  )
  check('预览里 Esc 只关预览不关面板', source.includes("addEventListener('keydown', onKey, true)"))
  check('预览里有「局部修改」入口', source.includes("'局部修改'") && source.includes('openInpaint({'))
  check(
    '局部修改编辑器能画框、带提示词、能提交',
    source.includes('is-edit-layer') && source.includes('按标记生成') && source.includes("api('/inpaint'"),
  )
  check('局部修改把屏幕坐标换算成原图像素', source.includes('natural.width / box.width'))
  check('局部改的衍生图有「局部改」角标', source.includes("kind === 'derived-inpaint'") && source.includes("'局部改'"))
  // 回归：局部修改必须挂回原记录（attachDerivative），不能再长出一条新记录。
  check('放大浮层带原记录 id', source.includes('recordId: focus.recordId ?? null'))
  check(
    '放大浮层里的「局部修改」把记录 id 传下去（不再写死 null）',
    source.includes('originId: value.recordId ?? null') && !source.includes('originId: null, prompt: value.prompt'),
  )
  check('右栏「局部修改」用按路径回查到的记录 id', source.includes('originId: record?.id ?? null'))
  check('刚出的图也带记录 id（宿主返回体里的 record）', source.includes('item.id ?? item.record?.id ?? null'))
  internals.stage.focus = { source: 'history', key: 'rec-9', paths: ['D:\\pics\\a.png'], entries: [{ path: 'D:\\pics\\a.png', kind: 'origin' }], index: 0, prompt: 'x', recordId: 'rec-9' }
  internals.openLightbox()
  check('openLightbox 把 recordId 带进浮层', internals.lightbox.value?.recordId === 'rec-9', JSON.stringify(internals.lightbox.value ?? null))
  internals.closeLightbox()
  check('局部修改完成后指回原记录的新衍生图', source.includes('history.items.find(row => row.id === value.originId)') && source.includes('focusHistory(origin,'))

  /* ---------------- 放大浮层：缩放 / 打开位置 / 下载 ---------------- */
  check('放大浮层有缩放比例下拉（25–200% + 适合窗口）', source.includes('is-lightbox-zoom') && source.includes("'缩放至适合窗口'") && source.includes('[25, 50, 100, 150, 200]'))
  check('缩放按原图像素算（naturalWidth × 百分比）', source.includes('natural.w * zoom / 100'))
  check('放大后可滚动看全幅（舞台滚动 + margin:auto）', source.includes('is-lightbox-stage') && source.includes('margin:auto'))
  check('放大浮层有「打开位置」（走宿主 /reveal）', source.includes("api('/reveal'") && source.includes("'打开位置'"))
  check('放大浮层有下载（a[download] 指回 /file）', source.includes('href: fileUrl(path),') && source.includes('download: path.split'))
  internals.openLightbox()
  check('打开浮层默认适合窗口', internals.lightbox.value?.zoom === 'fit', JSON.stringify(internals.lightbox.value?.zoom))
  internals.setLightboxZoom(150)
  check('缩放比例可改，换图不丢', internals.lightbox.value?.zoom === 150, JSON.stringify(internals.lightbox.value?.zoom))
  internals.closeLightbox()
  check('放大后可按住拖动看图（拖的是舞台滚动）', source.includes('onPointerDown: startPan') && source.includes('stage.scrollLeft = scrollX - dx'))
  check('图比视口小（没放大）时不触发拖动', source.includes('stage.scrollWidth <= stage.clientWidth'))
  check('拖动松手不会误关浮层', source.includes('panDragged'))
  check('放大/拖动时光标 grab/grabbing', source.includes("cursor: 'grab'") && source.includes('[data-panning]'))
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
  walk(internals.GenerateForm({ config: noModelConfig }), node => {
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
  check('历史卡片有「高清版」按钮，说明写进 title（拿这张图当参考图）', source.includes("'高清版'") && source.includes('拿这张图当参考图'))
  check(
    '高清版并排画在原图右边（同一条记录的组图缩略条 + 角标）',
    source.includes('derivatives') && source.includes('is-stage-strip') && source.includes('is-stage-tag'),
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

  /* ---------------- 线路代理（直通/代理两条路都要能走） ---------------- */
  check('线路卡片有代理输入框（留空＝直连）', source.includes('代理（留空＝直连') && source.includes('setProxy'))
  check('保存线路时总是带上 proxy（留空＝清掉代理）', source.includes('proxy: proxy.trim() }'))
  check('新增线路能带代理', source.includes('proxy: proxy.trim() || undefined'))
  check('获取模型也走线路代理', (source.match(/proxy: proxy\.trim\(\) \|\| undefined/g) ?? []).length >= 2)
  check('代理值从宿主回填', source.includes("setProxy(provider.proxy ?? '')"))
}
