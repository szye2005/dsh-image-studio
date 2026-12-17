/**
 * 生图线路：OpenAI 兼容 /images/generations、/images/edits，以及 Gemini
 * （Nano Banana）的 generateContent 与 chat/completions 两种形态。
 *
 * 这里只做「发请求 + 抠出图片字节」，不碰文件落盘和工具注册，方便单独跑通。
 */
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { buildMultipart, describeNetworkError, requestBuffer } from './transport.js'

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export function mimeOf(file) {
  return MIME_BY_EXT[extname(String(file)).toLowerCase()] ?? 'image/png'
}

export class ProviderError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'ImageProviderError'
    this.detail = detail
  }
}

const GROUP_HINT =
  '这条线路的中转站分组里没有这个模型。中转站按「分组」发 key：生图要用生图分组的 key' +
  '（控制台 → API 密钥 → 新建密钥 → 分组选「GPT 生图」或「Gemini 生图」），' +
  '按次计费的模型名还要带 -th 后缀。'

function looksLikeGroupError(text) {
  return /无可用渠道|model_not_found|not enabled for this group|no available channel|分组/i.test(String(text ?? ''))
}

/** 统一请求出口：线路没填 proxy 就直连，填了就走那条线路的代理；给足超时，并把人话贴在错误里。 */
async function callJson(url, init, { signal, timeoutMs = 600000, provider } = {}) {
  let response
  try {
    response = await requestBuffer(url, {
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
      timeoutMs,
      signal,
      proxy: provider?.proxy || undefined,
    })
  } catch (error) {
    const cause = describeNetworkError(error)
    const route = provider?.proxy
      ? `这条线路走代理 ${provider.proxy}`
      : '插件默认直连、不走系统代理（要走代理就在这条线路上填 proxy，如 http://127.0.0.1:7890）'
    throw new ProviderError(
      `连不上 ${url}：${cause}。检查 baseUrl 是否可达、有没有写错协议/路径（${route}）。`,
      { url, cause },
    )
  }
  const text = response.buffer.toString('utf8')
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  if (response.status < 200 || response.status >= 300) {
    const detail = text.slice(0, 1200)
    if (looksLikeGroupError(detail)) throw new ProviderError(GROUP_HINT + ' 原始返回：' + detail, { status: response.status, url })
    throw new ProviderError(`HTTP ${response.status} ${response.statusText}：${detail}`, { status: response.status, url })
  }
  if (json === undefined) throw new ProviderError(`接口没有返回 JSON：${text.slice(0, 400)}`, { url })
  return json
}

function authHeaders(provider, apiKey, extra) {
  const headers = { ...extra }
  if (provider.kind === 'gemini-image') headers['x-goog-api-key'] = apiKey
  else headers.authorization = 'Bearer ' + apiKey
  return headers
}

/** 把 "https://host/v1" / "https://host/v1beta" 收敛成 "https://host"。 */
function geminiRoot(baseUrl) {
  return String(baseUrl ?? '').replace(/\/+$/, '').replace(/\/(v1|v1beta)\d*$/i, '')
}

function joinUrl(baseUrl, suffix) {
  return String(baseUrl ?? '').replace(/\/+$/, '') + suffix
}

/**
 * OpenAI 兼容线路的根：没人规定 baseUrl 必须带 /v1。
 * - `https://host`          → 先试 `https://host/v1`，失败再试 `https://host`
 * - `https://host/v1`       → 原样用
 * - `https://host/openai/v1`→ 原样用（只要末段像版本号就不再拼）
 */
export function openaiRoots(baseUrl) {
  const raw = String(baseUrl ?? '').trim().replace(/\/+$/, '')
  if (!raw) return []
  const hasVersion = /\/v\d+[a-z0-9.]*$/i.test(raw)
  const first = hasVersion ? raw : raw + '/v1'
  return first === raw ? [raw] : [first, raw]
}

/** 按候选根依次重试：404/405 才换下一个（400 是参数真错，重试没意义）。 */
async function withRoots(roots, run) {
  let last
  for (let index = 0; index < roots.length; index += 1) {
    try {
      return await run(roots[index])
    } catch (error) {
      last = error
      const status = error?.detail?.status
      const hasNext = index < roots.length - 1
      if (!hasNext || (status !== 404 && status !== 405)) throw error
    }
  }
  throw last
}

/** 从 OpenAI 图像响应里抽 { b64 } 或 { url }。 */
function collectOpenAIItems(json) {
  const items = Array.isArray(json?.data) ? json.data : []
  const collected = []
  for (const node of items) {
    if (node?.b64_json) collected.push({ base64: node.b64_json })
    else if (node?.url) collected.push({ url: node.url })
  }
  if (!collected.length) {
    throw new ProviderError('接口没有返回图片数据：' + JSON.stringify(json).slice(0, 600))
  }
  return collected
}

/**
 * OpenAI 兼容线路。
 * @returns {Promise<{items: {base64?: string, url?: string}[], texts: string[]}>}
 */
export async function generateOpenAI(provider, options, signal) {
  const { apiKey, prompt, model, size, quality, n = 1, references = [], outputFormat, mask } = options
  const texts = []
  const roots = openaiRoots(provider.baseUrl)
  if (roots.length === 0) throw new ProviderError('这条线路没填 baseUrl')

  if (references.length > 0) {
    // 每次重试都重新拼 multipart（Buffer 拼一次只能发一次）
    const buildForm = async () => {
      const fields = { model, prompt, n: String(n) }
      if (size) fields.size = size
      if (quality) fields.quality = quality
      if (outputFormat && outputFormat !== 'png') fields.output_format = outputFormat
      const field = references.length > 1 ? 'image[]' : 'image'
      const files = []
      for (const reference of references.slice(0, 16)) {
        files.push({
          field,
          filename: basename(reference),
          type: mimeOf(reference),
          buffer: await readFile(reference),
        })
      }
      // 局部重绘：mask 必须和原图同尺寸，OpenAI 的语义是「透明处＝要改」
      if (mask?.buffer) {
        files.push({ field: 'mask', filename: mask.filename ?? 'mask.png', type: 'image/png', buffer: mask.buffer })
      }
      return buildMultipart(fields, files)
    }
    const json = await withRoots(roots, async root => {
      const form = await buildForm()
      return callJson(joinUrl(root, '/images/edits'), {
        method: 'POST',
        headers: authHeaders(provider, apiKey, { 'content-type': form.contentType }),
        body: form.body,
      }, { signal, provider })
    })
    return { items: collectOpenAIItems(json), texts }
  }

  const body = { model, prompt, n }
  if (size) body.size = size
  if (quality) body.quality = quality
  if (outputFormat && outputFormat !== 'png') body.output_format = outputFormat
  const json = await withRoots(roots, root => callJson(joinUrl(root, '/images/generations'), {
    method: 'POST',
    headers: authHeaders(provider, apiKey, { 'content-type': 'application/json' }),
    body: JSON.stringify(body),
  }, { signal, provider }))
  return { items: collectOpenAIItems(json), texts }
}

/** 从 Gemini 候选内容里抽 inlineData 图片和纯文本。 */
function collectGeminiParts(json) {
  const candidates = Array.isArray(json?.candidates) ? json.candidates : []
  const parts = candidates.flatMap(candidate => candidate?.content?.parts ?? [])
  const items = []
  const texts = []
  for (const part of parts) {
    const inline = part?.inlineData ?? part?.inline_data
    if (inline?.data) {
      items.push({ base64: inline.data, mimeType: inline.mimeType ?? inline.mime_type ?? 'image/png' })
      continue
    }
    if (typeof part?.text === 'string' && part.text.trim()) texts.push(part.text.trim())
  }
  // 有些中转会把图片塞在 message.images 或 markdown 里
  const blocks = json?.choices?.[0]?.message?.images
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      const url = block?.image_url?.url ?? block?.url
      const match = typeof url === 'string' ? /^data:([^;]+);base64,(.+)$/s.exec(url) : null
      if (match) items.push({ base64: match[2], mimeType: match[1] })
      else if (typeof url === 'string') items.push({ url })
    }
  }
  if (!items.length) {
    const message = json?.choices?.[0]?.message?.content
    const flat = typeof message === 'string' ? message : JSON.stringify(message ?? '')
    const found = flat.match(/data:image\/([a-z+]+);base64,([A-Za-z0-9+/=\s]{64,})/i)
    if (found) items.push({ base64: found[2].replace(/\s+/g, ''), mimeType: `image/${found[1]}` })
  }
  if (!items.length) {
    throw new ProviderError('Gemini 线路没有返回图片：' + JSON.stringify(json).slice(0, 700))
  }
  return { items, texts }
}

/**
 * Gemini（Nano Banana）线路。mode: 'native'（默认，/v1beta/models/X:generateContent）
 * 或 'chat'（/chat/completions）。
 */
export async function generateGemini(provider, options, signal) {
  const { apiKey, prompt, model, aspectRatio, imageSize, references = [], mask } = options
  const mode = provider.mode === 'chat' ? 'chat' : 'native'

  if (mode === 'chat') {
    const content = [{ type: 'text', text: prompt }]
    for (const reference of references.slice(0, 16)) {
      const bytes = await readFile(reference)
      content.push({
        type: 'image_url',
        image_url: { url: `data:${mimeOf(reference)};base64,${bytes.toString('base64')}` },
      })
    }
    // 局部重绘：遮罩当第二张图传，提示词里说明白色是编辑区
    if (mask?.buffer) {
      content.push({
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${mask.buffer.toString('base64')}` },
      })
    }
    const chatRoots = openaiRoots(provider.baseUrl)
    if (chatRoots.length === 0) throw new ProviderError('这条线路没填 baseUrl')
    const json = await withRoots(chatRoots, root => callJson(joinUrl(root, '/chat/completions'), {
      method: 'POST',
      headers: authHeaders(provider, apiKey, { 'content-type': 'application/json' }),
      body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
    }, { signal, provider }))
    return collectGeminiParts(json)
  }

  const parts = [{ text: prompt }]
  for (const reference of references.slice(0, 16)) {
    const bytes = await readFile(reference)
    parts.push({ inlineData: { mimeType: mimeOf(reference), data: bytes.toString('base64') } })
  }
  if (mask?.buffer) {
    parts.push({ inlineData: { mimeType: 'image/png', data: mask.buffer.toString('base64') } })
  }
  const imageConfig = {}
  if (aspectRatio) imageConfig.aspectRatio = aspectRatio
  if (imageSize) imageConfig.imageSize = imageSize
  const generationConfig = { responseModalities: ['TEXT', 'IMAGE'] }
  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig

  const url = `${geminiRoot(provider.baseUrl)}/v1beta/models/${encodeURIComponent(model)}:generateContent`
  const json = await callJson(url, {
    method: 'POST',
    headers: authHeaders(provider, apiKey, { 'content-type': 'application/json' }),
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
  }, { signal, provider })
  return collectGeminiParts(json)
}

/** 线路自检：列一下这个 key 在这个 baseUrl 下能看见哪些模型。 */
export async function listModels(provider, { signal, apiKey } = {}) {
  const key = apiKey ?? provider.apiKey
  const geminiNative = provider.kind === 'gemini-image' && provider.mode !== 'chat'
  const roots = geminiNative
    ? [geminiRoot(provider.baseUrl)].filter(Boolean)
    : openaiRoots(provider.baseUrl)
  if (roots.length === 0) throw new ProviderError('这条线路没填 baseUrl')
  const json = await withRoots(roots, root => callJson(
    geminiNative ? `${root}/v1beta/models` : joinUrl(root, '/models'),
    { method: 'GET', headers: authHeaders(provider, key) },
    { signal, timeoutMs: 60000, provider },
  ))
  const rows = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
  return rows
    .map(row => String(row?.id ?? row?.name ?? '').replace(/^models\//, ''))
    .filter(Boolean)
}
