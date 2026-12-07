/**
 * 输出格式：先按用户要的格式去请求，再按**真实字节**落地。
 *
 * 为什么要嗅探：不少中转站对 `output_format` 的态度是「不报错，但也不照办」——
 * 请求 jpeg，回来的还是 PNG 字节。要是照着请求的格式起名，就会得到一堆
 * 后缀 .jpg、内容却是 PNG 的文件（浏览器能显示，但任何按后缀办事的下游都会踩坑）。
 * 所以这里以字节为准：后缀永远和真实格式一致。
 */
import { createRequire } from 'node:module'
import { flattenPng, hasAlphaChannel } from './png.js'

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
 * 拿 Electron 的 nativeImage（主进程自带的图像编解码）。两条路都试：
 * ESM 的 `import('electron')` 在打包器/自定义 loader 下可能解析不到，
 * `createRequire()` 走 CJS 解析，Electron 主进程里通常更稳。
 * 返回 `{ nativeImage, why }`，`why` 是没拿到时的原因（拿去写进提示，别让用户猜）。
 */
async function loadNativeImage() {
  const attempts = []
  try {
    const mod = await import('electron')
    const image = mod?.nativeImage ?? mod?.default?.nativeImage
    if (image) return { nativeImage: image, why: '' }
    attempts.push(typeof mod === 'string' ? 'import 只拿到路径字符串' : 'import 里没有 nativeImage')
  } catch (error) {
    attempts.push(`import 失败：${String(error?.message ?? error).slice(0, 60)}`)
  }
  try {
    const mod = createRequire(import.meta.url)('electron')
    if (mod?.nativeImage) return { nativeImage: mod.nativeImage, why: '' }
    attempts.push(typeof mod === 'string' ? 'require 只拿到路径字符串' : 'require 里没有 nativeImage')
  } catch (error) {
    attempts.push(`require 失败：${String(error?.message ?? error).slice(0, 60)}`)
  }
  return { nativeImage: null, why: attempts.join('；') }
}

/**
 * 本地 PNG → JPEG。按顺序试三种编码器，谁在就用谁，全都没有就返回 null
 * （调用方退回「按真实格式存」，绝不给假后缀）：
 *   1. Electron 主进程的 nativeImage —— 打包进 DSH 的宿主里通常最省事，
 *      但插件代码能不能解析到 `electron` 取决于宿主的 loader（实测解析不到）；
 *   2. jimp —— 纯 JS，没有原生二进制，跟着包一起装，跨环境最稳；
 *   3. 都不行 → 存真实格式。
 * 探测结果只算一次（失败也缓存），不会每次出图都重新试一遍。
 */
let codec
async function loadCodec() {
  const attempts = []
  try {
    const mod = await import('electron')
    const image = mod?.nativeImage ?? mod?.default?.nativeImage
    if (image) return { nativeImage: image, jimp: null, why: '', via: 'nativeImage' }
    attempts.push(typeof mod === 'string' ? 'electron 只拿到路径字符串' : 'electron 里没有 nativeImage')
  } catch (error) {
    attempts.push(`electron 解析不到：${String(error?.message ?? error).split('\n')[0].slice(0, 60)}`)
  }
  try {
    const mod = createRequire(import.meta.url)('electron')
    if (mod?.nativeImage) return { nativeImage: mod.nativeImage, jimp: null, why: '', via: 'nativeImage' }
    attempts.push(typeof mod === 'string' ? 'require(electron) 只拿到路径字符串' : 'require(electron) 里没有 nativeImage')
  } catch (error) {
    attempts.push(`require(electron) 失败：${String(error?.message ?? error).split('\n')[0].slice(0, 60)}`)
  }
  try {
    const mod = await import('jimp')
    const Jimp = mod?.Jimp ?? mod?.default?.Jimp ?? mod?.default
    if (typeof Jimp?.read === 'function' || typeof Jimp?.fromBuffer === 'function') {
      return { nativeImage: null, Jimp, mime: mod?.JimpMime?.jpeg ?? 'image/jpeg', why: '', via: 'jimp' }
    }
    attempts.push('jimp 里没有 read()/fromBuffer()')
  } catch (error) {
    attempts.push(`jimp 解析不到：${String(error?.message ?? error).split('\n')[0].slice(0, 60)}`)
  }
  return { nativeImage: null, Jimp: null, mime: 'image/jpeg', why: attempts.join('；'), via: '' }
}

/**
 * jimp 的两代 API 不一样，这里都认：
 *   1.x：`Jimp.fromBuffer(buf)` → `image.getBuffer(JimpMime.jpeg, { quality })`
 *   0.x：`Jimp.read(buf)` → `image.quality(n)` → `image.getBufferAsync('image/jpeg')`
 * 实测 1.6.1：1254×1254 的 PNG（1.21 MB）→ quality 92 是 168 KB，默认不传 quality 是 847 KB，
 * 所以 quality 一定要传，否则「转 JPEG」省不了多少。
 */
async function encodeWithJimp(codec, bytes, quality) {
  const { Jimp, mime } = codec
  const image = typeof Jimp.fromBuffer === 'function'
    ? await Jimp.fromBuffer(Buffer.from(bytes))
    : await Jimp.read(Buffer.from(bytes))
  if (typeof image.quality === 'function') image.quality(quality)
  const encoded = typeof image.getBuffer === 'function'
    ? await image.getBuffer(mime, { quality })
    : await image.getBufferAsync(mime)
  if (!encoded || !encoded.length) return null
  return Buffer.from(encoded)
}

export async function toJpeg(bytes, quality = 92) {
  try {
    codec ??= await loadCodec()
    if (!codec.nativeImage && !codec.Jimp) return null
    // JPEG 没有 alpha。局部重绘/出高清的中间步是 RGBA PNG，各家编码器对透明的
    // 处理不一致（jimp 直接压黑），所以先自己压到白底，结果才可预期。
    const source = hasAlphaChannel(bytes) ? flattenPng(bytes) : bytes
    if (codec.nativeImage) {
      const image = codec.nativeImage.createFromBuffer(Buffer.from(source))
      if (image && !image.isEmpty()) {
        const encoded = image.toJPEG(quality)
        if (encoded && encoded.length) return Buffer.from(encoded)
      }
      codec.why = 'nativeImage 处理这张图失败'
      return null
    }
    const converted = await encodeWithJimp(codec, source, quality)
    if (converted) return converted
    codec.why = 'jimp 返回空'
    return null
  } catch (error) {
    // 编码器本身还在，只是这张图出了意外：记下原因，别把 codec 清掉。
    codec ??= {}
    codec.why = `转码异常：${String(error?.message ?? error).split('\n')[0].slice(0, 80)}`
    return null
  }
}

/** 转码能力（自检和排障用）：`{ available, via, why }`。 */
export async function codecStatus() {
  codec ??= await loadCodec()
  return { available: Boolean(codec.nativeImage || codec.Jimp), via: codec.via, why: codec.why }
}

function humanSize(bytes) {
  const kb = bytes / 1024
  return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${Math.round(kb)} KB`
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
      return { bytes: converted, format: 'jpeg', note: `线路返回的是 ${real}，已在本地转成 JPEG（质量 92，${humanSize(bytes.length)} → ${humanSize(converted.length)}）` }
    }
    const status = await codecStatus()
    const why = status.available ? '' : `；本机转码不可用：${status.why || '未知原因'}`
    return { bytes, format: real, note: `线路不认 output_format=${wanted}（回来的还是 ${real}），已按真实格式存成 .${extensionOf(real)}${why}` }
  }
  return { bytes, format: real, note: `线路不认 output_format=${wanted}（回来的还是 ${real}），已按真实格式存成 .${extensionOf(real)}` }
}
