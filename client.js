/**
 * dsh-image-studio 的浏览器面板。
 *
 * 左侧栏一个「生图」入口（跟插件 / 自动化任务同一排，按钮和文字由宿主画）→ 点进去占住 DSH 的中栏。
 * 中栏里左右两栏：左栏是菜单（出图 / 历史 / 线路）加选中项的内容，右栏是图片区。
 * 大图预览和局部修改是浮层（shell.overlay），要盖住整个框架，所以不跟主面板混在一起。
 * 所有数据走 host 端 /_dsh-image-studio 接口，图片用同一接口流式回传。
 */
window.__ModuleLoader__.load({
  id: 'dsh-image-studio',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/_dsh-image-studio'
    const CSS_ID = 'dsh-image-studio-style'
    // 侧栏入口的 id 必须等于主面板的 key：宿主拿这个字符串调 selectPanel，两边不一致就跳不进去。
    const PANEL_ID = 'image-studio'

    /* ---------------- 共享状态（模块级，几个槽位之间传话用） ---------------- */
    function makeStore(initial) {
      const target = { ...initial, listeners: new Set() }
      target.notify = () => { for (const listener of target.listeners) listener() }
      return target
    }

    // section：左栏菜单选中项。open：主面板当前是不是我们（宿主刷新后会回会话页，所以不持久）。
    const store = makeStore({ open: false, section: 'generate', seed: null, seedSeq: 0, appliedSeed: 0 })
    // 右栏图片区：focus = 当前显示的那组图（含组内序号），results = 本次进面板后出的图。
    const stage = makeStore({ focus: null, results: [] })
    // 历史列表：出图表单和右栏都要读它，所以提到模块级，不藏在某个组件里。
    const history = makeStore({ items: [], path: '', error: '', busy: '', toast: '', loaded: false })
    // 两个浮层：放大预览 / 局部修改。
    const lightbox = makeStore({ value: null })
    const inpaint = makeStore({ value: null })
    // 设置也提到模块级：浮层（局部修改要线路下拉）不在主面板树里，拿不到 StudioPage 的 state。
    const configStore = makeStore({ value: null })

    /** 订阅一个模块级 store 的某个切片。 */
    function useSignal(target, pick) {
      const [value, setValue] = useState(() => pick())
      useEffect(() => {
        const listener = () => setValue(pick())
        target.listeners.add(listener)
        listener()
        return () => target.listeners.delete(listener)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [])
      return value
    }
    const useStoreValue = pick => useSignal(store, pick)
    const useStageValue = pick => useSignal(stage, pick)
    const useHistoryValue = pick => useSignal(history, pick)

    function setSection(section) {
      store.section = section
      store.notify()
    }
    /** 历史里的「复用参数 / 拿这张改图」：把参数推回出图表单，并切到出图。 */
    function pushSeed(seed) {
      store.seed = seed
      store.seedSeq += 1
      store.section = 'generate'
      store.notify()
    }
    /** 每次进面板都从零开始：上一次的种子、结果、当前图都不留（等价于以前关浮层）。 */
    function resetTransient() {
      store.seed = null
      store.appliedSeed = store.seedSeq
      stage.focus = null
      stage.results = []
      stage.notify()
      history.toast = ''
      history.notify()
    }

    /* ---------------- 右栏：当前图 ---------------- */
    /** focus = { source, key, paths[], index, prompt, title, recordId } */
    function setFocus(focus) {
      stage.focus = focus
      stage.notify()
    }
    function stepFocus(delta) {
      const focus = stage.focus
      if (!focus || (focus.paths ?? []).length < 2) return
      const total = focus.paths.length
      stage.focus = { ...focus, index: (focus.index + delta + total) % total }
      stage.notify()
    }
    function pushResult(data, prompt) {
      const item = { ...data, prompt, at: new Date().toLocaleTimeString() }
      stage.results = [item, ...stage.results].slice(0, 24)
      const paths = item.files ?? []
      if (paths.length > 0) {
        setFocus({ source: 'result', key: paths[0], paths, entries: paths.map(path => ({ path, kind: 'origin' })), index: 0, prompt, recordId: item.id ?? item.record?.id ?? null, title: `${item.model} · ${item.shape} · ${item.seconds}s` })
      }
      stage.notify()
    }
    function openLightbox() {
      const focus = stage.focus
      if (!focus) return
      lightbox.value = { paths: focus.paths, index: focus.index, prompt: focus.prompt ?? '', recordId: focus.recordId ?? null, zoom: 'fit' }
      lightbox.notify()
    }
    function closeLightbox() {
      lightbox.value = null
      lightbox.notify()
    }
    function stepLightbox(delta) {
      const value = lightbox.value
      if (!value) return
      const total = value.paths.length
      lightbox.value = { ...value, index: (value.index + delta + total) % total }
      lightbox.notify()
    }
    function setLightboxZoom(zoom) {
      const value = lightbox.value
      if (!value) return
      lightbox.value = { ...value, zoom }
      lightbox.notify()
    }
    async function revealLightboxFile() {
      const value = lightbox.value
      if (!value) return
      try {
        await api('/reveal', { method: 'POST', body: JSON.stringify({ path: value.paths[value.index] }) })
        if (lightbox.value) lightbox.value = { ...lightbox.value, error: '' }
      } catch (problem) {
        // 浮层上没有别的地方能报错，就挂在底栏下面一行。
        if (lightbox.value) lightbox.value = { ...lightbox.value, error: `打不开文件位置：${String(problem?.message ?? problem)}` }
      }
      lightbox.notify()
    }
    function openInpaint(value) {
      inpaint.value = value
      inpaint.notify()
    }
    function closeInpaint() {
      inpaint.value = null
      inpaint.notify()
    }

    /* ---------------- 历史（模块级，列表和右栏共用） ---------------- */
    async function loadHistory() {
      try {
        const data = await api('/history')
        history.items = data.items ?? []
        history.path = data.path ?? ''
        history.error = ''
        history.loaded = true
      } catch (problem) {
        history.error = String(problem.message ?? problem)
      }
      history.notify()
    }
    async function mutateHistory(label, body) {
      history.busy = label
      history.error = ''
      history.notify()
      try {
        await api('/history', { method: 'POST', body: JSON.stringify(body) })
        await loadHistory()
      } catch (problem) {
        history.error = String(problem.message ?? problem)
      } finally {
        history.busy = ''
        history.notify()
      }
    }
    /** 一条记录里所有能看的图：原图在前，衍生图（高清版 / 局部改）排后面，预览按这个顺序左右切换。 */
    function imagesOf(item) {
      const list = (item?.files ?? []).map(path => ({ path, kind: 'origin' }))
      for (const derivative of item?.derivatives ?? []) {
        for (const path of derivative?.files ?? []) {
          list.push({ path, kind: derivative?.kind === 'high' ? 'high' : derivative?.kind === 'inpaint' ? 'derived-inpaint' : 'derived' })
        }
      }
      return list
    }
    function focusHistory(item, index = 0) {
      const gallery = imagesOf(item)
      setFocus({
        source: 'history',
        key: item.id,
        paths: gallery.map(entry => entry.path),
        // 把「哪张是高清版 / 局部改」一起带上，右栏缩略图角标要用（只存 paths 就丢了）。
        entries: gallery,
        index,
        prompt: item.prompt ?? '',
        recordId: item.id,
        title: `${item.model ?? '?'} · ${item.shape ?? ''} · ${item.seconds ?? '?'}s`,
      })
    }
    /**
     * 「出高清版」用的参数：提示词/线路/模型照抄历史记录，质量抬到 high，
     * 尺寸不够大就翻一倍（封顶 4096），Gemini 线路换成 4K 档。
     * 有原图就把原图当参考图（走 edits 接口，构图和人物不容易跑偏），
     * 并带上 originId/variant：结果是挂在这条记录上的衍生图，并排画在原图右边，不新增记录。
     */
    function highSpec(record, providers) {
      const params = record?.params ?? {}
      const provider = (providers ?? []).find(item => item.id === record?.provider)
      const body = {
        prompt: record?.prompt ?? '',
        provider: record?.provider,
        model: record?.model,
        n: 1,
        originId: record?.id,
        variant: 'high',
        // 先让宿主扫一遍线路里的模型：有 2K/4K 能力的就换过去，扫不到才用上面这条线路
        autoHighres: true,
      }
      // 自动换到 Gemini 线路时要用比例；原记录没存比例就从真实像素推一个
      const ratio = params.aspectRatio || ratioFromSize(params.actualSize || params.size) || provider?.defaultRatio || ''
      if (ratio) body.aspectRatio = ratio
      // 按次计费的 -th 模型只有 generations、没有 edits，这种线路不塞参考图
      const reference = (record?.files ?? [])[0]
      if (reference && !/[-_]th$/i.test(String(record?.model ?? ''))) {
        body.referenceImages = [reference]
        body.prompt = `${body.prompt}\n\n（在这张参考图的基础上出高清版：构图、人物、文字都保持不变，只提升清晰度与细节。）`
      }
      if (provider?.kind === 'gemini-image') {
        body.imageSize = '4K'
        return body
      }
      body.quality = 'high'
      // 从「上一张的真实像素」往上翻，而不是从当初请求的尺寸翻——
      // 有些中转站不认 size，记录里的请求值比真图大，从它翻只会一直要个空头尺寸。
      body.size = bumpSize(params.actualSize || params.size || provider?.defaultSize || '1024x1024')
      return body
    }
    /**
     * 拿这张历史图当参考图，出一张高清版：结果挂在同一条记录上，
     * 在原图右边并排显示（不新增记录，也不覆盖原图）。
     */
    async function upscaleHistory(config, item) {
      if (history.busy) return
      const spec = highSpec(item, config?.providers)
      // 高清版也是几分钟起步，同样走「后台任务 + 轮询」，别把浏览器连接挂到超时。
      const run = async body => waitPanelJob((await api('/generate', { method: 'POST', body: JSON.stringify({ ...body, async: true }) })).id)
      history.busy = `high-scan:${item.id}`
      history.error = ''
      history.toast = ''
      history.notify()
      try {
        let data
        let fallback = false
        history.busy = `high:${item.id}`
        history.notify()
        try {
          data = await run(spec)
        } catch (problem) {
          // 有些中转站的 edits 接口不认放大尺寸（只给 1024/1536）：去掉 size 再试一次，
          // 至少先把「参考原图 + high」这张拿到手，别整个操作失败。
          const message = String(problem?.message ?? problem)
          if (!spec.referenceImages || !spec.size || !/size|尺寸|parameter|invalid/i.test(message)) throw problem
          const retry = { ...spec }
          delete retry.size
          data = await run(retry)
          fallback = true
        }
        const used = (spec.referenceImages ?? [])[0]
        const origin = used ? `（参考原图 ${used}）` : '（这条线路不支持参考图，按提示词重画）'
        const note = fallback ? '中转站不接受放大尺寸，已按默认尺寸出图；' : ''
        const picked = data.picked
          ? data.picked.failed
            ? `，自动挑的 ${data.picked.provider}/${data.picked.model} 没调通，已退回原线路`
            : `，自动选用 ${data.picked.provider}/${data.picked.model}`
          : '，没扫到 2K/4K 模型，仍用原线路'
        await loadHistory()
        const refreshed = history.items.find(row => row.id === item.id) ?? item
        history.toast = `${note}已出高清版${origin}${picked}，就放在这张图右边：${(data.files ?? []).join('  ') || '（没有文件路径）'}${data.shape ? `。实际 ${data.shape}` : ''}`
        if (refreshed) focusHistory(refreshed, 0)
      } catch (problem) {
        history.error = String(problem.message ?? problem)
      } finally {
        history.busy = ''
        history.notify()
      }
    }
    /** 历史条目 → 出图表单的参数。 */
    function reuseRecord(item, asReference) {
      const params = item.params ?? {}
      pushSeed({
        prompt: item.prompt ?? '',
        layout: params.layout === FOUR_PANEL ? FOUR_PANEL : 'single',
        provider: item.provider,
        model: item.model,
        size: params.size,
        quality: params.quality,
        aspectRatio: params.aspectRatio,
        imageSize: params.imageSize,
        refs: asReference ? (item.files ?? []).join('\n') : '',
      })
    }

    /**
     * 「默认模型」一栏可能是多个模型（英文逗号 / 中文逗号 / 分号 / 竖线都能分隔），
     * 出图表单就用它当候选下拉——只用这条线路挑过的模型，不去读中转站的全量清单。
     */
    function splitModels(text) {
      const list = String(text ?? '')
        .split(/[,，;；|]+/)
        .map(item => item.trim())
        .filter(Boolean)
      return Array.from(new Set(list))
    }

    async function api(path, init) {
      const response = await fetch(API + path, {
        headers: { 'content-type': 'application/json' },
        ...init,
      })
      const data = await response.json().catch(() => ({}))
      // 路由本身没挂上（宿主那半边没加载）时返回的是非 JSON；任务过期之类是带 error 的 JSON，照实回。
      if (response.status === 404 && !data?.error) {
        throw new Error(`接口 ${API}${path} 不存在（404）：插件宿主那半边没加载上来，重启 DeepSeek Harness 再试；还不行就看 %TEMP%\\dsh-image-studio.log`)
      }
      if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    /**
     * 轮询异步出图任务。
     * 慢线路一张图要几分钟，浏览器那条连接要是干等，会先报「Failed to fetch」——
     * 所以宿主收下请求就返回 job id，这里每 2 秒问一次状态。
     */
    async function waitPanelJob(id) {
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 2000))
        let status
        try {
          status = await api(`/generate-status?id=${encodeURIComponent(id)}`)
        } catch (problem) {
          const text = String(problem?.message ?? problem)
          if (/Failed to fetch|network/i.test(text)) continue
          throw problem
        }
        if (status.state === 'running') continue
        if (status.state === 'failed') throw new Error(status.error || '出图失败')
        return status.result
      }
    }

    const fileUrl = path => `${API}/file?p=${encodeURIComponent(path)}`

    const SIZE_PRESETS = [
      '1024x1024', '1536x1024', '1024x1536', '2048x2048',
      '2048x1152', '1152x2048', '3840x2160', 'auto',
    ]
    const QUALITIES = ['low', 'medium', 'high']
    // 默认 JPEG：照片类图 PNG 动辄 2MB，JPEG 几百 KB。线路不认时宿主会按真实字节定后缀。
    const FORMATS = ['jpeg', 'png', 'webp']
    const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9']
    // 画面规格：单张 / 四面板角色设定图。四面板的提示词由宿主按包内 skills/角色四图SKILL.md 拼，
    // 面板只负责选和预览，不自己拼（两边拼法一旦分家，预览就和真发出去的不一样了）。
    const FOUR_PANEL = 'four-panel'
    const LAYOUTS = [
      ['single', '单张'],
      [FOUR_PANEL, '四面板（角色设定图）'],
    ]

    /** 秒数 → 「3 分 12 秒」，出图等待用。 */
    function formatWait(seconds) {
      const total = Math.max(0, Math.round(Number(seconds) || 0))
      if (total < 60) return `${total} 秒`
      return `${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, '0')} 秒`
    }

    /** 从 "1024x1536" 推最接近的比例，用来喂 Gemini 线路。 */
    function ratioFromSize(size) {
      const hit = /^(\d{2,5})x(\d{2,5})$/i.exec(String(size ?? '').trim().replace(/×/g, 'x'))
      if (!hit) return ''
      const width = Number(hit[1])
      const height = Number(hit[2])
      if (!width || !height) return ''
      const value = width / height
      let best = ''
      let diff = Infinity
      for (const ratio of RATIOS) {
        const [w, hh] = String(ratio).split(':').map(Number)
        if (!w || !hh) continue
        const gap = Math.abs(w / hh - value)
        if (gap < diff) { diff = gap; best = ratio }
      }
      return best
    }

    /** 1024x1024 → 2048x2048；已经够大（任一边 ≥2048）就原样。 */
    function bumpSize(size) {
      const text = String(size ?? '').trim().replace(/×/g, 'x')
      const hit = /^(\d{2,5})x(\d{2,5})$/i.exec(text)
      if (!hit) return size ?? '1024x1024'
      const width = Number(hit[1])
      const height = Number(hit[2])
      if (width >= 2048 || height >= 2048) return `${width}x${height}`
      const cap = value => Math.min(4096, Math.round(value * 2))
      return `${cap(width)}x${cap(height)}`
    }

    /* ---------------- 左栏：出图表单 ---------------- */
    function GenerateForm({ config }) {
      // 草稿存在模块级 store 里：切到「历史/线路」再回来、或者面板被宿主重挂，不用重打一遍。
      const draft = store.draft ?? {}
      const [prompt, setPrompt] = useState(() => (typeof draft.prompt === 'string' ? draft.prompt : ''))
      const [layout, setLayout] = useState(() => (draft.layout === FOUR_PANEL ? FOUR_PANEL : 'single'))
      const [preview, setPreview] = useState('')
      const [previewOpen, setPreviewOpen] = useState(false)
      const [provider, setProvider] = useState('')
      const [model, setModel] = useState('')
      const [size, setSize] = useState('1024x1024')
      const [quality, setQuality] = useState('low')
      const [ratio, setRatio] = useState('1:1')
      const [imageSize, setImageSize] = useState('1K')
      const [count, setCount] = useState(1)
      const [format, setFormat] = useState('jpeg')
      const [refs, setRefs] = useState(() => (typeof draft.refs === 'string' ? draft.refs : ''))
      const [refHints, setRefHints] = useState([])
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      // 出图可能要十分钟：把「已经等了多久」显示出来，别让人以为卡死。
      const [startedAt, setStartedAt] = useState(0)
      const [clock, setClock] = useState(0)

      const providers = config?.providers ?? []
      const current = providers.find(item => item.id === provider) ?? providers[0]
      const isGemini = current?.kind === 'gemini-image'
      const fourPanel = layout === FOUR_PANEL

      useEffect(() => {
        store.draft = { prompt, layout, refs }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [prompt, layout, refs])

      useEffect(() => {
        if (!busy) return undefined
        const timer = setInterval(() => setClock(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [busy])
      const waited = busy && startedAt ? Math.max(0, Math.round((clock - startedAt) / 1000)) : 0

      // 模型候选 = 这条线路「默认模型」里勾的那几个，不去读中转站全量清单。
      // 线路配了模型就一直用下拉；从历史带进来的模型不在清单里时，临时把它补成一个选项，
      // 免得出现一个既不能选、又不知道从哪来的值。线路一个模型都没配才退回自由输入。
      const modelOptions = splitModels(current?.defaultModel)
      const selectOptions = modelOptions.length === 0 || model === '' || modelOptions.includes(model)
        ? modelOptions
        : [...modelOptions, model]
      const modelValue = model || modelOptions[0] || ''
      const showSelect = selectOptions.length > 0

      useEffect(() => {
        if (!provider && providers.length > 0) setProvider(config?.defaultProvider || providers[0].id)
      }, [config])

      // 换线路：模型自动跟着这条线路的默认模型走（多个时取第一个）
      useEffect(() => {
        if (!current) return
        const list = splitModels(current.defaultModel)
        setModel(list[0] ?? '')
        if (current.defaultSize) setSize(current.defaultSize)
        if (current.defaultQuality) setQuality(current.defaultQuality)
        if (current.defaultImageSize) setImageSize(current.defaultImageSize)
      }, [current?.id, current?.defaultModel])

      // 历史里点了「复用参数 / 拿这张改图」，参数会推到这里（同一次 pushSeed 只灌一次）
      const seedSeq = useStoreValue(() => store.seedSeq)
      useEffect(() => {
        const seed = store.seed
        if (!seed) return
        if (store.appliedSeed === store.seedSeq) return
        store.appliedSeed = store.seedSeq
        if (typeof seed.prompt === 'string') setPrompt(seed.prompt)
        if (seed.layout) setLayout(seed.layout)
        if (seed.provider) setProvider(seed.provider)
        if (seed.model) setModel(seed.model)
        if (seed.size) setSize(seed.size)
        if (seed.quality) setQuality(seed.quality)
        if (seed.aspectRatio) setRatio(seed.aspectRatio)
        if (seed.imageSize) setImageSize(seed.imageSize)
        if (typeof seed.refs === 'string') setRefs(seed.refs)
      }, [seedSeq])

      /** 参考图路径最容易打错（漏一个 \）：失焦时先问宿主 /stat，能修的显示修好的路径，修不了给候选文件名。 */
      const checkRefs = useCallback(async () => {
        const list = refs.split(/\r?\n/).map(item => item.trim()).filter(Boolean).slice(0, 6)
        if (list.length === 0) {
          setRefHints([])
          return
        }
        const out = []
        for (const line of list) {
          try {
            out.push({ line, ...(await api(`/stat?p=${encodeURIComponent(line)}`)) })
          } catch (problem) {
            out.push({ line, exists: false, error: `路径检查失败：${String(problem?.message ?? problem)}` })
          }
        }
        setRefHints(out)
      }, [refs])

      const useCandidate = useCallback((line, candidate) => {
        setRefs(prev => prev
          .split(/\r?\n/)
          .map(item => item.trim() === line.trim() ? candidate : item)
          .join('\n'))
        setRefHints([])
      }, [])

      /** 切「单张 / 四面板」：四面板必须方图（2x2 拼非方图会被压扁），顺手把尺寸对齐。 */
      const changeLayout = useCallback(value => {
        setLayout(value)
        setPreview('')
        setPreviewOpen(false)
        if (value !== FOUR_PANEL) return
        if (isGemini) {
          setRatio('1:1')
          return
        }
        setSize(prev => {
          const hit = /^(\d{2,5})x(\d{2,5})$/i.exec(String(prev ?? '').trim().replace(/×/g, 'x'))
          return hit && hit[1] === hit[2] ? prev : '1024x1024'
        })
      }, [isGemini])

      /** 预览「按 SKILL 拼出来的整段提示词」：拼法在宿主，面板只显示，不改。 */
      const loadPreview = useCallback(async () => {
        if (previewOpen) {
          setPreviewOpen(false)
          return
        }
        if (!prompt.trim()) {
          setError('先写角色描述，再预览拼好的提示词')
          return
        }
        try {
          const data = await api('/prompt-preview', {
            method: 'POST',
            body: JSON.stringify({ layout: FOUR_PANEL, prompt: prompt.trim() }),
          })
          setPreview(String(data.prompt ?? ''))
          setPreviewOpen(true)
          setError('')
        } catch (problem) {
          setError(String(problem.message ?? problem))
        }
      }, [previewOpen, prompt])

      const submit = useCallback(async () => {
        if (!prompt.trim() || busy) return
        setBusy(true)
        setError('')
        setStartedAt(Date.now())
        setClock(Date.now())
        try {
          const body = { prompt: prompt.trim(), provider: current?.id, model: (model || modelValue).trim() || undefined, n: count }
          if (layout === FOUR_PANEL) body.layout = FOUR_PANEL
          if (isGemini) {
            body.aspectRatio = ratio
            body.imageSize = imageSize
          } else {
            body.size = size
            body.quality = quality
          }
          body.outputFormat = format
          const list = refs.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
          if (list.length > 0) body.referenceImages = list
          // 交给宿主在后台跑，再轮询状态：慢线路不再把浏览器连接挂到超时。
          const started = await api('/generate', { method: 'POST', body: JSON.stringify({ ...body, async: true }) })
          const data = await waitPanelJob(started.id)
          pushResult(data, body.prompt)
          void loadHistory()
        } catch (problem) {
          const text = String(problem?.message ?? problem)
          setError(/Failed to fetch/i.test(text)
            ? `${text}（浏览器没拿到宿主的响应：看一眼宿主进程是不是被重启了，或者换条线路再试）`
            : text)
        } finally {
          setBusy(false)
        }
      }, [prompt, busy, current?.id, model, modelValue, count, isGemini, ratio, imageSize, size, quality, format, refs, layout])

      return h('div', { className: 'is-form' },
        h('label', { className: 'is-label' }, '提示词'),
        h('textarea', {
          className: 'is-textarea',
          rows: 6,
          value: prompt,
          placeholder: '一只戴红围巾的柴犬，扁平插画风，米白背景；改图时写清「什么不变 + 什么要变」',
          onChange: event => setPrompt(event.target.value),
          onKeyDown: event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') submit()
          },
        }),
        h('div', { className: 'is-field' },
          h('label', { className: 'is-label' }, '画面'),
          h('select', {
            className: 'is-input',
            value: layout,
            onChange: event => changeLayout(event.target.value),
          }, LAYOUTS.map(([value, text]) => h('option', { key: value, value }, text))),
          fourPanel
            ? h('div', { className: 'is-hint' },
              '四面板：上面只写角色本身（谁、年纪、体型、脸、发型、服装、装备、气质），宿主按角色四图 SKILL 拼成 2x2 设定图（正脸 / 侧脸 / 正面身无脸 / 背面身，冷灰棚拍 #606570），画布自动改方图。')
            : null,
          fourPanel
            ? h('div', { className: 'is-row' },
              h('button', { className: 'is-btn is-mini', onClick: loadPreview }, previewOpen ? '收起拼好的提示词' : '看看拼出来的提示词'),
              h('span', { className: 'is-hint' }, '预览和真正发出去的是同一段'),
            )
            : null,
          fourPanel && previewOpen
            ? h('textarea', {
              className: 'is-textarea is-short',
              rows: 10,
              readOnly: true,
              value: preview,
            })
            : null,
        ),
        h('div', { className: 'is-field' },
          h('label', { className: 'is-label' }, '线路'),
          h('select', {
            className: 'is-input',
            value: current?.id ?? '',
            onChange: event => setProvider(event.target.value),
          }, providers.map(item => h('option', { key: item.id, value: item.id }, `${item.label}（${item.id}）`))),
        ),
        h('div', { className: 'is-field' },
          h('label', { className: 'is-label' }, '模型（跟线路的默认模型联动）'),
          showSelect
            ? h('select', {
              className: 'is-input',
              value: modelValue,
              onChange: event => setModel(event.target.value),
            }, selectOptions.map(name => h('option', { key: name, value: name }, name)))
            : h('input', {
              className: 'is-input',
              value: model,
              placeholder: '例如 gpt-image-2.6-sunburst',
              onChange: event => setModel(event.target.value),
            }),
        ),
        isGemini
          ? h('div', { className: 'is-row' },
            h('div', { className: 'is-field is-grow' },
              h('label', { className: 'is-label' }, '比例'),
              h('select', { className: 'is-input', value: ratio, onChange: event => setRatio(event.target.value) },
                RATIOS.map(item => h('option', { key: item, value: item }, item))),
            ),
            h('div', { className: 'is-field is-narrow' },
              h('label', { className: 'is-label' }, '分辨率档'),
              h('select', { className: 'is-input', value: imageSize, onChange: event => setImageSize(event.target.value) },
                ['1K', '2K', '4K'].map(item => h('option', { key: item, value: item }, item))),
            ),
          )
          : h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '尺寸（可自由填 宽x高）'),
            h('input', {
              className: 'is-input',
              value: size,
              list: 'is-size-presets',
              placeholder: '1024x1024 / 1536x1024 / auto',
              onChange: event => setSize(event.target.value),
            }),
            h('datalist', { id: 'is-size-presets' },
              SIZE_PRESETS.map(item => h('option', { key: item, value: item }))),
          ),
        isGemini
          ? null
          : h('div', { className: 'is-row' },
            h('div', { className: 'is-field is-grow' },
              h('label', { className: 'is-label' }, '质量（省钱看这里）'),
              h('select', { className: 'is-input', value: quality, onChange: event => setQuality(event.target.value) },
                QUALITIES.map(item => h('option', { key: item, value: item }, item))),
            ),
            h('div', { className: 'is-field is-narrow' },
              h('label', { className: 'is-label' }, '张数'),
              h('input', {
                className: 'is-input',
                type: 'number',
                min: 1,
                max: 4,
                value: count,
                onChange: event => setCount(Math.min(4, Math.max(1, Number(event.target.value) || 1))),
              }),
            ),
          ),
        isGemini
          ? h('div', { className: 'is-field is-narrow' },
            h('label', { className: 'is-label' }, '张数'),
            h('input', {
              className: 'is-input',
              type: 'number',
              min: 1,
              max: 4,
              value: count,
              onChange: event => setCount(Math.min(4, Math.max(1, Number(event.target.value) || 1))),
            }),
          )
          : null,
        h('div', { className: 'is-field' },
          h('label', { className: 'is-label' }, '格式'),
          h('select', { className: 'is-input', value: format, onChange: event => setFormat(event.target.value) },
            FORMATS.map(item => h('option', { key: item, value: item }, item))),
        ),
        h('div', { className: 'is-field' },
          h('label', { className: 'is-label' }, '参考图（绝对路径，一行一张；填了就改图）'),
          h('textarea', {
            className: 'is-textarea is-short',
            rows: 2,
            value: refs,
            placeholder: 'D:\\pics\\ref.png',
            onChange: event => setRefs(event.target.value),
            onBlur: checkRefs,
          }),
          refHints.filter(item => item.exists === false).map(item => h('div', { key: item.line, className: 'is-error' },
            h('span', null, item.error ?? `路径不存在：${item.line}`),
            ' ',
            (item.candidates ?? []).slice(0, 3).map(candidate => h('button', {
              key: candidate,
              className: 'is-btn is-mini',
              title: candidate,
              onClick: () => useCandidate(item.line, candidate),
            }, '用这个')))),
          refHints.filter(item => item.exists && item.repaired).map(item => h('div', { key: item.line, className: 'is-hint' }, `路径已自动补全：${item.path}`)),
        ),
        h('div', { className: 'is-row is-actions' },
          h('button', {
            className: 'is-btn is-primary',
            disabled: busy || !prompt.trim(),
            onClick: submit,
          }, busy ? `生成中…（已等 ${formatWait(waited)}）` : '生成（Ctrl+Enter）'),
        ),
        busy
          ? h('div', { className: 'is-hint' }, '四面板 / 改图这条线路实测要 3–10 分钟（我刚测的一张 9 分 53 秒），别关面板；出图会自动显示在右边。')
          : !prompt.trim()
            ? h('div', { className: 'is-hint' }, '提示词是空的——在上面「提示词」框里写角色描述，这个按钮才会亮。')
            : h('div', { className: 'is-hint' }, 'low + 1024² 最便宜；改图会多收输入图的钱。结果在右边。'),
        error ? h('div', { className: 'is-error' }, error) : null,
      )
    }

    /* ---------------- 左栏：历史列表 ---------------- */
    /**
     * 一条历史记录：点卡片＝把这组图送到右栏。
     * 「改提示词」的请求必须带 op:'edit'——宿主把只带 id 的 POST 当成删记录（早期真出过这个 bug）。
     */
    function HistoryCard({ item, config, on }) {
      const busy = useHistoryValue(() => history.busy)
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState(item.prompt ?? '')
      const [saving, setSaving] = useState(false)
      const gallery = imagesOf(item)

      const save = async () => {
        setSaving(true)
        try {
          await mutateHistory('edit', { op: 'edit', id: item.id, prompt: draft })
          setEditing(false)
        } finally {
          setSaving(false)
        }
      }

      return h('div', {
        className: on ? 'is-hist is-hist-on' : 'is-hist',
        onClick: () => focusHistory(item, 0),
      },
        h('div', { className: 'is-hist-top' },
          gallery[0]
            ? h('img', { className: 'is-hist-thumb', src: fileUrl(gallery[0].path), alt: item.prompt ?? '', loading: 'lazy' })
            : h('div', { className: 'is-hist-thumb is-hist-none' }, '无图'),
          h('div', { className: 'is-hist-text' },
            h('div', { className: 'is-hist-prompt' }, item.prompt || '(空提示词)'),
            h('div', { className: 'is-dim' },
              item.params?.layout === FOUR_PANEL ? h('span', { className: 'is-badge' }, '四面板') : null,
              item.originId ? h('span', { className: 'is-badge is-badge-ghost' }, '衍生') : null,
              `${item.model ?? '?'} · ${item.shape ?? ''} · ${item.source === 'panel' ? '面板' : '对话'}`),
            gallery.length > 1 ? h('div', { className: 'is-dim' }, `含 ${gallery.length} 张（高清版/局部改）`) : null,
          ),
        ),
        editing
          ? h('div', { className: 'is-hist-edit' },
            h('textarea', {
              className: 'is-textarea',
              rows: 4,
              value: draft,
              onChange: event => setDraft(event.target.value),
            }),
            h('div', { className: 'is-row is-actions' },
              h('button', {
                className: 'is-btn is-mini is-primary',
                disabled: saving,
                onClick: event => { event.stopPropagation(); void save() },
              }, saving ? '保存中…' : '保存提示词'),
              h('button', {
                className: 'is-btn is-mini',
                onClick: event => { event.stopPropagation(); setDraft(item.prompt ?? ''); setEditing(false) },
              }, '取消'),
            ),
          )
          : null,
        h('div', { className: 'is-hist-acts' },
          h('button', {
            className: 'is-btn is-mini',
            onClick: event => { event.stopPropagation(); setEditing(value => !value) },
          }, editing ? '收起' : '改提示词'),
          h('button', { className: 'is-btn is-mini', onClick: event => { event.stopPropagation(); reuseRecord(item, false) } }, '复用'),
          h('button', { className: 'is-btn is-mini', onClick: event => { event.stopPropagation(); reuseRecord(item, true) } }, '改图'),
          h('button', {
            className: 'is-btn is-mini',
            disabled: Boolean(busy),
            title: '拿这张图当参考图，另出一张高清版（质量 high + 尺寸翻倍；原图和原记录都不动）',
            onClick: event => { event.stopPropagation(); upscaleHistory(config, item) },
          }, busy === `high-scan:${item.id}` ? '找高清模型…' : busy === `high:${item.id}` ? '高清中…' : '高清版'),
          h('button', {
            className: 'is-btn is-mini',
            disabled: Boolean(busy),
            onClick: event => { event.stopPropagation(); mutateHistory('drop', { id: item.id }) },
          }, '删'),
        ),
      )
    }

    function HistoryList({ config }) {
      const items = useHistoryValue(() => history.items)
      const error = useHistoryValue(() => history.error)
      const busy = useHistoryValue(() => history.busy)
      const loaded = useHistoryValue(() => history.loaded)
      const focus = useStageValue(() => stage.focus)
      const resultCount = useStageValue(() => stage.results.length)

      useEffect(() => {
        if (!history.loaded) void loadHistory()
      }, [])
      // 刚出过图：列表跟着刷新一次，新记录立刻出现在左栏
      useEffect(() => {
        if (resultCount > 0) void loadHistory()
      }, [resultCount])

      if (error && items.length === 0) {
        return h('div', { className: 'is-form' },
          h('div', { className: 'is-error' }, error),
          h('button', { className: 'is-btn', onClick: loadHistory }, '重试'))
      }

      return h('div', { className: 'is-form' },
        h('div', { className: 'is-row is-actions' },
          h('span', { className: 'is-dim' }, `共 ${items.length} 条`),
          h('button', { className: 'is-btn is-mini', disabled: busy === 'clear' || items.length === 0, onClick: () => mutateHistory('clear', { op: 'clear' }) }, '清空'),
          h('button', { className: 'is-btn is-mini', onClick: loadHistory }, '刷新'),
        ),
        !loaded
          ? h('div', { className: 'is-empty' }, '读取历史中…')
          : items.length === 0
            ? h('div', { className: 'is-empty' }, '还没有生成记录。去「出图」画一张，回来这里改、复用、删。')
            : items.map(item => h(HistoryCard, {
              key: item.id,
              item,
              config,
              on: focus?.source === 'history' && focus.key === item.id,
            })),
        error && items.length > 0 ? h('div', { className: 'is-error' }, error) : null,
      )
    }

    /* ---------------- 右栏：图片区 ---------------- */
    function ImageStage({ config }) {
      const focus = useStageValue(() => stage.focus)
      const results = useStageValue(() => stage.results)
      const toast = useHistoryValue(() => history.toast)
      const busy = useHistoryValue(() => history.busy)
      const records = useHistoryValue(() => history.items)

      const paths = focus?.paths ?? []
      const current = paths.length > 0 ? paths[Math.min(focus.index ?? 0, paths.length - 1)] : ''
      // 刚出的图没有 recordId（宿主返回体里不带），就按文件路径回查历史，
      // 这样「出高清版 / 复用参数」对刚出完的图也立刻可用。
      const record = (focus?.recordId ? records.find(item => item.id === focus.recordId) : null)
        ?? (current ? records.find(item => (item.files ?? []).includes(current)) : null)
        ?? null

      const copyPath = () => {
        if (!current) return
        try {
          navigator.clipboard?.writeText(current)
        } catch {
          /* 没有剪贴板权限就算了，路径本来就显示在旁边 */
        }
      }

      return h('div', { className: 'is-stage' },
        h('div', { className: 'is-stage-head' },
          h('span', { className: 'is-stage-title' }, focus ? focus.title ?? '当前图' : '图片区'),
          paths.length > 1
            ? h('button', { className: 'is-btn is-mini', onClick: () => stepFocus(-1) }, '‹ 上一张')
            : null,
          paths.length > 1
            ? h('span', { className: 'is-dim' }, `${(focus.index ?? 0) + 1} / ${paths.length}`)
            : null,
          paths.length > 1
            ? h('button', { className: 'is-btn is-mini', onClick: () => stepFocus(1) }, '下一张 ›')
            : null,
          h('span', { className: 'is-stage-spacer' }),
          current ? h('button', { className: 'is-btn is-mini', onClick: openLightbox }, '放大') : null,
          current ? h('button', { className: 'is-btn is-mini', onClick: copyPath }, '复制路径') : null,
          current ? h('button', {
            className: 'is-btn is-mini',
            onClick: () => openInpaint({ path: current, originId: record?.id ?? null, prompt: focus.prompt ?? '' }),
          }, '局部修改') : null,
          record ? h('button', {
            className: 'is-btn is-mini',
            disabled: Boolean(busy),
            title: '拿这张图当参考图，另出一张高清版（原图和原记录都不动）',
            onClick: () => upscaleHistory(config, record),
          }, '出高清版') : null,
          record ? h('button', { className: 'is-btn is-mini', onClick: () => reuseRecord(record, false) }, '复用参数') : null,
          record ? h('button', { className: 'is-btn is-mini', onClick: () => reuseRecord(record, true) }, '拿这张改图') : null,
        ),
        current
          ? h('div', { className: 'is-stage-body' },
            h('img', {
              className: 'is-stage-img',
              src: fileUrl(current),
              alt: focus.prompt ?? '',
              title: `${current}\n点一下放大看`,
              onClick: openLightbox,
            }),
          )
          : h('div', { className: 'is-stage-body' },
            h('div', { className: 'is-empty' }, '还没有图。左边写完提示词按生成，出图结果会显示在这里。'),
          ),
        paths.length > 1
          ? h('div', { className: 'is-stage-strip' }, (focus.entries ?? paths.map(path => ({ path, kind: 'origin' }))).map((entry, index) => h('span', {
            key: entry.path,
            className: 'is-stage-wrap',
          },
            h('img', {
              className: index === (focus.index ?? 0) ? 'is-stage-thumb is-stage-thumb-on' : 'is-stage-thumb',
              src: fileUrl(entry.path),
              alt: entry.path,
              title: entry.path,
              onClick: () => setFocus({ ...focus, index }),
            }),
            entry.kind === 'high' ? h('span', { className: 'is-stage-tag' }, '高清版')
              : entry.kind === 'derived-inpaint' ? h('span', { className: 'is-stage-tag' }, '局部改')
                : null,
          )))
          : null,
        toast ? h('div', { className: 'is-ok is-stage-toast' }, toast) : null,
        results.length > 0
          ? h('div', { className: 'is-stage-recent' },
            h('div', { className: 'is-label' }, `本次出图（${results.length}）`),
            h('div', { className: 'is-stage-grid' }, results.map((item, index) => {
              const path = (item.files ?? [])[0] ?? ''
              return h('div', { key: `${path}-${index}`, className: 'is-stage-cell' },
                path
                  ? h('img', {
                    className: stage.focus?.key === path ? 'is-stage-thumb is-stage-thumb-on' : 'is-stage-thumb',
                    src: fileUrl(path),
                    alt: item.prompt ?? '',
                    title: `${item.prompt ?? ''}\n${(item.files ?? []).join('\n')}`,
                    onClick: () => setFocus({
                      source: 'result', key: path, paths: item.files ?? [],
                      entries: (item.files ?? []).map(entry => ({ path: entry, kind: 'origin' })), index: 0,
                      prompt: item.prompt ?? '', recordId: item.id ?? null,
                      title: `${item.model} · ${item.shape} · ${item.seconds}s`,
                    }),
                  })
                  : h('div', { className: 'is-hist-thumb is-hist-none' }, '无文件'),
                (item.texts ?? []).length ? h('div', { className: 'is-hint' }, (item.texts ?? []).join('；')) : null,
              )
            })),
          )
          : null,
      )
    }

    /* ---------------- 线路页（右栏） ---------------- */
    /** 「获取模型」之后的可勾选清单：勾上就把名字写进默认模型框。 */
    function ModelList({ items, picked, onToggle }) {
      if (!items || items.length === 0) return null
      return h('div', { className: 'is-models' }, items.map(item => h('label', {
        key: item.name,
        className: picked.includes(item.name) ? 'is-chip is-chip-on' : 'is-chip',
        title: item.imageish ? '看着像生图模型' : '通用模型（多半画不了图）',
      },
        h('input', {
          type: 'checkbox',
          checked: picked.includes(item.name),
          onChange: () => onToggle(item.name),
        }),
        h('span', null, item.name),
        item.imageish ? h('span', { className: 'is-chip-dot' }, '●') : null,
      )))
    }
    function ProviderCard({ provider, onSaved }) {
      const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? '')
      const [apiKey, setApiKey] = useState('')
      const [model, setModel] = useState(provider.defaultModel ?? '')
      const [kind, setKind] = useState(provider.kind ?? 'openai-images')
      const [proxy, setProxy] = useState(provider.proxy ?? '')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [models, setModels] = useState([])
      const [picked, setPicked] = useState([])

      useEffect(() => {
        setBaseUrl(provider.baseUrl ?? '')
        setModel(provider.defaultModel ?? '')
        setKind(provider.kind ?? 'openai-images')
        setProxy(provider.proxy ?? '')
        setApiKey('')
        setModels([])
        setPicked([])
      }, [provider.id, provider.baseUrl, provider.defaultModel, provider.kind, provider.proxy])

      const run = async (task) => {
        setBusy(true)
        setNote('')
        try {
          setNote(await task())
        } catch (problem) {
          setNote(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }

      const save = () => run(async () => {
        // proxy 总是带上：留空就是显式清掉代理换回直连
        const body = { provider: provider.id, baseUrl: baseUrl.trim(), defaultModel: model.trim(), kind, proxy: proxy.trim() }
        if (apiKey.trim()) body.apiKey = apiKey.trim()
        await api('/config', { method: 'POST', body: JSON.stringify(body) })
        setApiKey('')
        await onSaved()
        return '已保存，立刻生效'
      })

      const test = () => run(async () => {
        const data = await api(`/test?provider=${encodeURIComponent(provider.id)}`)
        const first = data.results?.[0]
        if (!first) return '没结果'
        return first.ok
          ? `连通 ${first.count} 个模型，生图相关：${(first.models ?? []).join(', ') || '（没看到生图模型，多半分组不对）'}`
          : `失败：${first.text}`
      })

      const remove = () => run(async () => {
        if (typeof window !== 'undefined' && window.confirm && !window.confirm(`删掉线路「${provider.label}」？（出图记录和历史不动；出厂线路删了重启也不会自己回来）`)) {
          return '已取消'
        }
        const data = await api('/config', { method: 'POST', body: JSON.stringify({ op: 'delete-provider', provider: provider.id }) })
        await onSaved()
        return `已删除，剩 ${data.providers?.length ?? 0} 条线路`
      })

      const toggleModel = (name) => {
        const next = picked.includes(name) ? picked.filter(item => item !== name) : [...picked, name]
        setPicked(next)
        if (next.length > 0) setModel(next.join(', '))
      }

      const fetchModels = () => run(async () => {
        const data = await api('/models', {
          method: 'POST',
          body: JSON.stringify({
            provider: provider.id,
            baseUrl: baseUrl.trim() || undefined,
            apiKey: apiKey.trim() || undefined,
            proxy: proxy.trim() || undefined,
            kind,
          }),
        })
        setModels(data.models ?? [])
        setPicked([])
        return `拿到 ${data.count} 个模型，勾上要用的那个`
      })

      return h('div', { className: 'is-provider' },
        h('div', { className: 'is-provider-head' },
          h('strong', null, provider.label),
          h('code', { className: 'is-dim' }, provider.id),
          h('span', { className: provider.hasKey ? 'is-ok' : 'is-bad' }, provider.hasKey ? `key ${provider.keyHint}` : '没有 key'),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '接口地址 baseUrl（/v1 可省）'),
            h('input', {
              className: 'is-input',
              value: baseUrl,
              placeholder: 'https://host 或 https://host/v1',
              onChange: event => setBaseUrl(event.target.value),
            }),
          ),
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '协议'),
            h('select', { className: 'is-input', value: kind, onChange: event => setKind(event.target.value) },
              h('option', { value: 'openai-images' }, 'OpenAI /images'),
              h('option', { value: 'gemini-image' }, 'Gemini generateContent')),
          ),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '默认模型'),
            h('input', { className: 'is-input', value: model, placeholder: 'gpt-image-2.6-flare', onChange: event => setModel(event.target.value) }),
          ),
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, 'key（留空＝不改）'),
            h('input', {
              className: 'is-input',
              type: 'password',
              value: apiKey,
              placeholder: provider.hasKey ? '已设置，留空保持不变' : 'sk-...',
              onChange: event => setApiKey(event.target.value),
            }),
          ),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '代理（留空＝直连；保存时留空会清掉旧代理）'),
            h('input', {
              className: 'is-input',
              value: proxy,
              placeholder: 'http://127.0.0.1:7890（Clash/v2rayN 的 HTTP 混合端口；socks5 不支持）',
              onChange: event => setProxy(event.target.value),
            }),
          ),
        ),
        h('div', { className: 'is-row is-actions' },
          h('button', { className: 'is-btn', disabled: busy, onClick: fetchModels }, '获取模型'),
          h('span', { className: 'is-hint' }, '用当前 baseUrl + key 拉模型清单，勾上会写进默认模型'),
        ),
        h(ModelList, { items: models, picked, onToggle: toggleModel }),
        h('div', { className: 'is-row is-actions' },
          h('button', { className: 'is-btn is-primary', disabled: busy, onClick: save }, busy ? '处理中…' : '保存'),
          h('button', { className: 'is-btn', disabled: busy, onClick: test }, '测连通'),
          h('button', { className: 'is-btn is-danger', disabled: busy, onClick: remove }, '删除线路'),
          note ? h('span', { className: 'is-hint' }, note) : null,
        ),
      )
    }

    function NewProviderForm({ onSaved }) {
      const [id, setId] = useState('')
      const [label, setLabel] = useState('')
      const [baseUrl, setBaseUrl] = useState('')
      const [apiKey, setApiKey] = useState('')
      const [model, setModel] = useState('')
      const [kind, setKind] = useState('openai-images')
      const [proxy, setProxy] = useState('')
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [open, setOpen] = useState(false)
      const [models, setModels] = useState([])
      const [picked, setPicked] = useState([])

      const toggleModel = (name) => {
        const next = picked.includes(name) ? picked.filter(item => item !== name) : [...picked, name]
        setPicked(next)
        if (next.length > 0) setModel(next.join(', '))
      }

      const fetchModels = async () => {
        setBusy(true)
        setNote('')
        try {
          const data = await api('/models', {
            method: 'POST',
            body: JSON.stringify({
              baseUrl: baseUrl.trim(),
              apiKey: apiKey.trim() || undefined,
              proxy: proxy.trim() || undefined,
              kind,
            }),
          })
          setModels(data.models ?? [])
          setPicked([])
          setNote(`拿到 ${data.count} 个模型，勾上要用的那个（带 ● 的像生图模型）`)
        } catch (problem) {
          setNote(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }

      if (!open) {
        return h('button', { className: 'is-btn', onClick: () => setOpen(true) }, '+ 新增线路')
      }

      const create = async () => {
        setBusy(true)
        setNote('')
        try {
          const name = id.trim() || `relay-${Date.now().toString(36).slice(-4)}`
          const data = await api('/config', {
            method: 'POST',
            body: JSON.stringify({
              provider: name,
              label: label.trim() || name,
              baseUrl: baseUrl.trim(),
              apiKey: apiKey.trim() || undefined,
              defaultModel: model.trim() || undefined,
              proxy: proxy.trim() || undefined,
              kind,
            }),
          })
          await onSaved()
          setId('')
          setLabel('')
          setBaseUrl('')
          setApiKey('')
          setModel('')
          setProxy('')
          setModels([])
          setPicked([])
          setNote(`已加线路 ${name}，现在共 ${data.providers?.length ?? 0} 条`)
        } catch (problem) {
          setNote(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'is-provider' },
        h('div', { className: 'is-provider-head' },
          h('strong', null, '新增线路'),
          h('span', { className: 'is-dim' }, '填中转站地址和 key 就行'),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '线路 id（英文，留空自动起名）'),
            h('input', { className: 'is-input', value: id, placeholder: 'my-relay', onChange: event => setId(event.target.value) }),
          ),
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '显示名'),
            h('input', { className: 'is-input', value: label, placeholder: '我的中转站', onChange: event => setLabel(event.target.value) }),
          ),
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '协议'),
            h('select', { className: 'is-input', value: kind, onChange: event => setKind(event.target.value) },
              h('option', { value: 'openai-images' }, 'OpenAI /images'),
              h('option', { value: 'gemini-image' }, 'Gemini generateContent')),
          ),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '接口地址 baseUrl（/v1 可省）'),
            h('input', {
              className: 'is-input',
              value: baseUrl,
              placeholder: 'https://host 或 https://host/v1',
              onChange: event => setBaseUrl(event.target.value),
            }),
          ),
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, 'key'),
            h('input', { className: 'is-input', type: 'password', value: apiKey, placeholder: 'sk-...', onChange: event => setApiKey(event.target.value) }),
          ),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '代理（留空＝直连）'),
            h('input', {
              className: 'is-input',
              value: proxy,
              placeholder: 'http://127.0.0.1:7890（Clash/v2rayN 的 HTTP 混合端口；socks5 不支持）',
              onChange: event => setProxy(event.target.value),
            }),
          ),
        ),
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '默认模型（可以用右边按钮拉清单勾选）'),
            h('input', { className: 'is-input', value: model, placeholder: 'gpt-image-2.6-flare', onChange: event => setModel(event.target.value) }),
          ),
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, ' '),
            h('button', {
              className: 'is-btn',
              disabled: busy || !baseUrl.trim() || !apiKey.trim(),
              onClick: fetchModels,
            }, '获取模型'),
          ),
        ),
        h(ModelList, { items: models, picked, onToggle: toggleModel }),
        h('div', { className: 'is-row is-actions' },
          h('button', { className: 'is-btn is-primary', disabled: busy, onClick: create }, busy ? '添加中…' : '添加'),
          h('button', { className: 'is-btn', onClick: () => setOpen(false) }, '收起'),
          note ? h('span', { className: 'is-hint' }, note) : null,
        ),
      )
    }

    function ConfigPane({ config, reload }) {
      const [defaultProvider, setDefaultProvider] = useState(config?.defaultProvider ?? '')
      const [outputDir, setOutputDir] = useState(config?.outputDir ?? '')
      const [picking, setPicking] = useState(false)
      const [pickNote, setPickNote] = useState('')
      const providers = config?.providers ?? []

      useEffect(() => {
        setDefaultProvider(config?.defaultProvider ?? '')
        setOutputDir(config?.outputDir ?? '')
      }, [config?.defaultProvider, config?.outputDir])

      /** 用宿主自带的系统文件夹选择框挑出图目录（只有桌面版本机有原生选择器）。 */
      const pickOutputDir = async () => {
        if (picking) return
        setPicking(true)
        setPickNote('')
        try {
          const data = await api('/pick-dir', { method: 'POST', body: '{}' })
          if (data?.path) {
            setOutputDir(data.path)
            setPickNote('选好了，点「保存」才写进设置')
          } else if (data?.canceled) {
            setPickNote('已取消')
          }
        } catch (problem) {
          setPickNote(String(problem.message ?? problem))
        } finally {
          setPicking(false)
        }
      }

      const saveGlobal = async () => {
        await api('/config', {
          method: 'POST',
          body: JSON.stringify({
            defaultProvider: defaultProvider || undefined,
            outputDir,
          }),
        })
        await reload()
      }

      return h('div', { className: 'is-config' },
        h('div', { className: 'is-row' },
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '默认线路'),
            h('select', { className: 'is-input', value: defaultProvider, onChange: event => setDefaultProvider(event.target.value) },
              providers.map(item => h('option', { key: item.id, value: item.id }, item.label))),
          ),
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '出图目录（空＝工作区 images/）'),
            h('input', { className: 'is-input', value: outputDir, placeholder: config?.workspace, onChange: event => setOutputDir(event.target.value) }),
          ),
          h('button', {
            className: 'is-btn',
            disabled: picking,
            title: '打开系统的文件夹选择框（选完还要点「保存」）',
            onClick: pickOutputDir,
          }, picking ? '选择中…' : '选择…'),
          h('button', { className: 'is-btn', onClick: saveGlobal }, '保存'),
        ),
        pickNote ? h('div', { className: 'is-hint' }, pickNote) : null,
        providers.map(item => h(ProviderCard, { key: item.id, provider: item, onSaved: reload })),
        h(NewProviderForm, { onSaved: reload }),
        h('div', { className: 'is-note' },
          h('div', null, `${'设置文件：'}${config?.statePath ?? ''}`),
          h('div', null, '换中转站＝改 baseUrl + 换 key；GPT 的按次计费模型名要带 -th；Gemini 需要 Gemini 分组的 key。'),
        ),
      )
    }

    /* ---------------- 主面板：左菜单 + 右图片区 ---------------- */
    const NAV_ITEMS = [
      { id: 'generate', label: '出图' },
      { id: 'history', label: '历史' },
      { id: 'config', label: '线路' },
    ]

    function StudioPage({ panelInfo }) {
      const section = useStoreValue(() => store.section)
      const [config, setConfig] = useState(null)
      const [error, setError] = useState('')

      const reload = useCallback(async () => {
        try {
          const data = await api('/config')
          setConfig(data)
          configStore.value = data
          configStore.notify()
          setError('')
        } catch (problem) {
          setError(String(problem.message ?? problem))
        }
      }, [])

      // 挂载＝进入面板：清掉上一次的临时状态，再把设置读进来。
      useEffect(() => {
        store.open = true
        resetTransient()
        void reload()
        return () => { store.open = false }
      }, [reload])

      // 宿主把面板切走（点「会话」或别的面板）时也当一次「离开」，两边状态都不留。
      useEffect(() => {
        if (!panelInfo?.subscribe) return
        const apply = () => {
          const active = panelInfo.getSnapshot?.()?.activePanelId === PANEL_ID
          if (!active && store.open) {
            store.open = false
            resetTransient()
          } else if (active) {
            store.open = true
          }
        }
        apply()
        const unsubscribe = panelInfo.subscribe(apply)
        return () => { if (typeof unsubscribe === 'function') unsubscribe() }
      }, [panelInfo])

      return h('div', { className: 'is-page-shell' },
        h('div', { className: 'is-page' },
          h('div', { className: 'is-nav' },
            h('div', { className: 'is-nav-menu' }, NAV_ITEMS.map(item => h('button', {
              key: item.id,
              className: section === item.id ? 'is-nav-item is-nav-item-on' : 'is-nav-item',
              onClick: () => setSection(item.id),
            },
              h('span', { className: 'is-nav-icon' }, item.id === 'generate' ? '✎' : item.id === 'history' ? '🗂' : '⚙'),
              item.label,
            ))),
            h('div', { className: 'is-nav-body' },
              error ? h('div', { className: 'is-error' }, error) : null,
              config === null
                ? h('div', { className: 'is-empty' }, '读取设置中…')
                : section === 'generate'
                  ? h(GenerateForm, { config })
                  : section === 'history'
                    ? h(HistoryList, { config })
                    : h('div', { className: 'is-hint' }, '线路配置在右边：改 baseUrl、换 key、挑默认模型，保存后立刻生效（不用重启）。'),
            ),
          ),
          h('div', { className: 'is-main' },
            config === null
              ? h('div', { className: 'is-empty' }, '读取设置中…')
              : section === 'config'
                ? h(ConfigPane, { config, reload })
                : h(ImageStage, { config }),
          ),
        ),
      )
    }

    /* ---------------- 浮层：放大预览 ---------------- */
    // 拖动看图刚结束时，紧随其后的 click 不能再关浮层（松手点常在图外）。
    let panDragged = false
    /** 按住图拖 = 滚 .is-lightbox-stage；只有图比视口大（放大过）才生效。 */
    function startPan(event) {
      if (event.button !== 0) return
      const stage = event.target.closest?.('.is-lightbox-stage')
      if (!stage) return
      if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return
      event.preventDefault()
      const startX = event.clientX
      const startY = event.clientY
      const scrollX = stage.scrollLeft
      const scrollY = stage.scrollTop
      let moved = false
      const onMove = moveEvent => {
        const dx = moveEvent.clientX - startX
        const dy = moveEvent.clientY - startY
        if (!moved && Math.abs(dx) + Math.abs(dy) < 4) return
        if (!moved) {
          moved = true
          stage.dataset.panning = '1'
        }
        stage.scrollLeft = scrollX - dx
        stage.scrollTop = scrollY - dy
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        delete stage.dataset.panning
        if (moved) panDragged = true
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    }
    function LightboxLayer() {
      const value = useSignal(lightbox, () => lightbox.value)
      // 缩放按「原图像素」算百分比，所以得先拿到 naturalWidth/Height。
      const [natural, setNatural] = useState(null)

      // ← → 切同一条记录的其它图，Esc 只关预览（别把主面板上的操作一起带倒）。
      // 用捕获阶段拦下来，别处就收不到这个键了。
      useEffect(() => {
        if (!value) return
        const onKey = event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            closeLightbox()
            return
          }
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.stopPropagation()
          stepLightbox(event.key === 'ArrowLeft' ? -1 : 1)
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [value])

      if (!value) return null
      const path = value.paths[value.index]
      const zoom = value.zoom ?? 'fit'
      // 百分比按原图像素算；natural 还没到手就先按适合窗口画。
      const imgStyle = zoom !== 'fit' && natural
        ? { width: `${Math.round(natural.w * zoom / 100)}px`, maxWidth: 'none', maxHeight: 'none', cursor: 'grab', touchAction: 'none' }
        : null
      return h('div', {
        className: 'is-lightbox',
        onClick: () => {
          if (panDragged) {
            panDragged = false
            return
          }
          closeLightbox()
        },
        title: value.paths.length > 1 ? '← → 换图，点背景关闭；放大后可按住拖动' : '点任意处关闭；放大后可按住拖动',
      },
        h('div', { className: 'is-lightbox-stage' },
          h('img', {
            className: 'is-lightbox-img',
            src: fileUrl(path),
            alt: value.prompt,
            style: imgStyle,
            draggable: false,
            onPointerDown: startPan,
            onLoad: event => setNatural({ w: event.target.naturalWidth, h: event.target.naturalHeight }),
            onClick: event => event.stopPropagation(),
          }),
        ),
        h('div', { className: 'is-lightbox-bar' },
          value.paths.length > 1
            ? h('button', { className: 'is-btn is-lightbox-nav', onClick: event => { event.stopPropagation(); stepLightbox(-1) } }, '‹ 上一张')
            : null,
          h('code', { className: 'is-lightbox-path' }, value.paths.length > 1
            ? `${value.index + 1} / ${value.paths.length} · ${path}`
            : path),
          value.paths.length > 1
            ? h('button', { className: 'is-btn is-lightbox-nav', onClick: event => { event.stopPropagation(); stepLightbox(1) } }, '下一张 ›')
            : null,
          h('select', {
            className: 'is-btn is-lightbox-zoom',
            value: String(zoom),
            title: '缩放比例（100% 是原图像素，放大后可在浮层里滚动看全幅）',
            onClick: event => event.stopPropagation(),
            onChange: event => setLightboxZoom(event.target.value === 'fit' ? 'fit' : Number(event.target.value)),
          },
            ...[25, 50, 100, 150, 200].map(pct => h('option', { value: String(pct) }, `${pct}%`)),
            h('option', { value: 'fit' }, '缩放至适合窗口'),
          ),
          h('button', {
            className: 'is-btn',
            title: '在文件管理器里选中这张图',
            onClick: event => { event.stopPropagation(); revealLightboxFile() },
          }, '打开位置'),
          h('a', {
            className: 'is-btn',
            href: fileUrl(path),
            download: path.split(/[\\/]/).pop(),
            title: '把这张图存到浏览器下载目录',
            onClick: event => event.stopPropagation(),
          }, '下载'),
          h('button', {
            className: 'is-btn is-primary',
            onClick: event => {
              event.stopPropagation()
              openInpaint({ path, originId: value.recordId ?? null, prompt: value.prompt })
              closeLightbox()
            },
          }, '局部修改'),
          h('button', { className: 'is-btn', onClick: event => { event.stopPropagation(); closeLightbox() } }, '关闭'),
        ),
        value.error ? h('div', { className: 'is-lightbox-err' }, value.error) : null,
      )
    }

    /* ---------------- 浮层：局部修改 ---------------- */
    /**
     * 在图上拖出矩形，每块配一句提示词，宿主按块逐次重绘（上一块的结果作为下一块的参考图）。
     * 坐标一律换算成「原图像素」，宿主按原图尺寸造遮罩，避免缩放误差。
     */
    function InpaintEditor({ path, originId, prompt: basePrompt, config, onClose, onDone }) {
      const providers = config?.providers ?? []
      const [provider, setProvider] = useState(config?.defaultProvider || providers[0]?.id || '')
      const current = providers.find(item => item.id === provider) ?? providers[0]
      const [model, setModel] = useState(current?.defaultModel ?? '')
      const [quality, setQuality] = useState('medium')
      const [natural, setNatural] = useState(null)
      const [regions, setRegions] = useState([])
      const [draft, setDraft] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const drag = useRef(null)
      const seq = useRef(0)

      const options = splitModels(current?.defaultModel)
      const modelValue = model || options[0] || ''

      // 换线路时让模型跟着走
      useEffect(() => {
        if (!current) return
        setModel(splitModels(current.defaultModel)[0] ?? '')
      }, [current?.id, current?.defaultModel])

      const point = (event, box) => {
        const scaleX = natural.width / box.width
        const scaleY = natural.height / box.height
        return {
          x: Math.max(0, Math.min(natural.width, Math.round((event.clientX - box.left) * scaleX))),
          y: Math.max(0, Math.min(natural.height, Math.round((event.clientY - box.top) * scaleY))),
        }
      }

      const start = event => {
        if (!natural || busy) return
        const box = event.currentTarget.getBoundingClientRect()
        const at = point(event, box)
        drag.current = { box, from: at }
        setDraft({ x: at.x, y: at.y, w: 0, h: 0 })
        event.currentTarget.setPointerCapture?.(event.pointerId)
      }

      const move = event => {
        if (!drag.current) return
        const at = point(event, drag.current.box)
        const from = drag.current.from
        setDraft({
          x: Math.min(from.x, at.x),
          y: Math.min(from.y, at.y),
          w: Math.abs(at.x - from.x),
          h: Math.abs(at.y - from.y),
        })
      }

      const finish = () => {
        const rect = draft
        drag.current = null
        setDraft(null)
        if (!rect || rect.w < 8 || rect.h < 8) return
        seq.current += 1
        setRegions(list => [...list, { id: `r${seq.current}`, ...rect, prompt: '' }])
      }

      const updateRegion = (id, patch) => setRegions(list => list.map(item => (item.id === id ? { ...item, ...patch } : item)))
      const removeRegion = id => setRegions(list => list.filter(item => item.id !== id))

      const submit = async () => {
        if (busy) return
        const ready = regions.filter(item => String(item.prompt ?? '').trim())
        if (ready.length === 0) {
          setError('每块区域都要写一句提示词（比如「头发改成银灰色短发」）')
          return
        }
        setBusy(true)
        setError('')
        try {
          // 局部修改每块都是一次改图请求，几分钟起步：同样后台跑 + 轮询。
          const started = await api('/inpaint', {
            method: 'POST',
            body: JSON.stringify({
              source: path,
              originId,
              regions: ready.map(item => ({ x: item.x, y: item.y, w: item.w, h: item.h, prompt: item.prompt.trim() })),
              provider: current?.id,
              model: (modelValue || model).trim() || undefined,
              quality,
              async: true,
            }),
          })
          const data = await waitPanelJob(started.id)
          await onDone(`已按 ${ready.length} 块标记修改：${(data.files ?? []).join('  ')}（${data.seconds ?? '?'}s）`)
        } catch (problem) {
          setError(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }

      const toPercent = rect => natural
        ? {
          left: `${(rect.x / natural.width) * 100}%`,
          top: `${(rect.y / natural.height) * 100}%`,
          width: `${(rect.w / natural.width) * 100}%`,
          height: `${(rect.h / natural.height) * 100}%`,
        }
        : {}

      return h('div', { className: 'is-edit', onClick: event => { if (event.target === event.currentTarget) onClose() } },
        h('div', { className: 'is-edit-head' },
          h('strong', null, '局部修改'),
          h('span', { className: 'is-dim' }, path),
          h('button', { className: 'is-btn', onClick: onClose, style: { marginLeft: 'auto' } }, '取消'),
        ),
        h('div', { className: 'is-edit-stage' },
          h('img', {
            className: 'is-edit-img',
            src: fileUrl(path),
            alt: basePrompt,
            draggable: false,
            onLoad: event => setNatural({ width: event.target.naturalWidth, height: event.target.naturalHeight }),
          }),
          h('div', {
            className: 'is-edit-layer',
            onPointerDown: start,
            onPointerMove: move,
            onPointerUp: finish,
            onPointerCancel: finish,
          },
            regions.map((rect, index) => h('div', { key: rect.id, className: 'is-edit-rect', style: toPercent(rect) },
              h('span', null, `区域 ${index + 1}`))),
            draft && draft.w > 0 ? h('div', { className: 'is-edit-rect is-edit-rect-draft', style: toPercent(draft) }) : null,
          ),
        ),
        h('div', { className: 'is-hint' }, natural
          ? `原图 ${natural.width}×${natural.height}：在图上拖出要改的区域，可以拖多块。每块都会单独发一次改图请求（按次计费）。`
          : '图片加载中…'),
        regions.length > 0
          ? h('div', { className: 'is-edit-list' },
            regions.map((rect, index) => h('div', { key: rect.id, className: 'is-edit-row' },
              h('span', { className: 'is-dim' }, `区域 ${index + 1}`),
              h('input', {
                className: 'is-input',
                value: rect.prompt,
                placeholder: '这块改成什么？例如：头发改成银灰色短发',
                onChange: event => updateRegion(rect.id, { prompt: event.target.value }),
              }),
              h('button', { className: 'is-btn', onClick: () => removeRegion(rect.id) }, '删除'),
            )),
          )
          : null,
        h('div', { className: 'is-row is-actions' },
          h('div', { className: 'is-field' },
            h('label', { className: 'is-label' }, '线路'),
            h('select', { className: 'is-input', value: current?.id ?? '', onChange: event => setProvider(event.target.value) },
              providers.map(item => h('option', { key: item.id, value: item.id }, `${item.label}（${item.id}）`))),
          ),
          h('div', { className: 'is-field is-grow' },
            h('label', { className: 'is-label' }, '模型'),
            options.length > 0
              ? h('select', { className: 'is-input', value: modelValue, onChange: event => setModel(event.target.value) },
                (options.includes(modelValue) ? options : [...options, modelValue]).filter(Boolean)
                  .map(name => h('option', { key: name, value: name }, name)))
              : h('input', { className: 'is-input', value: model, placeholder: '例如 gpt-image-2.6-sunburst', onChange: event => setModel(event.target.value) }),
          ),
          h('div', { className: 'is-field is-narrow' },
            h('label', { className: 'is-label' }, '质量'),
            h('select', { className: 'is-input', value: quality, onChange: event => setQuality(event.target.value) },
              ['low', 'medium', 'high'].map(item => h('option', { key: item, value: item }, item))),
          ),
          h('button', {
            className: 'is-btn is-primary',
            disabled: busy || regions.length === 0,
            onClick: submit,
          }, busy ? '局部重绘中…' : `按标记生成（${regions.length} 块）`),
        ),
        error ? h('div', { className: 'is-error' }, error) : null,
      )
    }

    function InpaintLayer() {
      const value = useSignal(inpaint, () => inpaint.value)
      const config = useSignal(configStore, () => configStore.value)
      if (!value) return null
      return h(InpaintEditor, {
        path: value.path,
        originId: value.originId,
        prompt: value.prompt,
        config,
        onClose: closeInpaint,
        onDone: async message => {
          closeInpaint()
          history.toast = message
          history.notify()
          await loadHistory()
          // 结果已经挂回原记录（不新增记录）：把右栏重新指到那条记录，
          // 停在刚出的「局部改」衍生图上，原图旁边那条缩略条立刻带上它。
          const origin = value.originId ? history.items.find(row => row.id === value.originId) : null
          if (origin) {
            const gallery = imagesOf(origin)
            focusHistory(origin, Math.max(0, gallery.length - 1))
          }
        },
      })
    }

    /* ---------------- 侧栏入口的图标 ---------------- */
    /** 按钮、文字、选中态、点击（宿主自己调 selectPanel）都是侧栏的，我们只交一个图标。 */
    function PanelIcon({ size = 18 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 20 20', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('rect', { x: 2.2, y: 3.6, width: 15.6, height: 12.8, rx: 2.6 }),
        h('circle', { cx: 7.2, cy: 8.2, r: 1.5 }),
        h('path', { d: 'M3.4 14.2l4.4-4.2 3.2 2.9 2.6-2.4 3 3.1' }),
      )
    }

    // ctx.layout 是 cordis 的声明式依赖：没在 inject 里列出来，访问 ctx.layout 会直接抛错
    // （宿主对 main 这个 entry 的 inject 求值失败 → 中栏一片空白）。
    let layoutError = null

    return {
      name: 'dsh-image-studio',
      inject: ['slots', 'layout'],
      apply(ctx) {
        // 自检脚本（tools/test-client.mjs）用它把各页面单独渲染一遍，正常运行不读这个字段
        if (typeof window !== 'undefined') {
          window.__dshImageStudio = {
            store, stage, history, lightbox, inpaint, configStore, PANEL_ID,
            setSection, pushSeed, resetTransient, setFocus, stepFocus, pushResult, reuseRecord,
            openLightbox, closeLightbox, stepLightbox, setLightboxZoom, revealLightboxFile, openInpaint, closeInpaint,
            loadHistory, mutateHistory, upscaleHistory, focusHistory, imagesOf,
            StudioPage, ImageStage, GenerateForm, HistoryList, HistoryCard, ConfigPane,
            ProviderCard, NewProviderForm, ModelList, InpaintEditor, LightboxLayer, InpaintLayer, PanelIcon,
            splitModels, bumpSize, highSpec, ratioFromSize, FOUR_PANEL, LAYOUTS,
            // 自检用：main 面板的 inject 求值失败时，这里能看到原因（正常为 null）
            get layoutError() { return layoutError },
          }
        }
        const style = document.createElement('style')
        style.id = CSS_ID
        style.textContent = `
.is-page-shell{height:100%;min-height:0;container-type:inline-size}
.is-page{display:grid;grid-template-columns:minmax(250px,300px) minmax(0,1fr);height:100%;min-height:0;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;overflow:hidden;color:var(--dsw-alias-label-primary)}
html[data-platform='darwin'] .is-page{padding-top:var(--dsh-frame-top-clearance,0px)}
@container (max-width: 760px){.is-page{grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)}}
.is-nav{display:flex;flex-direction:column;min-height:0;min-width:0;border-right:0.5px solid var(--dsw-alias-border-l3);overflow:hidden}
.is-nav-menu{display:flex;flex-direction:column;gap:2px;padding:10px 8px 8px}
.is-nav-item{display:flex;align-items:center;gap:8px;padding:7px 10px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;text-align:left}
.is-nav-item:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.is-nav-item-on{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-weight:600}
.is-nav-icon{display:inline-flex;width:16px;justify-content:center;font-size:13px}
.is-nav-body{display:flex;flex-direction:column;gap:10px;padding:12px;min-height:0;overflow:auto;border-top:0.5px solid var(--dsw-alias-border-l3)}
.is-main{min-width:0;min-height:0;display:flex;overflow:hidden}
.is-form{display:flex;flex-direction:column;gap:10px;min-width:0}
.is-config{flex:1;min-width:0;min-height:0;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:12px}
.is-stage{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.is-stage-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:10px 12px;border-bottom:0.5px solid var(--dsw-alias-border-l3)}
.is-stage-title{font-size:13px;font-weight:600}
.is-stage-spacer{flex:1 1 auto}
.is-stage-body{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;padding:14px;overflow:auto}
.is-stage-img{max-width:100%;max-height:100%;object-fit:contain;border-radius:10px;background:#111;cursor:zoom-in}
.is-stage-strip{display:flex;gap:8px;flex-wrap:wrap;padding:0 12px 10px}
.is-stage-wrap{position:relative;display:inline-block;line-height:0}
.is-stage-tag{position:absolute;left:6px;bottom:6px;padding:1px 6px;border-radius:999px;background:rgba(0,0,0,.62);color:#fff;font-size:10px;line-height:1.6;pointer-events:none}
.is-stage-recent{padding:0 12px 12px;display:flex;flex-direction:column;gap:6px}
.is-stage-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px}
.is-stage-cell{display:flex;flex-direction:column;gap:4px;min-width:0}
.is-stage-thumb{max-height:110px;max-width:100%;border-radius:6px;border:1px solid transparent;cursor:pointer;display:block}
.is-stage-thumb-on{border-color:var(--dsw-alias-label-secondary)}
.is-stage-toast{padding:8px 12px}
.is-hist{display:flex;flex-direction:column;gap:6px;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-2);cursor:pointer;margin-bottom:8px}
.is-hist:hover{border-color:var(--dsw-alias-label-secondary)}
.is-hist-on{border-color:var(--dsw-alias-label-primary)}
.is-hist-top{display:flex;gap:8px;min-width:0}
.is-hist-thumb{width:56px;height:56px;object-fit:cover;border-radius:6px;flex:0 0 auto;background:var(--dsw-alias-bg-layer-1)}
.is-hist-none{display:flex;align-items:center;justify-content:center;font-size:10px;color:var(--dsw-alias-label-secondary)}
.is-hist-text{display:flex;flex-direction:column;gap:3px;min-width:0}
.is-hist-prompt{font-size:12px;line-height:1.4;white-space:pre-wrap;max-height:56px;overflow:hidden;color:var(--dsw-alias-label-primary)}
.is-hist-acts{display:flex;gap:4px;flex-wrap:wrap}
.is-hist-edit{display:flex;flex-direction:column;gap:6px;padding:6px 0 0}
.is-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.is-row{display:flex;gap:10px;align-items:flex-end}
.is-actions{margin-top:4px;align-items:center}
.is-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.is-field.is-grow{flex:1}
.is-field.is-narrow{width:80px;min-width:80px}
.is-input,.is-textarea{background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:7px 9px;color:var(--dsw-alias-label-primary);font-size:13px;font-family:inherit;outline:none;width:100%;box-sizing:border-box}
.is-input:focus,.is-textarea:focus{border-color:var(--dsw-alias-label-secondary)}
.is-textarea{resize:vertical}
.is-short{min-height:44px}
.is-btn{padding:7px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:13px}
.is-btn:disabled{opacity:.55;cursor:default}
.is-primary{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-1);border-color:transparent}
.is-hint{font-size:11px;color:var(--dsw-alias-label-secondary)}
.is-error{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px;word-break:break-all}
.is-btn.is-mini{padding:3px 8px;font-size:11px}
.is-empty{font-size:12px;color:var(--dsw-alias-label-secondary);padding:18px 0}
.is-edit{position:fixed;inset:0;z-index:10001;display:flex;flex-direction:column;gap:10px;padding:16px 18px;background:rgba(0,0,0,.86);color:#fff;overflow:auto}
.is-edit-head{display:flex;align-items:center;gap:10px;font-size:13px}
.is-edit-head .is-dim,.is-edit .is-dim{color:#c9c9c9}
.is-edit .is-hint{color:#c9c9c9}
.is-edit .is-label{color:#c9c9c9}
.is-edit-stage{position:relative;align-self:center;line-height:0;cursor:crosshair;touch-action:none}
.is-edit-img{max-width:94vw;max-height:58vh;border-radius:8px;display:block;user-select:none}
.is-edit-layer{position:absolute;inset:0}
.is-edit-rect{position:absolute;border:2px solid #ffd400;background:rgba(255,212,0,.16);border-radius:3px;pointer-events:none}
.is-edit-rect span{position:absolute;left:0;top:0;font-size:11px;line-height:1.6;padding:0 5px;background:#ffd400;color:#111;border-radius:3px 0 3px 0}
.is-edit-rect-draft{border-style:dashed}
.is-edit-list{display:flex;flex-direction:column;gap:6px;max-height:22vh;overflow:auto;padding-right:4px}
.is-edit-row{display:flex;align-items:center;gap:8px}
.is-edit-row>.is-input{flex:1 1 auto;min-width:0}
.is-edit .is-input,.is-edit .is-select{color:#111}
.is-lightbox{position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;background:rgba(0,0,0,.78);cursor:zoom-out}
.is-lightbox-stage{flex:1 1 auto;min-height:0;display:flex;overflow:auto;width:100%}
.is-lightbox-img{margin:auto;max-width:94vw;max-height:82vh;border-radius:10px;box-shadow:0 12px 48px rgba(0,0,0,.6);object-fit:contain;background:#111;cursor:default}
.is-lightbox-stage[data-panning] .is-lightbox-img{cursor:grabbing!important}
.is-lightbox-bar{display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:10px;max-width:94vw}
.is-lightbox-path{font-size:11px;color:#d0d0d0;word-break:break-all;white-space:normal}
.is-lightbox-bar>.is-btn{cursor:pointer;flex:0 0 auto}
.is-lightbox-bar>a.is-btn{display:inline-flex;align-items:center;text-decoration:none;color:inherit}
.is-lightbox-zoom{background:rgba(255,255,255,.12);color:#fff;border-color:rgba(255,255,255,.26)}
.is-lightbox-zoom option{color:#111;background:#fff}
.is-lightbox-nav{background:rgba(255,255,255,.12);color:#fff;border-color:rgba(255,255,255,.26)}
.is-lightbox-nav:hover{background:rgba(255,255,255,.2)}
.is-lightbox-err{font-size:12px;color:#ffb4b4;max-width:94vw}
.is-provider{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-layer-2)}
.is-provider-head{display:flex;align-items:center;gap:8px;font-size:13px}
.is-dim{color:var(--dsw-alias-label-secondary);font-size:11px}
.is-badge{display:inline-block;margin-right:6px;padding:1px 6px;border-radius:999px;border:1px solid var(--dsw-alias-label-secondary);color:var(--dsw-alias-label-primary);font-size:10px;line-height:1.5}
.is-badge-ghost{border-style:dashed;color:var(--dsw-alias-label-secondary)}
.is-ok{color:#3fb950;font-size:11px}
.is-bad{color:var(--dsw-alias-state-error-primary);font-size:11px}
.is-note{font-size:11px;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:4px;margin-top:4px}
.is-danger{color:var(--dsw-alias-state-error-primary)}
.is-prompt{font-size:12px;line-height:1.5;white-space:pre-wrap;max-height:110px;overflow:auto;margin:4px 0 8px;color:var(--dsw-alias-label-primary)}
.is-models{display:flex;flex-wrap:wrap;gap:6px;max-height:160px;overflow:auto;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1)}
.is-chip{display:flex;align-items:center;gap:5px;font-size:12px;padding:3px 9px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);cursor:pointer;user-select:none}
.is-chip-on{border-color:var(--dsw-alias-label-secondary);color:var(--dsw-alias-label-primary)}
.is-chip input{margin:0;cursor:pointer}
.is-chip-dot{font-size:8px;color:#3fb950;line-height:1}
`
        ctx.effect(() => () => {
          style.remove()
          store.listeners.clear()
          stage.listeners.clear()
          history.listeners.clear()
          lightbox.listeners.clear()
          inpaint.listeners.clear()
        })
        document.head.appendChild(style)

        // 主面板：key 必须跟侧栏入口的 id 一致，宿主拿这个字符串 selectPanel。
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          // 这个 inject 求值一旦抛错，宿主对这个 entry 就什么都渲染不出来（中栏空白），
          // 所以拿不到 layout 服务时降级返回，不往外抛。
          inject: () => {
            try {
              layoutError = null
              return { panelInfo: ctx.layout.panelInfo }
            } catch (error) {
              layoutError = String(error?.message ?? error)
              return { panelInfo: undefined }
            }
          },
        }, StudioPage))

        // 侧栏入口：按钮/文字/选中态/点击都由侧栏负责，这里只交图标。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 40,
          label: () => '生图',
        }, PanelIcon))

        // 浮层只留真正该盖住整个框架的两件东西。
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'image-studio-lightbox',
        }, LightboxLayer))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'image-studio-inpaint',
        }, InpaintLayer))
      },
    }
  },
})
