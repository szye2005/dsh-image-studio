/**
 * 输出格式：先按用户要的格式去请求，再按**真实字节**落地。
 *
 * 为什么要嗅探：不少中转站对 `output_format` 的态度是「不报错，但也不照办」——
 * 请求 jpeg，回来的还是 PNG 字节。要是照着请求的格式起名，就会得到一堆
 * 后缀 .jpg、内容却是 PNG 的文件（浏览器能显示，但任何按后缀办事的下游都会踩坑）。
 * 所以这里以字节为准：后缀永远和真实格式一致。
 */

const SIGNATURES = [
  { format: 'png', test: bytes => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 },
  { format: 'jpeg', test: bytes => bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff },
  { format: 'gif', test: bytes => bytes.length > 5 && bytes.subarray(0, 3).toString('ascii') === 'GIF' },
  { format: 'webp', test: bytes => bytes.length > 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP' },
  { format: 'bmp', test: bytes => bytes.length > 1 && bytes[0] === 0x42 && bytes[1] === 0x4d },
]

const FORMATS = ['png', 'jpeg', 'webp']

/** 用户可能写 jpg / JPEG / .png，统一成 png | jpeg | webp；认不出来返回 null。 */
export function normalizeFormat(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/^\./, '')
  if (!text) return null
  if (text === 'jpg' || text === 'jpe') return 'jpeg'
  return FORMATS.includes(text) ? text : null
}

/** 看字节认格式（认不出来返回 'bin'）。 */
export function sniffFormat(bytes) {
  for (const signature of SIGNATURES) {
    if (signature.test(bytes)) return signature.format
  }
  return 'bin'
}

/** 落盘用的扩展名（不带点）：jpeg 用 .jpg，Windows 预览和看图软件都认。 */
export function extensionOf(format) {
  return format === 'jpeg' ? 'jpg' : format
}

/** 把后缀换成真实格式；没有后缀就补一个。 */
export function withExtension(target, format) {
  return target.replace(/\.[a-z0-9]+$/i, `.${extensionOf(format)}`)
}

let electronPromise

/**
 * 本地 PNG → JPEG：用 Electron 主进程自带的 nativeImage，不引第三方依赖。
 * 拿不到（跑在纯 Node 的 dsh CLI 里、或 Electron 版本不对）就返回 null，
 * 调用方退回「按真实格式存」。
 */
export async function toJpeg(bytes, quality = 92) {
  try {
    electronPromise ??= import('electron').catch(() => null)
    const electron = await electronPromise
    const nativeImage = electron?.nativeImage ?? electron?.default?.nativeImage
    if (!nativeImage) return null
    const image = nativeImage.createFromBuffer(Buffer.from(bytes))
    if (!image || image.isEmpty()) return null
    const encoded = image.toJPEG(quality)
    return encoded && encoded.length ? Buffer.from(encoded) : null
  } catch {
    return null
  }
}

/**
 * 把一张图落到「用户要的格式」上：字节和请求不一致时先试本地转码，
 * 转不动就退回真实格式。返回 `{ bytes, format, note }`。
 */
export async function settleFormat(bytes, wanted) {
  const real = sniffFormat(bytes)
  if (!wanted || real === wanted) return { bytes, format: real, note: '' }
  if (wanted === 'jpeg') {
    const converted = await toJpeg(bytes)
    if (converted) {
      return { bytes: converted, format: 'jpeg', note: `线路返回的是 ${real}，已在本地转成 JPEG（质量 92）` }
    }
  }
  return { bytes, format: real, note: `线路不认 output_format=${wanted}（回来的还是 ${real}），已按真实格式存成 .${extensionOf(real)}` }
}
