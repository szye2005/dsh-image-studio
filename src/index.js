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
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve, sep as SEP } from 'node:path'
import { defineTool } from './runtime.js'
import { generateGemini, generateOpenAI, listModels, ProviderError } from './providers.js'
import { imageDimensions } from './image-size.js'
import { extensionOf, normalizeFormat, settleFormat, sniffFormat, withExtension } from './formats.js'
import { FOUR_PANEL, FOUR_PANEL_NOTE, composeFourPanelPrompt, fourPanelSize, normalizeLayout } from './fourpanel.js'
import { autoPickHighRes } from './highres.js'
import { buildMaskPng, coverage } from './mask.js'
import { flattenPng } from './png.js'
import { appendHistory, attachDerivative, clearHistory, historyPath, loadHistory, removeHistory, updateHistory } from './history.js'
import { loadState, mergeProviders, saveState, stateHome, statePath } from './settings.js'
import { requestBuffer } from './transport.js'
import { nearMatches, repairPath, resolveReadable } from './paths.js'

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
/** 出高清版时最多等多久去扫模型清单（超时就按原线路走，别把按钮卡死）。 */
const HIGH_RES_SCAN_MS = 8000

/** 给一个 promise 加超时：超时返回 undefined，底层请求自己继续跑（结果会进缓存）。 */
async function withTimeout(promise, ms) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(undefined), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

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
  const wanted = String(requestedId ?? '').trim()
  if (wanted) {
    const hit = providers.find(provider => provider.id === wanted)
    if (hit) return hit
    throw new Error(`没有这条线路：${wanted}。可用：${providers.map(provider => provider.id).join(', ')}`)
  }
  // 默认线路可能被删了（settings 里还留着旧 id）：退回第一条，别让不传 provider 的调用直接报错
  const fallback = String(defaultId ?? '').trim()
  if (fallback) {
    const hit = providers.find(provider => provider.id === fallback)
    if (hit) return hit
  }
  if (providers.length === 0) throw new Error('没有任何生图线路，先跑 image_config（action: set）配一条。')
  return providers[0]
}

async function itemBytes(item, provider) {
  if (item.base64) return Buffer.from(item.base64, 'base64')
  if (item.url) {
    // 中转站回远程 URL 时，下载也走这条线路的代理（直连线路保持直连）
    const response = await requestBuffer(item.url, { timeoutMs: 300000, proxy: provider?.proxy || undefined })
    if (response.status < 200 || response.status >= 300) {
      throw new ProviderError(`图片 URL 下载失败 HTTP ${response.status}`, { url: item.url })
    }
    return response.buffer
  }
  throw new ProviderError('返回里既没有 b64_json 也没有 url')
}

async function writeBytes(target, bytes) {
  await mkdir(join(target, '..'), { recursive: true })
  await writeFile(target, bytes)
  return bytes
}

async function writeItem(item, target, provider) {
  return writeBytes(target, await itemBytes(item, provider))
}

export function apply(ctx, config) {
  const disposers = []
  trace('apply：v1.6.0（线路可单独配 proxy：不填直连、填了走那条代理，两条路各走各的）')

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

    // 参考图先核对再发：手打路径最常漏分隔符（…\Downloads清新.png），能唯一修好就修，
    // 修不了直接报「读不到 + 同目录相近文件名」，别让 ENOENT 糊用户一脸。
    const refNotes = []
    const references = (params.referenceImages ?? []).map(item => {
      const resolved = resolveReadable(absolutePath(item), '参考图')
      refNotes.push(...resolved.notes)
      return resolved.path
    })
    const quality = params.quality ?? provider.defaultQuality
    const size = params.size ?? provider.defaultSize
    if (size && provider.kind !== 'gemini-image' && !SIZE_RE.test(String(size))) {
      throw new Error(`尺寸格式不对：${size}。写 1024x1024 这样（宽x高），或者 auto 让服务端自己定。`)
    }
    // 面板里可能敲成 1024×1536（中文全角乘号），发出去前统一成 x
    let outSize = size ? String(size).trim().replace(/×/g, 'x').replace(/\s+/g, '') : size
    let aspectRatio = params.aspectRatio
    const imageSize = params.imageSize ?? (provider.kind === 'gemini-image' ? provider.defaultImageSize : undefined)
    // 四面板（角色四面板设定图）：提示词按 skills/角色四图SKILL.md 补齐，
    // 画布强制方图——2x2 拼进非方图，四格会被压扁。改成什么、为什么改，回传给面板说明。
    const layout = normalizeLayout(params.layout)
    const layoutNotes = []
    let promptText = String(params.prompt ?? '')
    if (layout === FOUR_PANEL) {
      const square = fourPanelSize(outSize, provider.defaultSize)
      if (square.note) layoutNotes.push(square.note)
      outSize = square.size
      if (provider.kind === 'gemini-image') {
        if (aspectRatio && aspectRatio !== '1:1') layoutNotes.push(`四面板是方图，比例 ${aspectRatio} 已改成 1:1`)
        aspectRatio = '1:1'
      }
      promptText = composeFourPanelPrompt(String(params.prompt ?? ''), { title: params.characterName })
    }
    const n = Math.min(Math.max(Number(params.n ?? 1) || 1, 1), 4)
    // 默认 JPEG：照片类图 PNG 动辄 2MB，JPEG 几百 KB，看图和存盘都省事。
    // 但**最终以字节为准**（见 src/formats.js）：线路不认 output_format 时不会挂羊头卖狗肉。
    const requestedFormat = params.outputFormat == null || String(params.outputFormat).trim() === ''
      ? 'jpeg'
      : normalizeFormat(params.outputFormat)
    if (!requestedFormat) {
      throw new Error(`输出格式只认 png / jpeg / webp，收到的是 ${params.outputFormat}`)
    }
    const outputFormat = requestedFormat
    const startedAt = Date.now()

    const runner = provider.kind === 'gemini-image' ? generateGemini : generateOpenAI
    const result = await runner(provider, {
      apiKey,
      prompt: promptText,
      model,
      size: outSize,
      quality,
      n,
      outputFormat,
      aspectRatio,
      imageSize,
      references,
    }, signal)

    const baseDir = params.outPath
      ? absolutePath(params.outPath)
      : join(settings.outputDir ? absolutePath(settings.outputDir) : join(workspaceDir(), DEFAULT_OUTPUT_DIR),
        `img-${stamp()}-${randomTag()}.${extensionOf(outputFormat)}`)

    const files = []
    const buffers = []
    const formatNotes = []
    let actualFormat = outputFormat
    for (let index = 0; index < result.items.length; index += 1) {
      const item = result.items[index]
      // 先看字节再定后缀：线路答应 jpeg 却回 PNG 字节时，宁可存成 .png 也不给假后缀
      const settled = await settleFormat(await itemBytes(item, provider), outputFormat)
      actualFormat = settled.format
      if (settled.note && !formatNotes.includes(settled.note)) formatNotes.push(settled.note)
      const target = withExtension(
        result.items.length === 1 ? baseDir : baseDir.replace(/(\.[a-z0-9]+)$/i, `-${index + 1}$1`),
        settled.format,
      )
      buffers.push(await writeBytes(target, settled.bytes))
      files.push(target)
      generated.add(target)
    }

    const seconds = Math.round((Date.now() - startedAt) / 100) / 10
    // 真实像素：中转站不一定按 size 出图（实测有线路无论传什么都回 1024x1536），
    // 所以量一遍写盘后的图，别拿「请求的尺寸」冒充结果。
    const actual = imageDimensions(buffers[0])
    const actualText = actual ? `${actual.width}x${actual.height}` : ''
    const requestedText = provider.kind === 'gemini-image'
      ? `${aspectRatio ?? '默认比例'} / ${imageSize ?? '默认档'}`
      : String(outSize ?? '默认尺寸')
    const sizeIgnored = Boolean(
      actual
      && provider.kind !== 'gemini-image'
      && /^\d+x\d+$/i.test(String(outSize ?? ''))
      && actualText.toLowerCase() !== String(outSize).toLowerCase(),
    )
    const shape = provider.kind === 'gemini-image'
      ? `${requestedText}${actualText ? `（实际 ${actualText}）` : ''}`
      : `${actualText || requestedText}${sizeIgnored ? `（请求 ${outSize} 未生效）` : ''} / quality=${quality ?? '默认'}`

    // 历史记录只是记录：写不进去也不能让这次出图算失败
    const details = {
      at: new Date().toISOString(),
      prompt: String(params.prompt ?? ''),
      provider: provider.id,
      model,
      shape,
      seconds,
      files,
      params: {
        size: outSize ?? '',
        requestedSize: outSize ?? '',
        actualSize: actualText,
        sizeIgnored: sizeIgnored || undefined,
        quality: quality ?? '',
        aspectRatio: aspectRatio ?? '',
        imageSize: imageSize ?? '',
        n,
        outputFormat: actualFormat,
        requestedOutputFormat: outputFormat === actualFormat ? undefined : outputFormat,
        referenceImages: references,
        // 四面板：prompt 存用户原话（历史卡片/复用才好读），真正发出去的整段留在 composedPrompt
        layout: layout || undefined,
        composedPrompt: layout === FOUR_PANEL ? promptText : undefined,
      },
      source: params.source ?? 'tool',
    }
    const variant = params.variant ? String(params.variant) : ''
    const originId = params.originId ? String(params.originId) : ''
    let record
    try {
      if (variant && originId) {
        // 「出高清版」不新增记录：挂到原记录的 derivatives 上，面板并排画在原图右边
        record = await attachDerivative(originId, { kind: variant, ...details })
        if (record === undefined) {
          // 原记录已经被删了：退回普通记录，至少别丢这次出图
          record = await appendHistory({ ...details, originId, variant })
        }
      } else {
        record = await appendHistory(details)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-image-studio] 历史没写上：${error?.message ?? error}`)
    }

    return { provider, model, files, seconds, texts: [...refNotes, ...layoutNotes, ...formatNotes, ...result.texts], shape, record }
  }

  /** 局部重绘的提示词：把「只改这块」写死，别让模型顺手整张重画。 */
  function composeInpaintPrompt(prompt, { index, total, gemini }) {
    const lines = [
      String(prompt).trim(),
      '',
      `只修改遮罩标出的区域（第 ${index + 1}/${total} 块）。遮罩之外的构图、人物、服装、背景必须和参考图完全一致，不要重画整张图。`,
    ]
    if (gemini) lines.push('第二张图是遮罩：白色区域就是要修改的地方，黑色区域保持原样。')
    return lines.join('\n')
  }

  /**
   * 局部修改：按圈出来的矩形逐块重绘，上一块的结果作为下一块的参考图。
   * 每块都发一次改图请求（各记一张的钱），所以面板里默认只支持少量区块。
   */
  async function performInpaint(settings, params, signal) {
    const provider = pickProvider(settings.providers, params.provider, settings.defaultProvider)
    const apiKey = resolveKey(provider)
    if (!apiKey) {
      throw new Error(
        `线路 ${provider.id} 没有 key。到面板的「线路」页填一个，`
        + `或者设环境变量 ${provider.apiKeyEnv || 'QUEQIAO_KEY'} 后重启 DSH。`,
      )
    }
    const model = splitModels(params.model || provider.defaultModel)[0] ?? ''
    if (!model) throw new Error(`线路 ${provider.id} 没有默认模型，调用时传 model。`)

    const sourceRaw = String(params.source ?? '')
    if (!sourceRaw.trim()) throw new Error('要给源图绝对路径（source）。')
    const sourceResolved = resolveReadable(absolutePath(sourceRaw), '源图')
    const source = sourceResolved.path

    const regions = (Array.isArray(params.regions) ? params.regions : [])
      .map(item => ({
        prompt: String(item?.prompt ?? '').trim(),
        x: Number(item?.x ?? 0),
        y: Number(item?.y ?? 0),
        w: Number(item?.w ?? 0),
        h: Number(item?.h ?? 0),
      }))
      .filter(item => item.prompt && item.w > 0 && item.h > 0)
    if (regions.length === 0) throw new Error('先圈一块要改的地方，并写上提示词。')
    if (regions.length > 8) throw new Error('一次最多 8 块（每块都是一次计费请求）。')

    const sourceBuffer = await readFile(source)
    const dims = imageDimensions(sourceBuffer)
    if (!dims) throw new Error('读不出源图尺寸（支持 PNG / JPEG / WebP）。')

    const gemini = provider.kind === 'gemini-image'
    const maskMode = gemini ? 'white' : (params.maskMode === 'white' ? 'white' : 'alpha')
    const quality = params.quality ?? provider.defaultQuality ?? 'medium'
    const maskDir = join(stateHome(), 'masks')
    await mkdir(maskDir, { recursive: true })

    const tag = `${stamp()}-${randomTag()}`
    const masks = []
    const scratch = []
    const formatNotes = []
    const startedAt = Date.now()
    const runner = gemini ? generateGemini : generateOpenAI
    let working = sourceBuffer
    let lastBytes

    for (let index = 0; index < regions.length; index += 1) {
      const region = regions[index]
      const mask = buildMaskPng(dims.width, dims.height, [region], maskMode)
      const maskPath = join(maskDir, `${tag}-${index + 1}.png`)
      await writeFile(maskPath, mask)
      masks.push(maskPath)

      // 带透明通道的源图先压白底：中转站收到 RGBA 会把透明区压成黑色
      const referencePath = join(tmpdir(), `dsh-image-studio-ref-${tag}-${index + 1}.png`)
      await writeFile(referencePath, flattenPng(working))
      scratch.push(referencePath)

      const result = await runner(provider, {
        apiKey,
        prompt: composeInpaintPrompt(region.prompt, { index, total: regions.length, gemini }),
        model,
        n: 1,
        references: [referencePath],
        mask: { buffer: mask },
        quality,
        outputFormat: 'png',
      }, signal)

      const item = result.items?.[0]
      if (!item) throw new Error('线路没有返回图片')
      const stepPath = join(tmpdir(), `dsh-image-studio-step-${tag}-${index + 1}.png`)
      lastBytes = await writeItem(item, stepPath, provider)
      working = lastBytes
      scratch.push(stepPath)
    }

    if (!lastBytes) throw new Error('没有拿到结果图')

    // 中间步必须无损（PNG，反复改图不能叠加压缩噪声），最后落地按用户要的格式（默认 JPEG）
    const wantedFormat = normalizeFormat(params.outputFormat ?? 'jpeg') ?? 'jpeg'
    const settled = await settleFormat(lastBytes, wantedFormat)
    lastBytes = settled.bytes
    if (settled.note) formatNotes.push(settled.note)

    const targetDir = settings.outputDir ? absolutePath(settings.outputDir) : join(workspaceDir(), DEFAULT_OUTPUT_DIR)
    const target = join(targetDir, `img-${stamp()}-${randomTag()}.${extensionOf(settled.format)}`)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, lastBytes)
    generated.add(target)

    const actual = imageDimensions(lastBytes)
    const seconds = Math.round((Date.now() - startedAt) / 100) / 10
    const shape = `${actual ? `${actual.width}x${actual.height}` : `${dims.width}x${dims.height}`}（局部改 ${regions.length} 处） / quality=${quality}`

    const details = {
      at: new Date().toISOString(),
      prompt: regions.map(region => region.prompt).join('；'),
      provider: provider.id,
      model,
      shape,
      seconds,
      files: [target],
      params: {
        regions,
        masks,
        source,
        quality,
        outputFormat: settled.format,
        coverage: coverage(regions, dims.width, dims.height),
      },
      source: params.sourceKind ?? 'panel',
    }

    const originId = params.originId ? String(params.originId) : ''
    let record
    try {
      if (originId) {
        record = await attachDerivative(originId, { kind: 'inpaint', ...details })
        if (record === undefined) record = await appendHistory({ ...details, originId, variant: 'inpaint' })
      } else {
        record = await appendHistory({ ...details, variant: 'inpaint' })
      }
    } catch (error) {
      ctx.logger?.warn?.(`[dsh-image-studio] 局部修改没写进历史：${error?.message ?? error}`)
    }

    // 中间文件用完就删，只留最终的图和遮罩
    for (const file of scratch) {
      try { await rm(file, { force: true }) } catch { /* 删不掉就算了 */ }
    }

    return {
      ok: true,
      provider: provider.id,
      model,
      files: [target],
      masks,
      shape,
      seconds,
      regions: regions.length,
      notes: [...sourceResolved.notes, ...formatNotes],
      record: record ?? null,
    }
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
      for (const field of ['label', 'kind', 'mode', 'baseUrl', 'apiKey', 'apiKeyEnv', 'defaultModel', 'defaultSize', 'defaultQuality', 'defaultImageSize', 'proxy']) {
        if (patch[field] === undefined) continue
        // proxy 留空 = 显式清掉代理换回直连；其它字段留空 = 不动
        if (patch[field] === '') {
          if (field === 'proxy') entry[field] = ''
          continue
        }
        entry[field] = patch[field]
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
      + '省钱：草稿用 quality=low + 1024x1024（或选带 -th 的按次计费线路，1K 约 ¥0.08/张），满意了再上 2K/4K 定稿。'
      + '要角色设定图/三视图时带 layout=four-panel：宿主按包内 skills/角色四图SKILL.md 把 prompt 拼成 2x2 四面板 character sheet（正脸 / 侧脸 / 正面身无脸 / 背面身），画布自动改方图。',
    parameters: {
      prompt: { type: 'string', required: true, description: '画面描述。改图时写成「保留什么 + 改什么」，并把五官/发型/构图逐条列进「保留」，否则模型会顺手把脸改漂亮。layout=four-panel 时这里只写角色本身（谁、年纪、体型、脸、发型、服装、装备、气质），布局和棚拍规则由插件补。' },
      layout: { type: 'string', enum: ['single', 'four-panel'], description: FOUR_PANEL_NOTE + ' 出角色设定图、三视图、character sheet 时用 four-panel；默认 single 出单张。' },
      // 注意：参数名不能撞 JSON Schema 关键字（title / description / default / examples / type / required …）。
      // 宿主可能把这份参数表原样发给模型接口，`title` 这种关键字会让整批 tools 校验失败（INVALID_REQUEST）。
      characterName: { type: 'string', description: '仅 four-panel：设定图顶部的角色名/标题（不填就写 CHARACTER REFERENCE SHEET）。' },
      provider: { type: 'string', description: '线路 id（image_config 里那条线的 id）。省略用当前默认线路。' },
      model: { type: 'string', description: '模型名，覆盖线路默认值。例：gpt-image-2.6-flare（快）、gpt-image-2.6-sunburst（改图一致性最好）、gpt-image-2.6-flare-th（按次计费）、gemini-3-pro-image。' },
      size: { type: 'string', description: 'OpenAI 线路尺寸，可自由填 宽x高（如 1280x720 / 1536x1024 / 2048x2048），也接受 auto。省略用线路默认。' },
      quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'], description: 'OpenAI 线路画质。low 最省（约 ¥0.05/张），medium 约 ¥0.39，high 更贵；定稿才用 high。' },
      n: { type: 'integer', description: '张数 1-4，逐张计费。默认 1。' },
      aspectRatio: { type: 'string', description: 'Gemini 线路比例：1:1 / 16:9 / 9:16 / 4:3 / 3:4 / 21:9。' },
      imageSize: { type: 'string', enum: ['1K', '2K', '4K'], description: 'Gemini 线路分辨率档位。同价，直接给 2K 通常最划算。' },
      referenceImages: { type: 'array', items: { type: 'string' }, description: '参考图绝对路径（1-16 张）。非空即走改图；改人脸时建议只放 1 张正脸原图。' },
      outPath: { type: 'string', description: '指定输出文件路径（可相对工作区）。省略则由 outputDir 自动命名。' },
      outputFormat: { type: 'string', enum: ['png', 'jpeg', 'webp'], description: '输出格式，默认 jpeg（jpg）。线路不认这个参数时，插件按返回的真实字节定后缀，不会给假扩展名。' },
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
        `已出图 ${outcome.files.length} 张${normalizeLayout(args.layout) === FOUR_PANEL ? '（四面板设定图）' : ''} —— 线路 ${outcome.provider.id}（${outcome.provider.label}），模型 ${outcome.model}，${outcome.shape}，耗时 ${outcome.seconds}s`,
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
      proxy: { type: 'string', description: '这条线路的 HTTP/HTTPS 代理（如 http://127.0.0.1:7890，Clash 的 HTTP 混合端口）；留空＝直连，传空字符串＝清掉代理换回直连。socks5 不支持。' },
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
  /** 面板的异步出图任务：浏览器轮询状态，不占着一条要等几分钟的连接。 */
  const panelJobs = new Map()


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
          proxy: provider.proxy ?? '',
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

  /** 起一个后台任务，立刻回 id；浏览器靠 /generate-status 轮询结果。 */
  function startPanelJob(run) {
    const id = `job-${Date.now()}-${randomTag()}`
    const job = { id, state: 'running', startedAt: Date.now(), result: undefined, error: '' }
    panelJobs.set(id, job)
    void Promise.resolve()
      .then(run)
      .then(
        result => { job.state = 'done'; job.result = result; trace(`panel job ${id} done`) },
        error => { job.state = 'failed'; job.error = String(error?.message ?? error); trace(`panel job ${id} failed: ${job.error.slice(0, 200)}`) },
      )
      .finally(() => {
        // 结果留 10 分钟够浏览器取走；到点删掉，别让 Map 无限长
        const timer = setTimeout(() => panelJobs.delete(id), 600000)
        timer.unref?.()
      })
    return { id, startedAt: job.startedAt }
  }

  /**
   * 面板出图的实际执行：同步请求和异步任务共用，返回原来直接回给浏览器的那份结果。
   * 失败照旧抛错，由调用方决定是回 500 还是记进任务状态。
   */
  async function runPanelGeneration(body) {
    const panelStartedAt = Date.now()
    try {
      const settings = await currentSettings()
      let picked
      const params = { ...body, source: 'panel' }
      if (body?.autoHighres) {
        // 「出高清版」先扫一遍线路里的模型：有 2K/4K 能力的就换过去，扫不到就按原线路走
        picked = await withTimeout(
          autoPickHighRes({
            providers: settings.providers,
            apiKeyOf: resolveKey,
            listModels,
            preferredId: String(body.provider ?? ''),
            preferredModel: String(body.model ?? ''),
            defaultId: settings.defaultProvider,
          }),
          HIGH_RES_SCAN_MS,
        )
        if (picked) {
          params.provider = picked.provider.id
          params.model = picked.model
          if (picked.family === 'gemini' && !params.imageSize) params.imageSize = '4K'
        }
      }
      const outcome = await performGeneration(settings, params, undefined).catch(async error => {
        // 自动挑的模型是「按名字猜」的：这条线路上可能根本调不通（没有 edits、分组不对、
        // 模型名是营销名）。失败就退回原线路原模型再来一次，别让按钮直接红掉。
        if (!picked) throw error
        picked = { ...picked, failed: true }
        return performGeneration(settings, { ...body, source: 'panel' }, undefined)
      })
      trace(`panel /generate 完成：${Math.round((Date.now() - panelStartedAt) / 100) / 10}s → ${outcome.files.join(', ')}`)
      return {
        ok: true,
        provider: outcome.provider.id,
        model: outcome.model,
        shape: outcome.shape,
        seconds: outcome.seconds,
        files: outcome.files,
        texts: outcome.texts ?? [],
        record: outcome.record ?? null,
        picked: picked
          ? { provider: picked.provider.id, model: picked.model, family: picked.family, failed: Boolean(picked.failed) }
          : body?.autoHighres ? null : undefined,
      }
    } catch (error) {
      trace(`panel /generate 失败：${Math.round((Date.now() - panelStartedAt) / 100) / 10}s ${String(error?.message ?? error).slice(0, 200)}`)
      throw error
    }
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

    if (action === 'pick-dir' && req.method === 'POST') {
      // 借宿主的目录选择器（桌面版是系统文件夹对话框）。拿不到就明确报错，
      // 让用户手填——绝不假装选好了。
      const picker = ctx.get?.('directoryPicker', false) ?? ctx.directoryPicker
      const capability = picker?.capability?.()
      if (capability?.kind !== 'native' || typeof capability.pick !== 'function') {
        return sendJson(res, 501, {
          error: capability?.kind === 'browse'
            ? '这个部署用的是网页版目录浏览（多半是远程访问），拿不到本机绝对路径；出图目录手填一下'
            : '宿主没提供目录选择器（不是桌面版本机？）；出图目录手填一下',
        })
      }
      const controller = new AbortController()
      let settled = false
      const onClose = () => { if (!settled) controller.abort() }
      res.on('close', onClose)
      try {
        const picked = await capability.pick(controller.signal)
        settled = true
        return sendJson(res, 200, { ok: true, path: picked ?? '', canceled: !picked })
      } catch (error) {
        settled = true
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      } finally {
        settled = true
        res.off?.('close', onClose)
      }
    }

    if (action === 'reveal' && req.method === 'POST') {
      // 面板放大浮层里的「打开位置」：在系统文件管理器里选中这张图。
      const body = (await readBody(req)) ?? {}
      const target = String(body.path ?? '')
      if (!target) return sendJson(res, 400, { error: '缺 path 参数' })
      const file = resolve(target)
      try {
        if (!(await stat(file)).isFile()) throw new Error('not a file')
      } catch {
        return sendJson(res, 404, { error: `文件不存在：${file}` })
      }
      // explorer.exe 成功时也返回退出码 1，所以只点火、不等它退出。
      const [command, args] = process.platform === 'win32'
        ? ['explorer.exe', [`/select,${file}`]]
        : process.platform === 'darwin'
          ? ['open', ['-R', file]]
          : ['xdg-open', [dirname(file)]] // Linux 没有通用的“选中”参数，退而打开所在目录
      try {
        spawn(command, args, { detached: true, stdio: 'ignore' }).unref()
      } catch (error) {
        return sendJson(res, 500, { error: `打不开文件位置：${error?.message ?? error}` })
      }
      return sendJson(res, 200, { ok: true })
    }

    if (action === 'inpaint' && req.method === 'POST') {
      const body = (await readBody(req)) ?? {}
      // 局部修改一块就是一次改图请求（几分钟），同样后台跑。
      if (body.async === true) {
        const job = startPanelJob(async () => performInpaint(await currentSettings(), body, undefined))
        return sendJson(res, 200, { ok: true, async: true, id: job.id, startedAt: job.startedAt })
      }
      try {
        const outcome = await performInpaint(await currentSettings(), body, undefined)
        return sendJson(res, 200, outcome)
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    }

    if (action === 'config' && req.method === 'GET') {
      return sendJson(res, 200, publicState(await currentSettings()))
    }

    if (action === 'stat' && req.method === 'GET') {
      // 面板填参考图时先探一下路径对不对：能唯一修好的（漏了分隔符）把修好的路径带回去，
      // 修不了就把同目录相近文件名当候选带回去，让用户点一下就能改对。
      const raw = String(url.searchParams.get('p') ?? '')
      if (!raw.trim()) return sendJson(res, 400, { error: '缺 p 参数' })
      const abs = absolutePath(raw)
      try {
        const resolved = resolveReadable(abs, '文件')
        return sendJson(res, 200, {
          ok: true,
          exists: true,
          path: resolved.path,
          repaired: resolved.notes.length > 0,
          notes: resolved.notes,
        })
      } catch (error) {
        let fixed = { path: abs, notes: [] }
        try {
          fixed = repairPath(abs)
        } catch {
          /* 拆法不唯一：拿原路径给候选就行 */
        }
        return sendJson(res, 200, {
          ok: true,
          exists: false,
          path: fixed.path,
          error: String(error?.message ?? error),
          candidates: nearMatches(fixed.path),
        })
      }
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
        const models = await listModels(
          { baseUrl, kind, mode: body.mode ?? saved?.mode, proxy: String(body.proxy ?? '') || saved?.proxy || '' },
          { apiKey },
        )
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
        // 原图 + 挂在上面的高清版等衍生图一起删
        const all = [
          ...(record.files ?? []),
          ...(record.derivatives ?? []).flatMap(item => item?.files ?? []),
        ]
        for (const file of all) {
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

    // 面板「四面板」的提示词预览：跟真正出图调同一个 composer，预览看到的就是发出去的。
    if (action === 'prompt-preview' && req.method === 'POST') {
      const body = (await readBody(req)) ?? {}
      const layout = normalizeLayout(body.layout)
      const subject = String(body.prompt ?? '')
      if (layout !== FOUR_PANEL) return sendJson(res, 200, { ok: true, layout: '', prompt: subject })
      return sendJson(res, 200, {
        ok: true,
        layout: FOUR_PANEL,
        prompt: composeFourPanelPrompt(subject, { title: body.characterName ?? body.title }),
        note: FOUR_PANEL_NOTE,
      })
    }

    if (action === 'generate' && req.method === 'POST') {
      const body = await readBody(req)
      if (!body?.prompt) return sendJson(res, 400, { error: 'prompt 不能为空' })
      // 面板这条路不进工具日志：出图慢（3–10 分钟）时只能靠这几行看出「发出去没有、卡在哪」。
      trace(`panel /generate 收到：layout=${normalizeLayout(body.layout) || 'single'} provider=${body.provider ?? '(默认)'} model=${body.model ?? '(默认)'} async=${body.async === true ? 'yes' : 'no'} prompt=${String(body.prompt).trim().slice(0, 40)}`)
      // 慢线路（cn.gptzzz.ai 实测 10 分钟不响应）不能占着浏览器那条连接：
      // 浏览器会先报「Failed to fetch」，而宿主还在傻等 600 秒。async=1 改成「立刻回 job id + 轮询」。
      if (body.async === true) {
        const job = startPanelJob(() => runPanelGeneration(body))
        return sendJson(res, 200, { ok: true, async: true, id: job.id, startedAt: job.startedAt })
      }
      try {
        return sendJson(res, 200, await runPanelGeneration(body))
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    }

    if (action === 'generate-status' && req.method === 'GET') {
      const id = String(url.searchParams.get('id') ?? '')
      const job = panelJobs.get(id)
      if (!job) return sendJson(res, 404, { ok: false, error: '没有这个出图任务（可能过期了，或宿主重启过）；重新点生成' })
      return sendJson(res, 200, {
        ok: true,
        id,
        state: job.state,
        elapsedMs: Date.now() - job.startedAt,
        ...(job.state === 'done' ? { result: job.result } : {}),
        ...(job.state === 'failed' ? { error: job.error } : {}),
      })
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
