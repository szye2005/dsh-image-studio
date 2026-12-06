/**
 * 遮罩 / PNG 工具的离线自检：往返编解码、两种遮罩格式、透明底压白、方框裁剪。
 * 用法：node tools/test-mask.mjs
 */
import { buildMaskPng, coverage, normalizeRects } from '../src/mask.js'
import { decodePng, encodePng, flattenPng, hasAlphaChannel, pngColorType } from '../src/png.js'

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures += 1
}

const pixel = (image, x, y) => {
  const offset = (y * image.width + x) * 4
  return [image.data[offset], image.data[offset + 1], image.data[offset + 2], image.data[offset + 3]]
}

/* PNG 往返 */
const width = 4
const height = 3
const rgba = Buffer.alloc(width * height * 4)
for (let i = 0; i < width * height; i += 1) {
  rgba[i * 4] = i * 7 % 256
  rgba[i * 4 + 1] = i * 13 % 256
  rgba[i * 4 + 2] = i * 29 % 256
  rgba[i * 4 + 3] = i * 3 % 256
}
const encoded = encodePng(width, height, rgba)
const decoded = decodePng(encoded)
check('encode → decode 尺寸对得上', decoded.width === width && decoded.height === height, `${decoded.width}x${decoded.height}`)
check('encode → decode 像素一致', decoded.data.equals(rgba))
check('编码结果是 RGBA PNG', pngColorType(encoded) === 6 && hasAlphaChannel(encoded))

/* 遮罩：alpha 模式（透明＝要改） */
const alphaMask = buildMaskPng(100, 80, [{ x: 10, y: 10, w: 30, h: 20 }], 'alpha')
const alphaImage = decodePng(alphaMask)
check('alpha 遮罩尺寸对', alphaImage.width === 100 && alphaImage.height === 80)
check('alpha 遮罩：框内透明', pixel(alphaImage, 20, 15)[3] === 0, JSON.stringify(pixel(alphaImage, 20, 15)))
check('alpha 遮罩：框外不透明', pixel(alphaImage, 60, 60)[3] === 255, JSON.stringify(pixel(alphaImage, 60, 60)))

/* 遮罩：white 模式（白色＝要改） */
const whiteMask = buildMaskPng(100, 80, [{ x: 10, y: 10, w: 30, h: 20 }], 'white')
const whiteImage = decodePng(whiteMask)
check('white 遮罩：框内是白的', JSON.stringify(pixel(whiteImage, 20, 15)) === JSON.stringify([255, 255, 255, 255]))
check('white 遮罩：框外是黑的', JSON.stringify(pixel(whiteImage, 60, 60)) === JSON.stringify([0, 0, 0, 255]))

/* 多个框合并 */
const twoBoxes = decodePng(buildMaskPng(50, 50, [{ x: 0, y: 0, w: 10, h: 10 }, { x: 40, y: 40, w: 10, h: 10 }], 'white'))
check('多个框都算进去', pixel(twoBoxes, 5, 5)[0] === 255 && pixel(twoBoxes, 45, 45)[0] === 255)

/* 方框裁剪 */
const clamped = normalizeRects([
  { x: -10, y: -5, w: 30, h: 20 },
  { x: 90, y: 60, w: 50, h: 50 },
  { x: 10, y: 10, w: 0, h: 10 },
  { x: 'x', y: 1, w: 5, h: 5 },
], 100, 80)
check('负坐标被裁到 0', clamped[0].x === 0 && clamped[0].y === 0, JSON.stringify(clamped[0]))
check('超出边界的框被裁到边界内', clamped[1].x + clamped[1].w === 100 && clamped[1].y + clamped[1].h === 80, JSON.stringify(clamped[1]))
check('空框/非法框被丢掉', clamped.length === 2, String(clamped.length))

check('覆盖率算得对', Math.abs(coverage([{ x: 0, y: 0, w: 50, h: 50 }], 100, 100) - 0.25) < 1e-9)

/* 透明底压白 */
const transparent = Buffer.alloc(2 * 1 * 4)
transparent[0] = 0; transparent[1] = 0; transparent[2] = 0; transparent[3] = 0
transparent[4] = 255; transparent[5] = 0; transparent[6] = 0; transparent[7] = 255
const flat = flattenPng(encodePng(2, 1, transparent))
const flatImage = decodePng(flat)
check('透明像素压成白色', JSON.stringify(pixel(flatImage, 0, 0)) === JSON.stringify([255, 255, 255, 255]), JSON.stringify(pixel(flatImage, 0, 0)))
check('不透明像素保持不变', JSON.stringify(pixel(flatImage, 1, 0)) === JSON.stringify([255, 0, 0, 255]), JSON.stringify(pixel(flatImage, 1, 0)))
check('压平后不再有 alpha 通道', !hasAlphaChannel(flat))

const opaque = encodePng(1, 1, Buffer.from([1, 2, 3, 255]), { alpha: false })
check('没有 alpha 的图原样返回（不重编码）', flattenPng(opaque) === opaque)
check('RGB 图确实没有 alpha 通道', pngColorType(opaque) === 2 && !hasAlphaChannel(opaque))

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exitCode = failures === 0 ? 0 : 1
