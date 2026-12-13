/**
 * 「四面板」角色设定图（4-panel character sheet）。
 *
 * 规则来自 KSR《角色四图SKILL.md》（本包 skills/角色四图SKILL.md 存原件）：
 * 角色参考图必须是 2x2 四面板 character sheet，不是单张立绘；冷灰棚拍 #606570、
 * 单一 45° 侧逆光无填充光、左下角故意无脸、面板标签+标题、NOT 清单分类、姿势写心理状态。
 *
 * 插件里只把「能直接写进图的那部分」固定成模板：用户填的文字当角色描述塞进 SUBJECT，
 * 其余布局/棚拍/一致性/AVOID 全部由模板补齐。这样面板里选「四面板」、或者工具带上
 * layout=four-panel，出来的提示词是同一份，行为可复现。
 */

/** 画布规格：single = 一张图；four-panel = 四面板角色设定图。 */
export const FOUR_PANEL = 'four-panel'
export const SINGLE = 'single'

/** 面板里「四面板」选项后面挂的说明，工具描述和面板提示共用一句。 */
export const FOUR_PANEL_NOTE = '四面板 = 角色四面板设定图（2x2：正脸 / 侧脸 / 正面身无脸 / 背面身），按角色四图 SKILL 拼提示词。'

/** 认 command 里可能出现的几种写法（大小写、连字符、中文）。 */
export function normalizeLayout(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (!text) return ''
  if (['four-panel', 'fourpanel', '4-panel', '4panel', '2x2', 'sheet', 'character-sheet', '四面板', '四宫格', '角色设定图', '设定图'].includes(text)) {
    return FOUR_PANEL
  }
  if (['single', 'one', '单张', '单图', '普通', 'normal'].includes(text)) return SINGLE
  return ''
}

/** 四面板必须是方图：2x2 拼在非方图里四格会被压扁。返回 { size, note }。 */
export function fourPanelSize(size, fallback = '1024x1024') {
  const text = String(size ?? '').trim().replace(/×/g, 'x').replace(/\s+/g, '')
  const hit = /^(\d{2,5})x(\d{2,5})$/i.exec(text)
  if (!hit) {
    const base = /^\d{2,5}x\d{2,5}$/i.test(fallback) ? fallback : '1024x1024'
    return { size: base, note: text ? `四面板是 2x2 方图，尺寸「${text}」按 ${base} 出` : '' }
  }
  const width = Number(hit[1])
  const height = Number(hit[2])
  if (width === height) return { size: `${width}x${height}`, note: '' }
  const side = Math.max(768, Math.min(4096, Math.round(Math.min(width, height) / 8) * 8))
  return { size: `${side}x${side}`, note: `四面板是 2x2 方图，尺寸 ${width}x${height} 已改成 ${side}x${side}` }
}

/**
 * 把一段角色描述拼成四面板 character sheet 提示词。
 *
 * 为什么写这么短：同一张四格、同一线路同一模型，2.8 KB 的长模板实测 592 秒（换个中转站还被
 * 上游当成改图请求拒掉，回 missing_reference_image）；压到 1 KB 左右只要 42.6 秒，四格/标签/
 * 棚拍/无脸格/背面一个不少。模板只留 SKILL 的硬要求，形容词能省就省。
 *
 * subject 原样放进 SUBJECT，不翻译、不改写——角色长什么样由用户说了算。
 */
export function composeFourPanelPrompt(subject, options = {}) {
  const text = String(subject ?? '').trim()
  const name = String(options.title ?? '').trim()
  // 单段、无换行、~800 字符：这个长度在中转站上是「快且不被误判」的那档（实测 42.6 秒）。
  const parts = [
    '4-panel character sheet, exact 2x2 grid, four equal quadrants, thin dividers, small uppercase label in each panel.',
    'Top-left FACE FRONT: head-and-shoulders, straight to camera.',
    'Top-right FACE SIDE: 90-degree profile.',
    'Bottom-left BODY FRONT (NO FACE): full body, face blank and featureless.',
    'Bottom-right BACK: full body from behind.',
    `Subject: ${text || '(the character described above)'}.`,
    name ? `Sheet title: ${name}.` : '',
    'Cold grey studio backdrop #606570, single 45-degree side-back rim light, no fill light, cold steel-blue grade, identical exposure in all four panels.',
    'Same face, hair, outfit and colours in every panel.',
    'No single portrait, no 1x4 strip, no 3x3 grid, no environment, no watermark.',
  ]
  return parts.filter(Boolean).join(' ')
}
