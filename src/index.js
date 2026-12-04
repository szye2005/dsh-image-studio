/**
 * dsh-image-studio —— 在 DSH 里画图。
 *
 * 两个工具：
 *   image_generate  文生图 / 带参考图改图，图片落地，返回绝对路径
 *   image_config    看线路、换中转站和 key、换默认模型、自检连通性
 *
 * 线路（provider）都是普通对象：kind 决定用哪个协议，baseUrl 决定打到哪个中转站，
 * 所以「换中转站」= 改 baseUrl + 换 key，不用改代码。
 */
import { appendFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, resolve, sep as SEP } from 'node:path'
import { defineTool } from './runtime.js'
import { generateGemini, generateOpenAI, listModels, ProviderError } from './providers.js'
import { appendHistory, clearHistory, historyPath, loadHistory, removeHistory, updateHistory } from './history.js'
import { loadState, mergeProviders, saveState, statePath } from './settings.js'
import { requestBuffer } from './transport.js'

export const name = 'dsh-image-studio'

/** 工具是硬依赖（cordis 只认数组或 name→config 映射，别写 required/optional 对象）。 */
export const inject = ['tools']

/** 启动轨迹：面板挂不上时靠这个文件看原因（%TEMP%\dsh-image-studio.log）。 */
function trace(line) {
  try {
    appendFileSync(join(tmpdir(), 'dsh-image-studio.log'), `${new Date().toISOString()} ${line}\n`)
  } catch { /* 没权限就算了 */ }
}

const DEFAULT_OUTPUT_DIR = 'images'
const MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }
/** 尺寸随便填，但得是 WxH 或 auto —— 中转站认的格式只有这个。 */
const SIZE_RE = /^(auto|\d{2,5}[x×]\d{2,5})$/i

/** 线路的默认模型可以是多选拼起来的串（面板里勾了多个），按中英文逗号/分号/竖线切开。 */
function splitModels(text) {
  return Array.from(new Set(
    String(text ?? '')
      .split(/[,，;；|]+/)
      .map(item => item.trim())
      .filter(Boolean),
  ))
}
/** 一眼像是生图模型的模型名（面板据此把可画图的排前面）。 */
const IMAGE_MODEL_RE = /image|banana|dall|gpt-image|flux|seedream|qwen-image|sora|imagen/i

function stamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function randomTag() {
  return Math.random().toString(36).slice(2, 6)
}

function workspaceDir() {
  return process.env.DSH_WORKSPACE || process.env.DSH_SESSION_CWD || process.cwd()
}

function absolutePath(input) {
  const raw = String(input)
  return isAbsolute(raw) ? raw : resolve(workspaceDir(), raw)
}

function resolveKey(provider) {
  const explicit = typeof provider?.apiKey === 'string' ? provider.apiKey.trim() : ''
  if (explicit) return explicit
  const fromEnv = provider?.apiKeyEnv ? String(process.env[provider.apiKeyEnv] ?? '').trim() : ''
  if (fromEnv) return fromEnv
  const fallback = String(process.env.QUEQIAO_KEY ?? process.env.IMAGE_STUDIO_KEY ?? '').trim()
  return fallback
}

function maskKey(key) {
  if (!key) return '(未配置)'
  if (key.length <= 12) return key.slice(0, 3) + '***'
  return key.slice(0, 6) + '***' + key.slice(-4)
}

function describeProvider(provider) {
  const key = resolveKey(provider)
  const models = Array.isArray(provider.models) && provider.models.length > 0 ? provider.models.join(', ') : (provider.defaultModel ?? '(未指定)')
  return {
    id: String(provider.id ?? ''),
    label: String(provider.label ?? provider.id ?? ''),
    kind: String(provider.kind ?? 'openai-images'),
    baseUrl: String(provider.baseUrl ?? ''),
    key: maskKey(key),
    keySource: provider.apiKey ? 'config.apiKey' : key ? (provider.apiKeyEnv ? `env:${provider.apiKeyEnv}` : 'env:QUEQIAO_KEY') : 'none',
    defaultModel: String(provider.defaultModel ?? ''),
    models,
    mode: String(provider.mode ?? 'native'),
  }
}

function renderProviderTable(providers, activeId) {
  const lines = ['| 线路 id | 名称 | 协议 | baseUrl | 默认模型 | key |', '|---|---|---|---|---|---|']
  for (const row of providers) {
    const mark = row.id === activeId ? ' ← 当前默认' : ''
    lines.push(`| ${row.id}${mark} | ${row.label} | ${row.kind}/${row.mode} | ${row.baseUrl} | ${row.defaultModel || '—'} | ${row.key}（${row.keySource}） |`)
  }
  return lines.join('\n')
}

function buildProviders(config, state) {
  const merged = mergeProviders(config?.providers, state?.providers, state?.removedProviders)
  return merged.filter(provider => provider && provider.id)
}

function pickProvider(providers, requestedId, defaultId) {
  const wanted = String(requestedId ?? defaultId ?? '').trim()
  if (wanted) {
    const hit = providers.find(provider => provider.id === wanted)
    if (hit) return hit
    throw new Error(`没有这条线路：${wanted}。可用：${providers.map(provider => provider.id).join(', ')}`)
  }
  if (providers.length === 0) throw new Error('没有任何生图线路，先跑 image_config（action: set）配一条。')
  return providers[0]
}

async function writeItem(item, target) {
  let bytes
  if (item.base64) bytes = Buffer.from(item.base64, 'base64')
  else if (item.url) {
    const response = await requestBuffer(item.url, { timeoutMs: 300000 })
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderError(`图片 URL 下载失败 HTTP ${response.status}`, { url: item.url })
    }
    bytes = response.buffer
  } else {
    throw new ProviderError('返回里既没有 b64_json 也没有 url')
  }
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, bytes)
  return bytes.length
}

export function apply(ctx, config) {
  const disposers = []

  /** 每次调用都重新读一遍设置文件：改完立刻生效，不必重启插件。 */
  async function currentSettings() {
    const state = await loadState().catch(() => ({}))
    const providers = buildProviders(config, state)
    const defaultProvider = String(state?.defaultProvider ?? config?.defaultProvider ?? providers[0]?.id ?? '')
    const outputDir = String(state?.outputDir ?? config?.outputDir ?? '')
    return { state, providers, defaultProvider, outputDir }
  }

  /** 出图主流程：工具和面板走同一条路，保证两边行为一致。 */
  async function performGeneration(settings, params, signal) {
    const provider = pickProvider(settings.providers, params.provider, settings.defaultProvider)
    const apiKey = resolveKey(provider)
    if (!apiKey) {
      throw new Error(
        `线路 ${provider.id} 没有 key。到面板的「线路」页填一个，`
        + `或者设环境变量 ${provider.apiKeyEnv || 'QUEQIAO_KEY'} 后重启 DSH。`,
      )
    }

    // 线路的默认模型可能是多选拼起来的逗号串，取第一个当默认
    const model = splitModels(params.model || provider.defaultModel)[0] ?? ''
    if (!model) throw new Error(`线路 ${provider.id} 没有默认模型，调用时传 model。`)

    const references = (params.referenceImages ?? []).map(absolutePath)
    const quality = params.quality ?? provider.defaultQuality
    const size = params.size ?? provider.defaultSize
    if (size && provider.kind !== 'gemini-image' && !SIZE_RE.test(String(size))) {
      throw new Error(`尺寸格式不对：${size}。写 1024x1024 这样（宽x高），或者 auto 让服务端自己定。`)
    }
    // 面板里可能敲成 1024×1536（中文全角乘号），发出去前统一成 x
    const outSize = size ? String(size).trim().replace(/×/g, 'x').replace(/\s+/g, '') : size
    const n = Math.min(Math.max(Number(params.n ?? 1) || 1, 1), 4)
    const outputFormat = params.outputFormat ?? 'png'
    const startedAt = Date.now()

    const runner = provider.kind === 'gemini-image' ? generateGemini : generateOpenAI
    const result = await runner(provider, {
      apiKey,
      prompt: params.prompt,
      model,
      size: outSize,
      quality,
      n,
      outputFormat,
      aspectRatio: params.aspectRatio,
      imageSize: params.imageSize ?? (provider.kind === 'gemini-image' ? provider.defaultImageSize : undefined),
      references,
    }, signal)

    const baseDir = params.outPath
      ? absolutePath(params.outPath)
      : join(settings.outputDir ? absolutePath(settings.outputDir) : join(workspaceDir(), DEFAULT_OUTPUT_DIR),
        `img-${stamp()}-${randomTag()}.${outputFormat}`)

    const files = []
    for (let index = 0; index < result.items.length; index += 1) {
      const item = result.items[index]
      const target = result.items.length === 1
        ? baseDir
        : baseDir.replace(/(\.[a-z0-9]+)$/i, `-${index + 1}$1`)
      await writeItem(item, target)
      files.push(target)
      generated.add(target)
    }

    const seconds = Math.round((Date.now() - startedAt) / 100) / 10
    const shape = provider.kind === 'gemini-image'
      ? `${params.aspectRatio ?? '默认比例'} / ${params.imageSize ?? provider.defaultImageSize ?? '默认档'}`
      : `${outSize ?? '默认尺寸'} / quality=${quality ?? '默认'}`

    // 历史记录只是记录：写不进去也不能让这次出图算失败
    let record
    try {
      record = await appendHistory({
        at: new Date().toISOString(),
        prompt: String(params.prompt ?? ''),
        provider: provider.id,
        model,
        shape,
        seconds,
        files,
        params: {
          size: outSize ?? '',
          quality: quality ?? '',
          aspectRatio: params.aspectRatio ?? '',
          imageSize: params.imageSize ?? '',
          n,
          outputFormat,
          referenceImages: references,
        },
        source: params.source ?? 'tool',
      })
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-image-studio] 历史没写上：${error?.message ?? error}`)
    }

    return { provider, model, files, seconds, texts: result.texts, shape, record }
  }

  /** 面板和工具共用的「改设置」：返回写盘路径与新线路表。 */
  async function patchSettings(patch) {
    const settings = await currentSettings()
    const providerId = String(patch.provider ?? '').trim()
    const op = String(patch.op ?? '').trim()
    const next = { ...settings.state }
    const touched = []

    if (patch.defaultProvider) { next.defaultProvider = String(patch.defaultProvider); touched.push('默认线路') }
    if (patch.outputDir !== undefined) { next.outputDir = String(patch.outputDir); touched.push('出图目录') }

    // 删线路：出厂线路只能记进 removedProviders，自定义线路直接从 state 里抹掉
    if (op === 'delete-provider') {
      if (!providerId) throw new Error('删线路要给 provider（线路 id）。')
      const exists = settings.providers.some(provider => provider.id === providerId)
      if (!exists) throw new Error(`没有这条线路：${providerId}`)
      next.providers = (Array.isArray(next.providers) ? next.providers : []).filter(item => item?.id !== providerId)
      const removed = new Set((Array.isArray(next.removedProviders) ? next.removedProviders : []).map(String))
      removed.add(providerId)
      next.removedProviders = [...removed]
      if (String(next.defaultProvider ?? '') === providerId) delete next.defaultProvider
      touched.push(`删除线路 ${providerId}`)
    } else if (providerId) {
      const existing = settings.providers.find(provider => provider.id === providerId)
      const entry = { id: providerId }
      for (const field of ['label', 'kind', 'mode', 'baseUrl', 'apiKey', 'apiKeyEnv', 'defaultModel', 'defaultSize', 'defaultQuality', 'defaultImageSize']) {
        if (patch[field] !== undefined && patch[field] !== '') entry[field] = patch[field]
      }
      if (!existing && !entry.baseUrl) throw new Error('新建线路至少要给 baseUrl。')
      if (!existing && !entry.kind) entry.kind = 'openai-images'
      const list = (Array.isArray(next.providers) ? next.providers : []).filter(item => item?.id !== providerId)
      list.push({ ...(existing ?? {}), ...entry })
      next.providers = list
      // 手动加回一条被删掉的出厂线路：撤销那条墓碑
      if (Array.isArray(next.removedProviders) && next.removedProviders.includes(providerId)) {
        next.removedProviders = next.removedProviders.filter(item => item !== providerId)
      }
      touched.push(`线路 ${providerId}`)
    }

    if (touched.length === 0) throw new Error('没给要改的字段（baseUrl / apiKey / defaultModel / defaultProvider / outputDir …）。')

    const file = await saveState(next)
    const after = await currentSettings()
    return { file, settings: after, text: `已更新：${touched.join('、')} → ${file}` }
  }

  const generateTool = defineTool({
    name: 'image_generate',
    description:
      '用已配置的中转站生成图片，支持文生图和「带参考图改图」两种：给 referenceImages 就走改图接口（保脸、保构图、换衣服背景都靠它）。'
      + '图片落盘后返回绝对路径；要让用户看到，接着用 read_image 打开那张图，并在回复里用 markdown 图片引用它。'
      + '省钱：草稿用 quality=low + 1024x1024（或选带 -th 的按次计费线路，1K 约 ¥0.08/张），满意了再上 2K/4K 定稿。',
    parameters: {
      prompt: { type: 'string', required: true, description: '画面描述。改图时写成「保留什么 + 改什么」，并把五官/发型/构图逐条列进「保留」，否则模型会顺手把脸改漂亮。' },
      provider: { type: 'string', description: '线路 id（image_config 里那条线的 id）。省略用当前默认线路。' },
      model: { type: 'string', description: '模型名，覆盖线路默认值。例：gpt-image-2.6-flare（快）、gpt-image-2.6-sunburst（改图一致性最好）、gpt-image-2.6-flare-th（按次计费）、gemini-3-pro-image。' },
      size: { type: 'string', description: 'OpenAI 线路尺寸，可自由填 宽x高（如 1280x720 / 1536x1024 / 2048x2048），也接受 auto。省略用线路默认。' },
      quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'], description: 'OpenAI 线路画质。low 最省（约 ¥0.05/张），medium 约 ¥0.39，high 更贵；定稿才用 high。' },
      n: { type: 'integer', description: '张数 1-4，逐张计费。默认 1。' },
      aspectRatio: { type: 'string', description: 'Gemini 线路比例：1:1 / 16:9 / 9:16 / 4:3 / 3:4 / 21:9。' },
      imageSize: { type: 'string', enum: ['1K', '2K', '4K'], description: 'Gemini 线路分辨率档位。同价，直接给 2K 通常最划算。' },
      referenceImages: { type: 'array', items: { type: 'string' }, description: '参考图绝对路径（1-16 张）。非空即走改图；改人脸时建议只放 1 张正脸原图。' },
      outPath: { type: 'string', description: '指定输出文件路径（可相对工作区）。省略则由 outputDir 自动命名。' },
      outputFormat: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: '输出格式，默认 png。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string' },
          model: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          seconds: { type: 'number' },
          report: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(args, exec) {
      const settings = await currentSettings()
      const outcome = await performGeneration(settings, args, exec.signal)
      const report = [
        `已出图 ${outcome.files.length} 张 —— 线路 ${outcome.provider.id}（${outcome.provider.label}），模型 ${outcome.model}，${outcome.shape}，耗时 ${outcome.seconds}s`,
        ...outcome.files.map(file => '- ' + file),
        '',
        '接下去：',
        '1. 用 read_image 打开每一张确认画面（也顺便让用户看到）。',
        '2. 回复用户时用 markdown 图片引用绝对路径，例如 ![描述](绝对路径)。',
        outcome.texts.length > 0 ? `3. 线路附带的文字：${outcome.texts.join(' / ').slice(0, 500)}` : '',
      ].filter(Boolean).join('\n')
      return {
        provider: outcome.provider.id,
        model: outcome.model,
        files: outcome.files,
        seconds: outcome.seconds,
        report,
      }
    },
  })

  const configTool = defineTool({
    name: 'image_config',
    description:
      '查看、切换、自检生图线路。action=show 看当前线路和 key 来源；'
      + 'action=set 换中转站（baseUrl）、换 key（apiKey）或改默认模型/默认线路/出图目录，写入 $DSH_HOME/image-studio/settings.json，立刻生效且跨重启保留；'
      + 'action=delete 删掉一条线路（出厂线路会记进 removedProviders，重启不会复活）；'
      + 'action=test 用当前 key 请求 /models，确认这个分组到底能不能画图。',
    parameters: {
      action: { type: 'string', required: true, enum: ['show', 'set', 'delete', 'test'], description: 'show 查看 / set 修改 / delete 删线路 / test 连通性自检。' },
      provider: { type: 'string', description: '要改或要测的线路 id。set 时如果这个 id 不存在就新建一条。' },
      baseUrl: { type: 'string', description: '中转站地址，OpenAI 兼容一般是 https://host/v1。' },
      apiKey: { type: 'string', description: '该线路的 key。留空则继续用环境变量。' },
      apiKeyEnv: { type: 'string', description: '从哪个环境变量读 key，默认 QUEQIAO_KEY。' },
      kind: { type: 'string', enum: ['openai-images', 'gemini-image'], description: '协议：openai-images 走 /images/generations 与 /images/edits；gemini-image 走 generateContent 或 chat/completions。' },
      mode: { type: 'string', enum: ['native', 'chat'], description: '仅 gemini-image：native 用 /v1beta generateContent（推荐），chat 用 /chat/completions。' },
      defaultModel: { type: 'string', description: '这条线路的默认模型名。' },
      defaultSize: { type: 'string', description: '这条线路的默认尺寸（OpenAI 线路）。' },
      defaultQuality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'], description: '这条线路的默认画质。' },
      defaultImageSize: { type: 'string', enum: ['1K', '2K', '4K'], description: '这条线路的默认分辨率档（Gemini 线路）。' },
      label: { type: 'string', description: '给人看的线路名。' },
      defaultProvider: { type: 'string', description: '把哪条线路设为默认（image_generate 不传 provider 时用它）。' },
      outputDir: { type: 'string', description: '出图目录；相对路径按工作区算。空字符串=回落到默认 images 目录。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const settings = await currentSettings()

      if (args.action === 'show') {
        const rows = settings.providers.map(describeProvider)
        const keyPresent = settings.providers.some(provider => Boolean(provider.apiKey) || Boolean(resolveKey(provider)))
        const text = [
          `默认线路：${settings.defaultProvider || '(未设)'}`,
          `出图目录：${settings.outputDir ? absolutePath(settings.outputDir) : join(workspaceDir(), DEFAULT_OUTPUT_DIR)}`,
          `设置文件：${statePath()}`,
          `环境变量 key：${keyPresent ? '有' : '没有（要么 set apiKey，要么设 QUEQIAO_KEY 后重启）'}`,
          '',
          renderProviderTable(rows, settings.defaultProvider),
        ].join('\n')
        return { action: 'show', text }
      }

      if (args.action === 'delete') {
        const written = await patchSettings({ ...args, op: 'delete-provider' })
        return { action: 'delete', text: written.text }
      }

      if (args.action === 'set') {
        const written = await patchSettings(args)
        return { action: 'set', text: written.text }
      }

      // action === 'test'
      const targets = args.provider
        ? [pickProvider(settings.providers, args.provider, settings.defaultProvider)]
        : settings.providers
      const lines = []
      for (const provider of targets) {
        const key = resolveKey(provider)
        if (!key) { lines.push(`- ${provider.id}：没有 key，跳过`); continue }
        try {
          const models = await listModels({ ...provider, apiKey: key }, { signal: exec.signal })
          const imageLike = models.filter(item => /image|banana|dall|gpt-image|flux|seedream|qwen-image/i.test(item))
          lines.push(`- ${provider.id} OK：${models.length} 个模型${imageLike.length ? '，其中生图相关：' + imageLike.slice(0, 12).join(', ') : '（没看到生图模型，多半是分组不对）'}`)
        } catch (error) {
          lines.push(`- ${provider.id} 失败：${error?.message ?? error}`)
        }
      }
      return { action: 'test', text: ['连通性自检：', ...lines].join('\n') }
    },
  })

  for (const tool of [generateTool, configTool]) {
    try {
      const dispose = ctx.tools.register(tool)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-image-studio] 注册 ${tool.name} 失败：${error?.message ?? error}`)
    }
  }

  /* ---------------- 面板用的 HTTP 接口（浏览器里那一套 UI 走这里） ---------------- */
  const ROUTE = '/_dsh-image-studio'
  const generated = new Set()


  function isLocalRequest(req) {
    const address = req.socket?.remoteAddress ?? ''
    return address === '127.0.0.1' || address === '::1' || address.endsWith('::ffff:127.0.0.1')
  }

  function sendJson(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  async function readBody(req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (chunks.length === 0) return {}
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }

  function within(target, root) {
    if (!root) return false
    const left = resolve(root).toLowerCase()
    const right = resolve(target).toLowerCase()
    return right === left || right.startsWith(left.endsWith(SEP) ? left : `${left}${SEP}`)
  }

  function publicState(settings) {
    return {
      defaultProvider: settings.defaultProvider,
      outputDir: settings.outputDir ?? '',
      statePath: statePath(),
      workspace: workspaceDir(),
      providers: settings.providers.map(provider => {
        const key = resolveKey(provider)
        return {
          id: provider.id,
          label: provider.label,
          kind: provider.kind,
          mode: provider.mode,
          baseUrl: provider.baseUrl,
          apiKeyEnv: provider.apiKeyEnv ?? '',
          defaultModel: provider.defaultModel ?? '',
          defaultSize: provider.defaultSize ?? '',
          defaultQuality: provider.defaultQuality ?? '',
          defaultImageSize: provider.defaultImageSize ?? '',
          hasKey: Boolean(key),
          keyHint: maskKey(key),
        }
      }),
    }
  }

  async function serveFile(res, target) {
    const settings = await currentSettings()
    const allowed = generated.has(target)
      || within(target, settings.outputDir ? absolutePath(settings.outputDir) : '')
      || within(target, workspaceDir())
    if (!allowed) return sendJson(res, 403, { error: '不在允许的目录里' })
    const data = await readFile(target)
    const ext = extname(target).toLowerCase()
    const type = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif'
          : 'image/png'
    res.writeHead(200, { 'content-type': type, 'content-length': data.length, 'cache-control': 'no-store' })
    res.end(data)
  }

  async function handlePanel(req, res, url) {
    const action = url.pathname.slice(ROUTE.length).replace(/^\//, '') || 'config'

    if (action === 'file' && req.method === 'GET') {
      const target = String(url.searchParams.get('p') ?? '')
      if (!target) return sendJson(res, 400, { error: '缺 p 参数' })
      return serveFile(res, resolve(target))
    }

    // 面板能改 key、能花 token，只对本机开放
    if (!isLocalRequest(req)) return sendJson(res, 403, { error: '只接受本机请求' })

    if (action === 'config' && req.method === 'GET') {
      return sendJson(res, 200, publicState(await currentSettings()))
    }

    if (action === 'config' && req.method === 'POST') {
      const patch = await readBody(req)
      const written = await patchSettings(patch ?? {})
      return sendJson(res, 200, { ok: true, text: written.text, ...publicState(written.settings) })
    }

    if (action === 'models' && req.method === 'POST') {
      // 面板「新增线路 / 线路卡片」里填完 baseUrl + key，先探一下这个中转站到底有哪些模型
      const body = (await readBody(req)) ?? {}
      const settings = await currentSettings()
      const saved = body.provider
        ? pickProvider(settings.providers, String(body.provider), settings.defaultProvider)
        : undefined
      const baseUrl = String(body.baseUrl ?? saved?.baseUrl ?? '').trim()
      const kind = (body.kind ?? saved?.kind) === 'gemini-image' ? 'gemini-image' : 'openai-images'
      const apiKey = String(body.apiKey ?? '').trim()
        || (saved ? resolveKey(saved) : '')
        || resolveKey({ apiKeyEnv: String(body.apiKeyEnv ?? 'QUEQIAO_KEY') })
      if (!baseUrl) return sendJson(res, 400, { error: '先填接口地址 baseUrl' })
      if (!apiKey) return sendJson(res, 400, { error: '先填 key' })
      try {
        const models = await listModels({ baseUrl, kind, mode: body.mode ?? saved?.mode }, { apiKey })
        const scored = models.map(name => ({ name, imageish: IMAGE_MODEL_RE.test(name) }))
          .sort((a, b) => Number(b.imageish) - Number(a.imageish) || a.name.localeCompare(b.name))
        return sendJson(res, 200, { ok: true, count: models.length, models: scored })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    }

    if (action === 'history' && req.method === 'GET') {
      const items = await loadHistory()
      return sendJson(res, 200, { ok: true, items, path: historyPath() })
    }

    if (action === 'history' && req.method === 'POST') {
      const body = await readBody(req)
      // 老客户端 / 手写请求可能只给 {id, prompt} 而忘了 op：带 prompt 就当改提示词，
      // 别再当删记录处理（早期版本就是这么把记录删掉的）。
      const op = String(body?.op ?? (typeof body?.prompt === 'string' ? 'edit' : 'delete'))
      if (op === 'clear') {
        const count = await clearHistory()
        return sendJson(res, 200, { ok: true, cleared: count, items: [] })
      }
      const id = String(body?.id ?? '').trim()
      if (!id) return sendJson(res, 400, { error: '要对哪条记录动手？给 id' })
      if (op === 'edit') {
        const record = await updateHistory(id, { prompt: String(body?.prompt ?? '') })
        if (!record) return sendJson(res, 404, { error: `没有这条记录：${id}` })
        return sendJson(res, 200, { ok: true, record, items: await loadHistory() })
      }
      const record = await removeHistory(id)
      if (!record) return sendJson(res, 404, { error: `没有这条记录：${id}` })
      let removedFiles = 0
      if (body?.withFile) {
        for (const file of record.files ?? []) {
          try { await rm(file, { force: true }); removedFiles += 1 } catch { /* 文件可能已被手动删掉 */ }
        }
      }
      return sendJson(res, 200, { ok: true, removedFiles, items: await loadHistory() })
    }

    if (action === 'test' && req.method === 'GET') {
      const settings = await currentSettings()
      const wanted = url.searchParams.get('provider')
      const targets = wanted
        ? [pickProvider(settings.providers, wanted, settings.defaultProvider)]
        : settings.providers
      const results = []
      for (const provider of targets) {
        const key = resolveKey(provider)
        if (!key) { results.push({ id: provider.id, ok: false, text: '没有 key' }); continue }
        try {
          const models = await listModels({ ...provider, apiKey: key }, {})
          const imageLike = models.filter(item => /image|banana|dall|gpt-image|flux|seedream|qwen-image/i.test(item))
          results.push({ id: provider.id, ok: true, models: imageLike, count: models.length })
        } catch (error) {
          results.push({ id: provider.id, ok: false, text: String(error?.message ?? error) })
        }
      }
      return sendJson(res, 200, { results })
    }

    if (action === 'generate' && req.method === 'POST') {
      const body = await readBody(req)
      if (!body?.prompt) return sendJson(res, 400, { error: 'prompt 不能为空' })
      try {
        const outcome = await performGeneration(await currentSettings(), { ...body, source: 'panel' }, undefined)
        return sendJson(res, 200, {
          ok: true,
          provider: outcome.provider.id,
          model: outcome.model,
          shape: outcome.shape,
          seconds: outcome.seconds,
          files: outcome.files,
          texts: outcome.texts ?? [],
          record: outcome.record ?? null,
        })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    }

    return sendJson(res, 404, { error: `未知接口 ${action}` })
  }

  /**
   * 把面板路由挂到宿主 webServer 上。
   * 找不到服务就返回 false，让调用方等 webServer 到了再挂。
   */
  function mountPanel(host) {
    const webServer = host?.get?.('webServer', false) ?? host?.webServer
    if (!webServer?.register) {
      trace('mountPanel: webServer 不可用，先不挂')
      return false
    }
    const disposeRoute = webServer.register({
      kind: 'prefix',
      path: ROUTE,
      handler: (req, res) => {
        let url
        try {
          url = new URL(req.url ?? '/', 'http://127.0.0.1')
        } catch {
          sendJson(res, 400, { error: 'bad url' })
          return
        }
        // 把 promise 交回去：宿主可以等响应写完，出错也有人兜
        return handlePanel(req, res, url).catch(error => {
          try { sendJson(res, 500, { error: String(error?.message ?? error) }) } catch { /* 头已发 */ }
        })
      },
    })
    if (typeof disposeRoute === 'function') host.effect?.(() => disposeRoute)
    ctx.logger?.info?.(`[dsh-image-studio] 面板接口挂在 ${ROUTE}`)
    trace(`mountPanel: 已挂 ${ROUTE}`)
    return true
  }

  let mounted = false
  try {
    mounted = mountPanel(ctx)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-image-studio] 面板接口没挂上：${error?.message ?? error}`)
    trace(`mountPanel 抛错：${error?.message ?? error}`)
  }
  if (!mounted && typeof ctx.inject === 'function') {
    // webServer 还没到：等它出现再挂（这是 cordis 的正确等法，不是 sleep）
    try {
      ctx.inject(['webServer'], inner => {
        try {
          if (!mountPanel(inner)) trace('inject(webServer): 服务到了但 register 不可用')
        } catch (error) {
          trace(`inject(webServer) 抛错：${error?.message ?? error}`)
        }
      })
    } catch (error) {
      trace(`ctx.inject 不可用：${error?.message ?? error}`)
    }
  }

  trace(`apply 完成：工具 ${disposers.length} 个，面板 ${mounted ? '已挂' : '等 webServer'}`)

  currentSettings()
    .then(settings => {
      ctx.logger?.info?.(`[dsh-image-studio] ready：${settings.providers.length} 条线路，默认 ${settings.defaultProvider || '(未设)'}，设置文件 ${statePath()}`)
    })
    .catch(() => {})

  const cleanup = () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 已随插件作用域销毁 */ }
    }
    disposers.length = 0
  }
  try { ctx.on('dispose', cleanup) } catch { /* 老宿主没有 dispose 事件 */ }
  return cleanup
}
