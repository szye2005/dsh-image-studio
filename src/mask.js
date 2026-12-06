/**
 * 遮罩（mask）生成：把面板里圈出来的矩形区域变成一张 PNG。
 *
 * 为什么在宿主生成而不是浏览器 canvas：
 *   1. 宿主才知道原图的真实像素（`image-size.js`），遮罩必须和原图同尺寸；
 *   2. 纯 Node + zlib 就能编码 PNG，不用给客户端加依赖，也方便单测。
 *
 * 两种格式，取决于线路：
 *   - `alpha`（OpenAI /images/edits 官方语义：透明处=要改）；
 *   - `white`（黑底白块，很多中转站和 Gemini 都按这个理解）。
 */
import { encodePng } from './png.js'

export { encodePng }

/** 支持的遮罩格式。 */
export const MASK_MODES = ['alpha', 'white']

/**
 * 把矩形裁到图片范围内，丢掉空块。
 * @param {{x: number, y: number, w: number, h: number}[]} rects
 * @returns {{x: number, y: number, w: number, h: number}[]}
 */
export function normalizeRects(rects, width, height) {
  const list = []
  for (const rect of Array.isArray(rects) ? rects : []) {
    const x = Math.max(0, Math.round(Number(rect?.x ?? 0)))
    const y = Math.max(0, Math.round(Number(rect?.y ?? 0)))
    const w = Math.round(Number(rect?.w ?? 0))
    const h = Math.round(Number(rect?.h ?? 0))
    if (!Number.isFinite(x) || !Number.isFinite(y) || w <= 0 || h <= 0) continue
    const x2 = Math.min(width, x + w)
    const y2 = Math.min(height, y + h)
    if (x2 <= x || y2 <= y) continue
    list.push({ x, y, w: x2 - x, h: y2 - y })
  }
  return list
}

/**
 * 造一张遮罩 PNG。
 * @param {number} width 原图宽（像素）
 * @param {number} height 原图高（像素）
 * @param {{x: number, y: number, w: number, h: number}[]} rects 要改的区域
 * @param {'alpha'|'white'} [mode]
 * @returns {Buffer}
 */
export function buildMaskPng(width, height, rects, mode = 'alpha') {
  const safeWidth = Math.max(1, Math.round(Number(width) || 0))
  const safeHeight = Math.max(1, Math.round(Number(height) || 0))
  const format = MASK_MODES.includes(mode) ? mode : 'alpha'
  const areas = normalizeRects(rects, safeWidth, safeHeight)

  const pixels = Buffer.alloc(safeWidth * safeHeight * 4)
  const base = format === 'white' ? 0 : 255
  for (let i = 0; i < safeWidth * safeHeight; i += 1) {
    const offset = i * 4
    pixels[offset] = base
    pixels[offset + 1] = base
    pixels[offset + 2] = base
    pixels[offset + 3] = 255
  }

  for (const area of areas) {
    for (let y = area.y; y < area.y + area.h; y += 1) {
      let offset = (y * safeWidth + area.x) * 4
      for (let x = 0; x < area.w; x += 1) {
        pixels[offset] = 255
        pixels[offset + 1] = 255
        pixels[offset + 2] = 255
        pixels[offset + 3] = format === 'alpha' ? 0 : 255
        offset += 4
      }
    }
  }

  return encodePng(safeWidth, safeHeight, pixels)
}

/** 区域覆盖面积占比，用来给用户/模型一个「改多大一块」的提示。 */
export function coverage(rects, width, height) {
  const areas = normalizeRects(rects, Math.max(1, Number(width) || 1), Math.max(1, Number(height) || 1))
  const total = areas.reduce((sum, area) => sum + area.w * area.h, 0)
  const full = Math.max(1, Number(width) || 1) * Math.max(1, Number(height) || 1)
  return Math.min(1, total / full)
}
