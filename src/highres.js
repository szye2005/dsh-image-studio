/**
 * 「出高清版」时自动挑一条能出 2K/4K 的线路 + 模型。
 *
 * 中转站的 /models 只给名字，不给能力，所以只能按名字认家族：
 * Gemini / Nano Banana / Imagen 这类原生支持 imageSize（2K/4K）优先，
 * 其次是 Seedream / Flux / Qwen-Image 这类能接大尺寸的 OpenAI 兼容模型。
 * 扫不到就返回 undefined，调用方退回「原线路 + 原模型，quality 抬到 high」。
 *
 * 结果按线路缓存 10 分钟：免得每点一次按钮都去拉一遍模型清单。
 */
const CACHE_TTL = 10 * 60 * 1000
/** 扫失败的线路短缓存：别每点一次按钮都去撞一遍挂掉的站。 */
const FAILURE_TTL = 2 * 60 * 1000

const FAMILIES = [
  {
    family: 'gemini',
    score: 120,
    kind: 'gemini-image',
    test: /(nano[-_ ]?banana|gemini[-_ ]?\d+(\.\d+)?[-_ ]?pro[-_ ]?image|gemini[-_ ]*.*image|imagen[-_ ]?[3-9])/i,
  },
  {
    family: 'openai',
    score: 80,
    kind: 'openai-images',
    test: /(seedream|seededit|flux|ideogram|recraft|qwen[-_ ]?image|wanx|doubao|kolors|hunyuan[-_ ]?image|stable[-_ ]?diffusion[-_ ]?3|sd3)/i,
  },
]

/** 模型名里明确写了 2K / 4K（例如 `gpt-image-2-2K/4K`）——这是最强的「能出大图」信号。 */
const EXPLICIT_HI_RES = /(?:^|[^a-z0-9])(2k|4k)(?:[^a-z0-9]|$)/i

const cache = new Map()

export function clearHighResCache() {
  cache.clear()
}

/**
 * 模型名的「高清能力」判断。
 * 名字里带 2K/4K 的（如 `gpt-image-2.5-sunburst-2K/4K`）优先级最高；
 * 其次是 Gemini / Nano Banana / Imagen 这类原生 4K 的；再次是 Seedream / Flux 一类大尺寸模型。
 * @returns {{family: string, kind: string, score: number, explicit: boolean} | undefined}
 */
export function highResMatch(name) {
  const text = String(name ?? '')
  const explicit = EXPLICIT_HI_RES.test(text)
  const family = FAMILIES.find(item => item.test.test(text))
  if (!family) {
    return explicit ? { family: 'openai', kind: 'openai-images', score: 110, explicit: true } : undefined
  }
  return {
    family: family.family,
    kind: family.kind,
    score: family.score + (explicit ? 10 : 0),
    explicit,
  }
}

/** 模型名属于哪个高清家族（认不出返回 undefined）。 */
export function highResFamily(name) {
  const match = highResMatch(name)
  return match ? { family: match.family, kind: match.kind, score: match.score } : undefined
}

/**
 * 在一批「线路 + 模型清单」里挑最合适的高清模型。
 * 协议对不上的会降权而不是直接排除：有的中转站把 Gemini 模型挂在 OpenAI 兼容线路上也能调。
 * @param {{provider: object, models: string[]}[]} listings
 * @param {{preferredId?: string, preferredModel?: string, defaultId?: string}} [options]
 * @returns {{provider: object, model: string, family: string, score: number} | undefined}
 */
export function pickHighResModel(listings, options = {}) {
  let best
  for (const row of listings ?? []) {
    const provider = row?.provider
    if (!provider) continue
    for (const name of row.models ?? []) {
      const match = highResMatch(name)
      if (!match) continue
      let score = match.score
      if (provider.kind === match.kind) score += 10
      else score -= 10
      if (options.preferredId && provider.id === options.preferredId) score += 5
      if (options.defaultId && provider.id === options.defaultId) score += 3
      // 同一条线路上有 `xxx-2K/4K` 这种变体时，优先要跟原图模型同名的那个
      if (options.preferredModel && String(name).toLowerCase().startsWith(String(options.preferredModel).toLowerCase())) {
        score += 8
      }
      if (!best || score > best.score) best = { provider, model: String(name), family: match.family, score }
    }
  }
  return best
}

/**
 * 扫一遍所有线路的模型清单并挑一个高清模型。
 * 单个线路失败/超时只影响它自己，不影响整体。
 * @param {{
 *   providers: object[],
 *   apiKeyOf: (provider: object) => string,
 *   listModels: (provider: object, options: object) => Promise<string[]>,
 *   signal?: AbortSignal,
 *   preferredId?: string,
 *   preferredModel?: string,
 *   defaultId?: string,
 *   ttl?: number,
 *   now?: number,
 * }} input
 */
export async function autoPickHighRes(input) {
  const {
    providers = [],
    apiKeyOf = () => '',
    listModels,
    signal,
    preferredId,
    preferredModel,
    defaultId,
    ttl = CACHE_TTL,
    now = Date.now(),
  } = input
  if (typeof listModels !== 'function') return undefined

  const listings = await Promise.all(providers.map(async provider => {
    const apiKey = apiKeyOf(provider)
    if (!apiKey) return { provider, models: [] }
    const cacheKey = `${provider.id}|${provider.baseUrl ?? ''}|${String(apiKey).slice(-6)}`
    const hit = cache.get(cacheKey)
    const ttlForRow = hit?.error ? Math.min(ttl, FAILURE_TTL) : ttl
    if (hit && now - hit.at < ttlForRow) return { provider, models: hit.models }
    try {
      const models = await listModels({ ...provider, apiKey }, { signal })
      cache.set(cacheKey, { at: now, models })
      return { provider, models }
    } catch {
      cache.set(cacheKey, { at: now, models: [], error: true })
      return { provider, models: [] }
    }
  }))

  return pickHighResModel(listings, { preferredId, preferredModel, defaultId })
}

/** 从 "1024x1536" 推最接近的 Gemini 比例（1:1 / 2:3 / 3:2 …）。 */
export function ratioFromSize(size, ratios = ['1:1', '2:3', '3:2', '3:4', '4:3', '9:16', '16:9', '21:9']) {
  const hit = /^(\d{2,5})x(\d{2,5})$/i.exec(String(size ?? '').trim().replace(/×/g, 'x'))
  if (!hit) return ''
  const width = Number(hit[1])
  const height = Number(hit[2])
  if (!width || !height) return ''
  const value = width / height
  let best = ''
  let diff = Infinity
  for (const ratio of ratios) {
    const [w, h] = String(ratio).split(':').map(Number)
    if (!w || !h) continue
    const gap = Math.abs(w / h - value)
    if (gap < diff) { diff = gap; best = ratio }
  }
  return best
}
