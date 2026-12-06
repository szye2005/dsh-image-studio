import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

// 单段最长拆这么多刀；正常路径远不到，纯粹是防着有人拿超长字符串来跑死循环
const MAX_SEGMENT = 400

function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** 绝对路径的根：'D:\\' / '\\\\host\\share\\' / '/'。相对路径返回空串。 */
function rootOf(target) {
  if (/^[a-zA-Z]:/.test(target)) return `${target.slice(0, 2)}\\`
  const unc = /^\\{2}[^\\]+\\[^\\]+/.exec(target)
  if (unc) return `${unc[0]}\\`
  if (target.startsWith('/')) return '/'
  return ''
}

/**
 * Windows 上手打路径最容易漏分隔符：
 *   D:\Users\me\Downloads清新粉蓝系少女.png   ← 少了一个 \
 * 这里从根往下逐段核对，只在「唯一能解释」的位置补分隔符；
 * 有多种拆法就报错，绝不瞎猜一个。
 *
 * 返回 { path, repaired, notes, missing }：missing=true 表示修完之后仍然不存在。
 */
export function repairPath(input) {
  const raw = String(input ?? '').trim()
  const notes = []
  if (!raw || existsSync(raw)) return { path: raw, repaired: false, notes, missing: false }

  const root = rootOf(raw)
  if (!root) return { path: raw, repaired: false, notes, missing: true }

  const segments = raw.slice(root.length).split(/[\\/]+/).filter(Boolean)
  let cursor = root
  let repaired = false

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    const direct = join(cursor, segment)
    if (existsSync(direct)) {
      cursor = direct
      continue
    }

    const splits = []
    if (segment.length <= MAX_SEGMENT) {
      for (let cut = 1; cut < segment.length; cut += 1) {
        const probe = join(cursor, segment.slice(0, cut))
        if (isDirectory(probe) && !splits.some(item => item.probe === probe)) {
          splits.push({ probe, rest: segment.slice(cut) })
        }
      }
    }

    if (splits.length === 1) {
      cursor = splits[0].probe
      repaired = true
      notes.push(`路径里少了一个分隔符，已按「${cursor}」往下找`)
      // 剩下的部分当下一段继续核对（可能还漏一个分隔符）
      segments.splice(index + 1, 0, splits[0].rest)
      continue
    }
    if (splits.length > 1) {
      throw new Error(`路径拆不出唯一解释：${raw}（候选：${splits.map(item => item.probe).join('、')}）`)
    }
    return { path: direct, repaired, notes, missing: true }
  }

  return { path: cursor, repaired, notes, missing: false }
}

function score(needle, name) {
  if (needle === name) return 1000
  if (name.includes(needle) || needle.includes(name)) return 500 - Math.abs(name.length - needle.length)
  let shared = 0
  while (shared < needle.length && shared < name.length && needle[shared] === name[shared]) shared += 1
  return shared >= 3 ? shared : 0
}

/** 文件不存在时，给出同目录下文件名相近的候选（最多 limit 个）。 */
export function nearMatches(target, limit = 5) {
  const dir = dirname(target)
  const name = target.slice(dir.length + 1).toLowerCase()
  if (!name || !isDirectory(dir)) return []
  let entries = []
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  return entries
    .map(entry => ({ entry, value: score(name, entry.toLowerCase()) }))
    .filter(item => item.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, limit)
    .map(item => join(dir, item.entry))
}

/**
 * 读文件前的统一核对：能修就修（补分隔符），修不了就把相近文件名写进错误里。
 * 抛出的错误文案是直接给用户看的——面板和工具都靠它。
 */
export function resolveReadable(input, label = '文件') {
  const { path, notes, missing } = repairPath(input)
  if (missing || !isFile(path)) {
    const near = nearMatches(path)
    throw new Error(
      `${label}读不到：${path}。`
      + (near.length
        ? `同目录下相近的文件：${near.join('、')}`
        : '检查路径写法（分隔符 \\ 有没有漏、文件名是否完整）。'),
    )
  }
  return { path, notes }
}
