/**
 * dsh-image-studio 的浏览器面板。
 *
 * 侧栏底部一个「生图」按钮 → 点开整屏浮层：左边写出图参数，右边看结果和历史；
 * 另有一页「线路」可以直接改中转站地址、key、默认模型，改完立刻生效（不用重启）。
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

    /* ---------------- 开关状态（两个槽位共享） ---------------- */
    const store = { open: false, tab: 'generate', seed: null, seedSeq: 0, listeners: new Set() }
    function setOpen(open) {
      store.open = open
      for (const listener of store.listeners) listener()
    }
    function setTab(tab) {
      store.tab = tab
      for (const listener of store.listeners) listener()
    }
    /** 历史页「复用参数 / 拿这张改图」：把参数推回出图页。 */
    function pushSeed(seed) {
      store.seed = seed
      store.seedSeq += 1
      store.tab = 'generate'
      for (const listener of store.listeners) listener()
    }
    function useStoreValue(pick) {
      const [value, setValue] = useState(() => pick())
      useEffect(() => {
        const listener = () => setValue(pick())
        store.listeners.add(listener)
        return () => store.listeners.delete(listener)
      }, [])
      return value
    }

    /**
     * 「默认模型」一栏可能是多个模型（英文逗号 / 中文逗号 / 分号 / 竖线都能分隔），
     * 出图页就用它当候选下拉——只用这条线路挑过的模型，不去读中转站的全量清单。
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
      if (response.status === 404) {
        throw new Error(`接口 ${API}${path} 不存在（404）：插件宿主那半边没加载上来，重启 DeepSeek Harness 再试；还不行就看 %TEMP%\\dsh-image-studio.log`)
      }
      if (!response.ok || data.ok === false) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    const fileUrl = path => `${API}/file?p=${encodeURIComponent(path)}`

    const SIZE_PRESETS = [
      '1024x1024', '1536x1024', '1024x1536', '2048x2048',
      '2048x1152', '1152x2048', '3840x2160', 'auto',
    ]
    const QUALITIES = ['low', 'medium', 'high']
    const RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9']

    /* ---------------- 出图页 ---------------- */
    function GeneratePane({ config, onConfigChange }) {
      const [prompt, setPrompt] = useState('')
      const [provider, setProvider] = useState('')
      const [model, setModel] = useState('')
      const [manualModel, setManualModel] = useState(false)
      const [size, setSize] = useState('1024x1024')
      const [quality, setQuality] = useState('low')
      const [ratio, setRatio] = useState('1:1')
      const [imageSize, setImageSize] = useState('1K')
      const [count, setCount] = useState(1)
      const [refs, setRefs] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [results, setResults] = useState([])

      const providers = config?.providers ?? []
      const current = providers.find(item => item.id === provider) ?? providers[0]
      const isGemini = current?.kind === 'gemini-image'

      // 出图页的模型候选 = 这条线路「默认模型」里勾的那几个，不去读中转站全量清单
      const modelOptions = splitModels(current?.defaultModel)
      const modelValue = model || modelOptions[0] || ''
      const showSelect = !manualModel && modelOptions.length > 0 && (model === '' || modelOptions.includes(model))

      useEffect(() => {
        if (!provider && providers.length > 0) setProvider(config?.defaultProvider || providers[0].id)
      }, [config])

      // 换线路：模型自动跟着这条线路的默认模型走（多个时取第一个）
      useEffect(() => {
        if (!current) return
        const list = splitModels(current.defaultModel)
        setModel(list[0] ?? '')
        setManualModel(list.length === 0)
        if (current.defaultSize) setSize(current.defaultSize)
        if (current.defaultQuality) setQuality(current.defaultQuality)
        if (current.defaultImageSize) setImageSize(current.defaultImageSize)
      }, [current?.id, current?.defaultModel])

      // 历史页点了「复用参数 / 拿这张改图」，参数会推到这里
      const seedSeq = useStoreValue(() => store.seedSeq)
      useEffect(() => {
        const seed = store.seed
        if (!seed) return
        if (typeof seed.prompt === 'string') setPrompt(seed.prompt)
        if (seed.provider) setProvider(seed.provider)
        if (seed.model) {
          const target = providers.find(item => item.id === (seed.provider || current?.id))
          const known = splitModels(target?.defaultModel)
          setModel(seed.model)
          setManualModel(!known.includes(seed.model))
        }
        if (seed.size) setSize(seed.size)
        if (seed.quality) setQuality(seed.quality)
        if (seed.aspectRatio) setRatio(seed.aspectRatio)
        if (seed.imageSize) setImageSize(seed.imageSize)
        if (typeof seed.refs === 'string') setRefs(seed.refs)
      }, [seedSeq])

      const submit = useCallback(async () => {
        if (!prompt.trim() || busy) return
        setBusy(true)
        setError('')
        try {
          const body = { prompt: prompt.trim(), provider: current?.id, model: (model || modelValue).trim() || undefined, n: count }
          if (isGemini) {
            body.aspectRatio = ratio
            body.imageSize = imageSize
          } else {
            body.size = size
            body.quality = quality
          }
          const list = refs.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
          if (list.length > 0) body.referenceImages = list
          const data = await api('/generate', { method: 'POST', body: JSON.stringify(body) })
          setResults(prev => [
            { ...data, prompt: body.prompt, at: new Date().toLocaleTimeString() },
            ...prev,
          ].slice(0, 24))
        } catch (problem) {
          setError(String(problem.message ?? problem))
        } finally {
          setBusy(false)
        }
      }, [prompt, busy, current?.id, model, modelValue, count, isGemini, ratio, imageSize, size, quality, refs])

      return h('div', { className: 'is-pane' },
        h('div', { className: 'is-col' },
          h('label', { className: 'is-label' }, '提示词'),
          h('textarea', {
            className: 'is-textarea',
            rows: 7,
            value: prompt,
            placeholder: '一只戴红围巾的柴犬，扁平插画风，米白背景；改图时写清「什么不变 + 什么要变」',
            onChange: event => setPrompt(event.target.value),
            onKeyDown: event => {
              if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') submit()
            },
          }),
          h('div', { className: 'is-row' },
            h('div', { className: 'is-field' },
              h('label', { className: 'is-label' }, '线路'),
              h('select', {
                className: 'is-input',
                value: current?.id ?? '',
                onChange: event => setProvider(event.target.value),
              }, providers.map(item => h('option', { key: item.id, value: item.id }, `${item.label}（${item.id}）`))),
            ),
            h('div', { className: 'is-field is-grow' },
              h('label', { className: 'is-label' }, '模型（跟线路的默认模型联动）'),
              h('div', { className: 'is-inline' },
                showSelect
                  ? h('select', {
                    className: 'is-input',
                    value: modelValue,
                    onChange: event => setModel(event.target.value),
                  }, modelOptions.map(name => h('option', { key: name, value: name }, name)))
                  : h('input', {
                    className: 'is-input',
                    value: model,
                    placeholder: '例如 gpt-image-2.6-sunburst',
                    onChange: event => setModel(event.target.value),
                  }),
                modelOptions.length > 0
                  ? h('button', {
                    className: 'is-link',
                    title: '下拉里只有线路勾过的模型；想敲别的就切手动',
                    onClick: () => setManualModel(value => !value),
                  }, manualModel ? '用下拉' : '手动输入')
                  : null,
              ),
            ),
          ),
          isGemini
            ? h('div', { className: 'is-row' },
              h('div', { className: 'is-field' },
                h('label', { className: 'is-label' }, '比例'),
                h('select', { className: 'is-input', value: ratio, onChange: event => setRatio(event.target.value) },
                  RATIOS.map(item => h('option', { key: item, value: item }, item))),
              ),
              h('div', { className: 'is-field' },
                h('label', { className: 'is-label' }, '分辨率档'),
                h('select', { className: 'is-input', value: imageSize, onChange: event => setImageSize(event.target.value) },
                  ['1K', '2K', '4K'].map(item => h('option', { key: item, value: item }, item))),
              ),
            )
            : h('div', { className: 'is-row' },
              h('div', { className: 'is-field is-grow' },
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
              h('div', { className: 'is-field' },
                h('label', { className: 'is-label' }, '质量（省钱看这里）'),
                h('select', { className: 'is-input', value: quality, onChange: event => setQuality(event.target.value) },
                  QUALITIES.map(item => h('option', { key: item, value: item }, item))),
              ),
            ),
          h('div', { className: 'is-row' },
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
            h('div', { className: 'is-field is-grow' },
              h('label', { className: 'is-label' }, '参考图（绝对路径，一行一张；填了就改图）'),
              h('textarea', {
                className: 'is-textarea is-short',
                rows: 2,
                value: refs,
                placeholder: 'D:\\pics\\ref.png',
                onChange: event => setRefs(event.target.value),
              }),
            ),
          ),
          h('div', { className: 'is-row is-actions' },
            h('button', {
              className: 'is-btn is-primary',
              disabled: busy || !prompt.trim(),
              onClick: submit,
            }, busy ? '生成中…' : '生成（Ctrl+Enter）'),
            h('span', { className: 'is-hint' }, 'low + 1024² 最便宜；改图会多收输入图的钱'),
          ),
          error ? h('div', { className: 'is-error' }, error) : null,
        ),
        h('div', { className: 'is-col is-results' },
          h('div', { className: 'is-label' }, `结果${results.length ? `（${results.length}）` : ''}`),
          results.length === 0
            ? h('div', { className: 'is-empty' }, '还没有图。左边写完提示词按生成。')
            : results.map((item, index) => h('div', { key: `${item.files?.[0] ?? index}-${index}`, className: 'is-card' },
              h('div', { className: 'is-card-head' },
                h('span', null, `${item.model} · ${item.shape} · ${item.seconds}s`),
                h('span', { className: 'is-dim' }, item.at),
              ),
              h('div', { className: 'is-thumbs' },
                (item.files ?? []).map(file => h('a', {
                  key: file,
                  href: fileUrl(file),
                  target: '_blank',
                  rel: 'noreferrer',
                  title: file,
                }, h('img', { className: 'is-thumb', src: fileUrl(file), alt: item.prompt }))),
              ),
              h('div', { className: 'is-paths' },
                (item.files ?? []).map(file => h('code', { key: file, className: 'is-path' }, file)),
              ),
            )),
        ),
      )
    }

    /* ---------------- 历史页 ---------------- */
    /**
     * 「直出高清」用的参数：提示词/线路/模型照抄历史记录，质量抬到 high，
     * 尺寸不够大就翻一倍（封顶 4096），Gemini 线路换成 4K 档。
     */
    function highSpec(record, providers) {
      const params = record?.params ?? {}
      const provider = (providers ?? []).find(item => item.id === record?.provider)
      const body = {
        prompt: record?.prompt ?? '',
        provider: record?.provider,
        model: record?.model,
        n: 1,
      }
      if (provider?.kind === 'gemini-image') {
        body.aspectRatio = params.aspectRatio ?? provider.defaultRatio ?? '1:1'
        body.imageSize = '4K'
        return body
      }
      body.quality = 'high'
      body.size = bumpSize(params.size ?? provider?.defaultSize ?? '1024x1024')
      return body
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

    function HistoryPane({ onReuse, config }) {
      const [items, setItems] = useState([])
      const [file, setFile] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState('')
      const [editing, setEditing] = useState('')
      const [draft, setDraft] = useState('')
      const [preview, setPreview] = useState(null)
      const [toast, setToast] = useState('')

      const load = useCallback(async () => {
        try {
          const data = await api('/history')
          setItems(data.items ?? [])
          setFile(data.path ?? '')
          setError('')
        } catch (problem) {
          setError(String(problem.message ?? problem))
        }
      }, [])

      useEffect(() => { load() }, [load])

      /** 拿历史记录再画一张高清：质量 high + 尺寸翻倍，成功后刷新列表。 */
      const upscale = async item => {
        if (busy) return
        setBusy(`high:${item.id}`)
        setError('')
        setToast('')
        try {
          const data = await api('/generate', {
            method: 'POST',
            body: JSON.stringify(highSpec(item, config?.providers)),
          })
          setToast(`已出高清图：${(data.files ?? []).join('  ') || '（没有文件路径）'}`)
          await load()
        } catch (problem) {
          setError(String(problem.message ?? problem))
        } finally {
          setBusy('')
        }
      }

      const mutate = async (label, body) => {
        setBusy(label)
        setError('')
        try {
          await api('/history', { method: 'POST', body: JSON.stringify(body) })
          await load()
        } catch (problem) {
          setError(String(problem.message ?? problem))
        } finally {
          setBusy('')
        }
      }

      if (error) {
        return h('div', { className: 'is-pane is-pane-single' },
          h('div', { className: 'is-error' }, error),
          h('button', { className: 'is-btn', onClick: load }, '重试'))
      }

      return h('div', { className: 'is-pane is-pane-single' },
        h('div', { className: 'is-row is-actions' },
          h('span', { className: 'is-dim' }, `共 ${items.length} 条 · ${file}`),
          h('button', { className: 'is-btn', disabled: Boolean(busy) || items.length === 0, onClick: () => mutate('clear', { op: 'clear' }) }, '清空记录'),
          h('button', { className: 'is-btn', onClick: load }, '刷新'),
        ),
        items.length === 0
          ? h('div', { className: 'is-empty' }, '还没有生成记录。去「出图」画一张，回来这里改、复用、删。')
          : items.map(item => h('div', { key: item.id, className: 'is-card' },
            h('div', { className: 'is-card-head' },
              h('span', null, `${item.model ?? '?'} · ${item.shape ?? ''} · ${item.seconds ?? '?'}s · ${item.source === 'panel' ? '面板' : '对话'}`),
              h('span', { className: 'is-dim' }, item.at ? new Date(item.at).toLocaleString() : ''),
            ),
            editing === item.id
              ? h('div', { className: 'is-col' },
                h('textarea', {
                  className: 'is-textarea',
                  rows: 4,
                  value: draft,
                  onChange: event => setDraft(event.target.value),
                }),
                h('div', { className: 'is-row is-actions' },
                  h('button', {
                    className: 'is-btn is-primary',
                    disabled: Boolean(busy),
                    onClick: async () => {
                      await mutate('edit', { op: 'edit', id: item.id, prompt: draft })
                      setEditing('')
                    },
                  }, '保存'),
                  h('button', { className: 'is-btn', onClick: () => setEditing('') }, '取消'),
                ),
              )
              : h('div', { className: 'is-prompt' }, item.prompt || '(空提示词)'),
            h('div', { className: 'is-thumbs' },
              (item.files ?? []).map(path => h('img', {
                key: path,
                className: 'is-thumb is-thumb-click',
                src: fileUrl(path),
                alt: item.prompt,
                title: `${path}\n点一下放大看`,
                onClick: () => setPreview({ src: fileUrl(path), path, prompt: item.prompt ?? '' }),
              }))),
            h('div', { className: 'is-row is-actions' },
              h('button', {
                className: 'is-btn',
                onClick: () => onReuse(item, false),
              }, '复用参数'),
              h('button', {
                className: 'is-btn',
                onClick: () => onReuse(item, true),
              }, '拿这张改图'),
              h('button', {
                className: 'is-btn is-primary',
                disabled: Boolean(busy),
                title: '用同一条提示词再画一张：质量抬到 high，尺寸不够大就翻倍',
                onClick: () => upscale(item),
              }, busy === `high:${item.id}` ? '高清出图中…' : '直出高清（high）'),
              h('button', {
                className: 'is-btn',
                onClick: () => { setEditing(item.id); setDraft(item.prompt ?? '') },
              }, '改提示词'),
              h('button', {
                className: 'is-btn',
                disabled: Boolean(busy),
                onClick: () => mutate('drop', { id: item.id }),
              }, '删记录'),
              h('button', {
                className: 'is-btn',
                disabled: Boolean(busy),
                onClick: () => mutate('purge', { id: item.id, withFile: true }),
              }, '删记录+图'),
            ),
            h('div', { className: 'is-paths' },
              (item.files ?? []).map(path => h('code', { key: path, className: 'is-path' }, path)),
            ),
          )),
        toast ? h('div', { className: 'is-ok' }, toast) : null,
        // 点图放大：再盖一层，点背景或「关闭」都退回去
        preview
          ? h('div', {
            className: 'is-lightbox',
            onClick: () => setPreview(null),
            title: '点任意处关闭',
          },
            h('img', { className: 'is-lightbox-img', src: preview.src, alt: preview.prompt }),
            h('div', { className: 'is-lightbox-bar' },
              h('code', { className: 'is-lightbox-path' }, preview.path),
              h('button', {
                className: 'is-btn',
                onClick: event => { event.stopPropagation(); setPreview(null) },
              }, '关闭'),
            ),
          )
          : null,
      )
    }

    /* ---------------- 线路页 ---------------- */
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
      const [busy, setBusy] = useState(false)
      const [note, setNote] = useState('')
      const [models, setModels] = useState([])
      const [picked, setPicked] = useState([])

      useEffect(() => {
        setBaseUrl(provider.baseUrl ?? '')
        setModel(provider.defaultModel ?? '')
        setKind(provider.kind ?? 'openai-images')
        setApiKey('')
        setModels([])
        setPicked([])
      }, [provider.id, provider.baseUrl, provider.defaultModel, provider.kind])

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
        const body = { provider: provider.id, baseUrl: baseUrl.trim(), defaultModel: model.trim(), kind }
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
              kind,
            }),
          })
          await onSaved()
          setId('')
          setLabel('')
          setBaseUrl('')
          setApiKey('')
          setModel('')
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
      const providers = config?.providers ?? []

      useEffect(() => {
        setDefaultProvider(config?.defaultProvider ?? '')
        setOutputDir(config?.outputDir ?? '')
      }, [config?.defaultProvider, config?.outputDir])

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

      return h('div', { className: 'is-pane is-pane-single' },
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
          h('button', { className: 'is-btn', onClick: saveGlobal }, '保存'),
        ),
        providers.map(item => h(ProviderCard, { key: item.id, provider: item, onSaved: reload })),
        h(NewProviderForm, { onSaved: reload }),
        h('div', { className: 'is-note' },
          h('div', null, `${'设置文件：'}${config?.statePath ?? ''}`),
          h('div', null, '换中转站＝改 baseUrl + 换 key；GPT 的按次计费模型名要带 -th；Gemini 需要 Gemini 分组的 key。'),
        ),
      )
    }

    /* ---------------- 浮层 ---------------- */
    function Panel() {
      const open = useStoreValue(() => store.open)
      const tab = useStoreValue(() => store.tab)
      const [config, setConfig] = useState(null)
      const [error, setError] = useState('')

      const reload = useCallback(async () => {
        try {
          setConfig(await api('/config'))
          setError('')
        } catch (problem) {
          setError(String(problem.message ?? problem))
        }
      }, [])

      useEffect(() => {
        if (open) reload()
      }, [open, reload])

      useEffect(() => {
        if (!open) return
        const onKey = event => { if (event.key === 'Escape') setOpen(false) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [open])

      const onReuse = useCallback((item, asReference) => {
        const params = item.params ?? {}
        pushSeed({
          prompt: item.prompt ?? '',
          provider: item.provider,
          model: item.model,
          size: params.size,
          quality: params.quality,
          aspectRatio: params.aspectRatio,
          imageSize: params.imageSize,
          refs: asReference ? (item.files ?? []).join('\n') : '',
        })
      }, [])

      if (!open) return null

      return h('div', { className: 'is-overlay', onClick: event => { if (event.target === event.currentTarget) setOpen(false) } },
        h('div', { className: 'is-modal' },
          h('div', { className: 'is-modal-head' },
            h('strong', null, '生图工作室'),
            h('div', { className: 'is-tabs' },
              h('button', {
                className: tab === 'generate' ? 'is-tab is-tab-on' : 'is-tab',
                onClick: () => setTab('generate'),
              }, '出图'),
              h('button', {
                className: tab === 'history' ? 'is-tab is-tab-on' : 'is-tab',
                onClick: () => setTab('history'),
              }, '历史'),
              h('button', {
                className: tab === 'config' ? 'is-tab is-tab-on' : 'is-tab',
                onClick: () => setTab('config'),
              }, '线路'),
            ),
            h('button', { className: 'is-close', onClick: () => setOpen(false) }, '×'),
          ),
          error ? h('div', { className: 'is-error' }, error) : null,
          config === null
            ? h('div', { className: 'is-empty' }, '读取设置中…')
            : tab === 'generate'
              ? h(GeneratePane, { config, onConfigChange: reload })
              : tab === 'history'
                ? h(HistoryPane, { onReuse, config })
                : h(ConfigPane, { config, reload }),
        ),
      )
    }

    /* ---------------- 侧栏按钮 ---------------- */
    function SidebarButton(props) {
      const wide = props?.wide !== false
      const open = useStoreValue(() => store.open)
      return h('button', {
        className: open ? 'is-side is-side-on' : 'is-side',
        title: '生图工作室（Ctrl+Alt+G 不用，点这里就行）',
        onClick: () => setOpen(!store.open),
      },
        h('span', { className: 'is-side-icon' }, '🎨'),
        wide ? h('span', { className: 'is-side-text' }, '生图') : null,
      )
    }

    return {
      name: 'dsh-image-studio',
      inject: ['slots'],
      apply(ctx) {
        // 自检脚本（tools/test-client.mjs）用它把各页面单独渲染一遍，正常运行不读这个字段
        if (typeof window !== 'undefined') {
          window.__dshImageStudio = { store, setOpen, setTab, pushSeed, Panel, GeneratePane, HistoryPane, ConfigPane, ProviderCard, NewProviderForm, splitModels, bumpSize, highSpec }
        }
        const style = document.createElement('style')
        style.id = CSS_ID
        style.textContent = `
.is-side{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:13px;text-align:left}
.is-side:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.is-side-on{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.is-side-icon{font-size:15px;line-height:1}
.is-overlay{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5);padding:24px}
.is-modal{width:min(1120px,96vw);height:min(760px,92vh);display:flex;flex-direction:column;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:14px;overflow:hidden;color:var(--dsw-alias-label-primary)}
.is-modal-head{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.is-tabs{display:flex;gap:4px;margin-left:8px}
.is-tab{padding:4px 10px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:12px}
.is-tab-on{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.is-close{margin-left:auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:20px;cursor:pointer;line-height:1}
.is-pane{flex:1;display:flex;gap:16px;padding:16px;min-height:0;overflow:hidden}
.is-pane-single{flex-direction:column;overflow:auto}
.is-col{display:flex;flex-direction:column;gap:10px;min-width:0}
.is-pane>.is-col:first-child{flex:1 1 46%}
.is-results{flex:1 1 54%;overflow:auto;padding-right:4px}
.is-label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.is-label-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.is-inline{display:flex;align-items:center;gap:8px}
.is-inline>.is-input{flex:1 1 auto;min-width:0}
.is-inline>.is-link{flex:0 0 auto;white-space:nowrap}
.is-link{background:none;border:none;padding:0;font-size:11px;color:var(--dsw-alias-label-secondary);cursor:pointer;text-decoration:underline;text-underline-offset:2px}
.is-link:hover{color:var(--dsw-alias-label-primary)}
.is-row{display:flex;gap:10px;align-items:flex-end}
.is-actions{margin-top:4px;align-items:center}
.is-field{display:flex;flex-direction:column;gap:4px;min-width:120px}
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
.is-error{margin:10px 16px 0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 14%,transparent);color:var(--dsw-alias-state-error-primary);font-size:12px;word-break:break-all}
.is-empty{font-size:12px;color:var(--dsw-alias-label-secondary);padding:18px 0}
.is-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px;margin-bottom:10px;background:var(--dsw-alias-bg-layer-2)}
.is-card-head{display:flex;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-secondary);margin-bottom:8px}
.is-thumbs{display:flex;gap:8px;flex-wrap:wrap}
.is-thumb{max-width:100%;max-height:320px;border-radius:8px;display:block}
.is-thumb-click{cursor:zoom-in}
.is-lightbox{position:fixed;inset:0;z-index:10000;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;background:rgba(0,0,0,.78);cursor:zoom-out}
.is-lightbox-img{max-width:94vw;max-height:82vh;border-radius:10px;box-shadow:0 12px 48px rgba(0,0,0,.6);object-fit:contain;background:#111}
.is-lightbox-bar{display:flex;align-items:center;gap:10px;max-width:94vw}
.is-lightbox-path{font-size:11px;color:#d0d0d0;word-break:break-all;white-space:normal}
.is-lightbox-bar>.is-btn{cursor:pointer;flex:0 0 auto}
.is-paths{display:flex;flex-direction:column;gap:2px;margin-top:8px}
.is-path{font-size:10px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.is-provider{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:10px;background:var(--dsw-alias-bg-layer-2)}
.is-provider-head{display:flex;align-items:center;gap:8px;font-size:13px}
.is-dim{color:var(--dsw-alias-label-secondary);font-size:11px}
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
        })
        document.head.appendChild(style)

        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'image-studio-entry',
          order: 30,
          label: () => '生图',
        }, SidebarButton))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'image-studio-panel',
        }, Panel))
      },
    }
  },
})
