/**
 * 从图片字节里读真实宽高（PNG / JPEG / WebP）。
 *
 * 为什么需要：中转站不一定按你要的 size 出图（实测有的线路无论传什么都回
 * 1024x1536），历史里若只记「请求的尺寸」就会显得放大成功了。写盘后量一下真图，
 * 才说得清到底给了多大。
 */

/** @returns {{width: number, height: number, format: string} | undefined} */
export function imageDimensions(buffer) {
  if (!buffer || buffer.length < 24) return undefined

  // PNG：8 字节签名 + IHDR，宽高是大端 32 位（偏移 16 / 20）
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.toString('ascii', 12, 16) !== 'IHDR') return undefined
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), format: 'png' }
  }

  // JPEG：扫段找 SOFn（排除 C4/C8/CC）
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue }
      const marker = buffer[offset + 1]
      if (marker === 0xff) { offset += 1; continue }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue }
      const length = buffer.readUInt16BE(offset + 2)
      if (length < 2) return undefined
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof) {
        return {
          width: buffer.readUInt16BE(offset + 7),
          height: buffer.readUInt16BE(offset + 5),
          format: 'jpeg',
        }
      }
      offset += 2 + length
    }
    return undefined
  }

  // WebP：RIFF....WEBP + VP8X / VP8 / VP8L
  if (buffer.length >= 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16)
    if (chunk === 'VP8X') {
      return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3), format: 'webp' }
    }
    if (chunk === 'VP8 ') {
      return {
        width: buffer.readUInt16LE(26) & 0x3fff,
        height: buffer.readUInt16LE(28) & 0x3fff,
        format: 'webp',
      }
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, format: 'webp' }
    }
  }

  return undefined
}

/** 宽高拼成 "1024x1536"，读不出来就返回空串。 */
export function sizeText(buffer) {
  const dims = imageDimensions(buffer)
  return dims ? `${dims.width}x${dims.height}` : ''
}
