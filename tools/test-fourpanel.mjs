/**
 * 「四面板」角色设定图的离线自检（不联网、不出图）：
 *   - 认不认得出面板和工具传过来的几种写法
 *   - 非方图会不会被改成方图（2x2 拼进非方图会被压扁）
 *   - 拼出来的提示词是否带上 SKILL 的硬要求（四面板布局 / 冷灰棚拍 / 45° 侧逆光无填充 / 左下面无脸 / 否掉单张）
 *   - 用户写的角色描述是否原样塞进去，不翻译不改写
 *   - **模板必须短、且不含会被中转站误判成「改图」的说法**：2.8 KB 长模板实测 592 秒，
 *     含「attitude / signature prop / edited」这类措辞时甚至会被上游按图生图拒掉；精简后 23 秒。
 * 用法：node tools/test-fourpanel.mjs
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { FOUR_PANEL, composeFourPanelPrompt, fourPanelSize, normalizeLayout } from '../src/fourpanel.js'

const here = dirname(fileURLToPath(import.meta.url))
let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures += 1
}

/* ---------------- 认写法 ---------------- */
for (const value of ['four-panel', 'four_panel', 'FOUR-PANEL', 'fourpanel', '4-panel', '2x2', 'sheet', 'character-sheet', '四面板', '四宫格', '角色设定图']) {
  check(`认得出 ${value}`, normalizeLayout(value) === FOUR_PANEL, String(normalizeLayout(value)))
}
for (const value of ['', undefined, null, 'single', '单张', '普通', 'banana']) {
  check(`不误判 ${String(value)}`, normalizeLayout(value) !== FOUR_PANEL, String(normalizeLayout(value)))
}
check('single 归一成 single', normalizeLayout('单张') === 'single', normalizeLayout('单张'))

/* ---------------- 方图 ---------------- */
const square = fourPanelSize('1024x1024')
check('方图原样保留', square.size === '1024x1024' && square.note === '', JSON.stringify(square))
const landscape = fourPanelSize('1536x1024')
check('宽图改成方图', landscape.size === '1024x1024', landscape.size)
check('改尺寸会说明原因', /1536x1024/.test(landscape.note) && /1024x1024/.test(landscape.note), landscape.note)
const tall = fourPanelSize('1024x1536')
check('高图改成方图', tall.size === '1024x1024', tall.size)
check('auto 退回方图并说明', fourPanelSize('auto').size === '1024x1024' && fourPanelSize('auto').note.length > 0, fourPanelSize('auto').note)
check('2048x1152 改成 1152x1152 附近的方图', /^(\d+)x\1$/.test(fourPanelSize('2048x1152').size), fourPanelSize('2048x1152').size)

/* ---------------- 提示词内容 ---------------- */
const subject = '灰烬教团的斥候，三十岁上下，瘦高，左颊一道旧疤，灰褐色粗麻斗篷，背一支弩'
const prompt = composeFourPanelPrompt(subject)

check('角色描述原样进 Subject', prompt.includes(`Subject: ${subject}`), prompt.slice(0, 80))
check('四面板布局：正脸', /Top-left FACE FRONT/.test(prompt))
check('四面板布局：侧脸', /Top-right FACE SIDE/.test(prompt))
check('四面板布局：正面身刻意无脸', /Bottom-left BODY FRONT \(NO FACE\)/.test(prompt))
check('四面板布局：背面身', /Bottom-right BACK/.test(prompt))
check('2x2 网格写死', /exact 2x2 grid/.test(prompt) && /four equal quadrants/.test(prompt))
check('冷灰棚拍色 #606570', prompt.includes('#606570'))
check('单一 45° 侧逆光', /45-degree side-back rim light/.test(prompt))
check('无填充光', /no fill light/.test(prompt))
check('面板标签齐全', ['FACE FRONT', 'FACE SIDE', 'BODY FRONT (NO FACE)', 'BACK'].every(label => prompt.includes(label)))
check('一致性要求（同一张脸/服装/配色）', /Same face, hair, outfit and colours in every panel/.test(prompt))
check('否掉单张立绘 / 1x4 / 3x3', /No single portrait/.test(prompt) && /no 1x4 strip/.test(prompt) && /no 3x3 grid/.test(prompt))
check('不写标题时不带 Sheet title', !/Sheet title/.test(prompt))
check('可换标题', composeFourPanelPrompt(subject, { title: '斥候·灰狼' }).includes('Sheet title: 斥候·灰狼.'))

// 回归：这些说法会让中转站把文生图当改图（missing_reference_image），永远别再写进模板。
for (const banned of ['attitude', 'signature prop', 'edited', 'reference image', 'AVOID', 'CONSISTENCY']) {
  check(`模板不含会误判成改图的措辞：${banned}`, !new RegExp(banned, 'i').test(prompt))
}

const again = composeFourPanelPrompt(subject)
check('同一输入拼出来完全一致（可复现）', again === prompt)

const empty = composeFourPanelPrompt('')
check('空描述也不炸，仍给完整模板', empty.length > 400 && /FACE FRONT/.test(empty), String(empty.length))

// 慢/被拒的教训：模板必须短。2.8 KB 那版 592 秒，656 字符这版 23 秒。
check('提示词保持精简（≤ 900 字符）', prompt.length <= 900, String(prompt.length))
check('精简后比旧版短四分之三以上', prompt.length < 900 && prompt.length > 450, String(prompt.length))

/* ---------------- 插件接线（源码层） ---------------- */
const indexSource = await readFile(join(here, '..', 'src', 'index.js'), 'utf8')
check('出图主流程认 layout', /normalizeLayout\(params\.layout\)/.test(indexSource))
check('四面板时改方图', /fourPanelSize\(outSize/.test(indexSource))
check('四面板时改用补好的提示词', /promptText = composeFourPanelPrompt/.test(indexSource))
check('真正发出去的 prompt 是补好的那段', /prompt: promptText/.test(indexSource))
check('工具暴露出 layout 参数', /name: 'image_generate'/.test(indexSource) && /enum: \['single', 'four-panel'\]/.test(indexSource))
check('面板能预览拼好的提示词', /action === 'prompt-preview'/.test(indexSource))

const clientSource = await readFile(join(here, '..', 'client.js'), 'utf8')
check('面板有「画面」选项', /LAYOUTS\.map/.test(clientSource) && /FOUR_PANEL = 'four-panel'/.test(clientSource))
check('面板出图带上 layout', /body\.layout = FOUR_PANEL/.test(clientSource))
check('复用历史时带回 layout', /layout: params\.layout === FOUR_PANEL/.test(clientSource))

const skillFile = await readFile(join(here, '..', 'skills', '角色四图SKILL.md'), 'utf8')
check('SKILL 原件在包里', skillFile.includes('4面板character sheet') && skillFile.includes('#606570'))

if (failures > 0) {
  console.error(`\n${failures} 项没通过`)
  process.exit(1)
}
console.log('\n四面板自检全部通过')
