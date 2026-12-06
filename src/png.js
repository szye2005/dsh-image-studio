/**
 * 极简 PNG 编解码（8 位、非交错），只为本插件自己的活儿服务：
 *   1. 造遮罩（`mask.js` 用这里的 encodePng）；
 *   2. 局部修改前，把带透明通道的源图压到白底上——中转站收到 RGBA 会把透明区
 *      直接压成黑色（实测），人物图/角色设定图会变成黑底。
 *
 * 支持 colorType 0（灰度）/ 2（RGB）/ 4（灰度+alpha）/ 6（RGBA），bitDepth 8。
 * 不做调色板（3）和 16 位——中转站给的基本都是 8 位 RGBA/RGB。
 */
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

/**
 * 把 RGBA 像素编码成 PNG。
 * @param {{alpha?: boolean}} [options] `alpha: false` 输出 RGB（无 alpha 通道），
 *   给「已经压过白底」的图用——免得中转站又去处理一遍透明通道。
 */
export function encodePng(width, height, rgba, options = {}) {
  const withAlpha = options.alpha !== false
  const channels = withAlpha ? 4 : 3
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = withAlpha ? 6 : 2 // color type: RGBA / RGB
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0 // filter: none
    if (withAlpha) {
      rgba.copy(raw, y * (stride + 1) + 1, y * width * 4, (y + 1) * width * 4)
    } else {
      for (let x = 0; x < width; x += 1) {
        const source = (y * width + x) * 4
        const target = y * (stride + 1) + 1 + x * 3
        raw[target] = rgba[source]
        raw[target + 1] = rgba[source + 1]
        raw[target + 2] = rgba[source + 2]
      }
    }
  }

  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** 读 PNG 头里的 colorType（不是 PNG 或读不到返回 undefined）。 */
export function pngColorType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 26) return undefined
  if (!buffer.subarray(0, 8).equals(SIGNATURE)) return undefined
  return buffer[25]
}

/** 这张 PNG 有没有 alpha 通道（灰度+alpha 或 RGBA）。 */
export function hasAlphaChannel(buffer) {
  const type = pngColorType(buffer)
  return type === 4 || type === 6
}

/**
 * 解码 8 位非交错 PNG 到 RGBA。
 * @param {Buffer} buffer
 * @returns {{width: number, height: number, data: Buffer}}
 */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) throw new Error('不是 PNG')
  if (!buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error('不是 PNG')

  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  const idat = []

  let offset = 8
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }

  if (bitDepth !== 8) throw new Error(`只支持 8 位 PNG（这张是 ${bitDepth} 位）`)
  if (interlace !== 0) throw new Error('不支持交错 PNG')
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`不支持的 PNG colorType ${colorType}`)
  if (!width || !height) throw new Error('PNG 尺寸无效')

  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(width * height * 4)
  const previous = Buffer.alloc(stride)
  const current = Buffer.alloc(stride)
  let position = 0

  for (let y = 0; y < height; y += 1) {
    const filter = raw[position]
    position += 1
    raw.copy(current, 0, position, position + stride)
    position += stride

    for (let i = 0; i < stride; i += 1) {
      const left = i >= channels ? current[i - channels] : 0
      const up = previous[i]
      const upLeft = i >= channels ? previous[i - channels] : 0
      const value = current[i]
      let result
      switch (filter) {
        case 0: result = value; break
        case 1: result = value + left; break
        case 2: result = value + up; break
        case 3: result = value + ((left + up) >> 1); break
        case 4: {
          const p = left + up - upLeft
          const pa = Math.abs(p - left)
          const pb = Math.abs(p - up)
          const pc = Math.abs(p - upLeft)
          const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
          result = value + predictor
          break
        }
        default: throw new Error(`不支持的 PNG 过滤器 ${filter}`)
      }
      current[i] = result & 0xff
    }

    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4
      if (channels === 4) {
        const source = x * 4
        out[target] = current[source]
        out[target + 1] = current[source + 1]
        out[target + 2] = current[source + 2]
        out[target + 3] = current[source + 3]
      } else if (channels === 3) {
        const source = x * 3
        out[target] = current[source]
        out[target + 1] = current[source + 1]
        out[target + 2] = current[source + 2]
        out[target + 3] = 255
      } else if (channels === 2) {
        const grey = current[x * 2]
        out[target] = grey
        out[target + 1] = grey
        out[target + 2] = grey
        out[target + 3] = current[x * 2 + 1]
      } else {
        const grey = current[x]
        out[target] = grey
        out[target + 1] = grey
        out[target + 2] = grey
        out[target + 3] = 255
      }
    }

    current.copy(previous)
  }

  return { width, height, data: out }
}

/**
 * 把带透明通道的 PNG 压到纯色底上，返回新的 PNG buffer。
 * 没有 alpha 通道时原样返回（不重编码，省 CPU）。
 * @param {Buffer} buffer
 * @param {[number, number, number]} [background] 默认白色
 */
export function flattenPng(buffer, background = [255, 255, 255]) {
  if (!hasAlphaChannel(buffer)) return buffer
  const { width, height, data } = decodePng(buffer)
  const [r, g, b] = background
  const out = Buffer.alloc(width * height * 4)
  for (let i = 0; i < width * height; i += 1) {
    const offset = i * 4
    const alpha = data[offset + 3] / 255
    out[offset] = Math.round(data[offset] * alpha + r * (1 - alpha))
    out[offset + 1] = Math.round(data[offset + 1] * alpha + g * (1 - alpha))
    out[offset + 2] = Math.round(data[offset + 2] * alpha + b * (1 - alpha))
    out[offset + 3] = 255
  }
  return encodePng(width, height, out, { alpha: false })
}
