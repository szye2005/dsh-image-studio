/**
 * 宽高探测的离线自检：PNG / JPEG / WebP 各造一个最小头，确认读得对、读不出时不瞎猜。
 * 用法：node tools/test-image-size.mjs
 */
import { imageDimensions, sizeText } from '../src/image-size.js'

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures += 1
}

// PNG：签名 + IHDR（宽高在 16 / 20，大端）
const png = Buffer.alloc(33)
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
png.writeUInt32BE(13, 8)
png.write('IHDR', 12, 'ascii')
png.writeUInt32BE(1024, 16)
png.writeUInt32BE(1536, 20)
check('PNG 读出 1024x1536', sizeText(png) === '1024x1536', sizeText(png))

// JPEG：SOI + SOF0（高在 offset+5，宽在 offset+7）
const jpeg = Buffer.alloc(24)
jpeg[0] = 0xff
jpeg[1] = 0xd8
jpeg[2] = 0xff
jpeg[3] = 0xc0
jpeg.writeUInt16BE(0x0011, 4)
jpeg[6] = 0x08
jpeg.writeUInt16BE(600, 7)
jpeg.writeUInt16BE(800, 9)
const jpegDims = imageDimensions(jpeg)
check('JPEG 读出 800x600', jpegDims?.width === 800 && jpegDims?.height === 600, JSON.stringify(jpegDims))

// JPEG：带一个 APP0 段再进 SOF0，别被前面的段带偏
const jpeg2 = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from([0xff, 0xc2, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]),
])
const jpeg2Dims = imageDimensions(jpeg2)
check('JPEG 跳过 APP0 后读 800x600', jpeg2Dims?.width === 800 && jpeg2Dims?.height === 600, JSON.stringify(jpeg2Dims))

// WebP VP8X：宽高各占 3 字节，存的是「值 - 1」
const webp = Buffer.alloc(36)
webp.write('RIFF', 0, 'ascii')
webp.writeUInt32LE(28, 4)
webp.write('WEBP', 8, 'ascii')
webp.write('VP8X', 12, 'ascii')
webp.writeUInt32LE(10, 16)
webp[20] = 0x00
webp.writeUIntLE(1024 - 1, 24, 3)
webp.writeUIntLE(1536 - 1, 27, 3)
check('WebP VP8X 读出 1024x1536', sizeText(webp) === '1024x1536', sizeText(webp))

// 乱七八糟的字节：不猜
check('不认识的格式返回空', sizeText(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24])) === '')
check('空 buffer 不炸', sizeText(undefined) === '' && sizeText(Buffer.alloc(0)) === '')

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exitCode = failures === 0 ? 0 : 1
