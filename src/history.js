/**
 * 出图历史：面板「历史」页读它，agent 生图也会写进来。
 *
 * 只存元数据（提示词、线路、模型、尺寸、耗时、文件路径），图片本身留在出图
 * 目录里，删记录时可以选择连文件一起删。容量封顶 MAX_ITEMS，超了从尾部丢。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { stateHome } from './settings.js'

const MAX_ITEMS = 300

export function historyPath() {
  return join(stateHome(), 'history.json')
}

export async function loadHistory() {
  try {
    const raw = await readFile(historyPath(), 'utf8')
    const parsed = JSON.parse(raw)
    const items = Array.isArray(parsed?.items) ? parsed.items : []
    return items.filter(item => item && typeof item === 'object' && item.id)
  } catch {
    return []
  }
}

async function saveHistory(items) {
  const target = historyPath()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, JSON.stringify({ items }, null, 2) + '\n', 'utf8')
  return target
}

/** 追加一条记录（新的在最前），返回落盘后的整条记录。 */
export async function appendHistory(entry) {
  const items = await loadHistory()
  const record = { id: entry.id ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ...entry }
  const next = [record, ...items.filter(item => item.id !== record.id)].slice(0, MAX_ITEMS)
  await saveHistory(next)
  return record
}

/** 按 id 删记录，返回被删的那条（找不到返回 undefined）。 */
export async function removeHistory(id) {
  const items = await loadHistory()
  const hit = items.find(item => item.id === id)
  if (!hit) return undefined
  await saveHistory(items.filter(item => item.id !== id))
  return hit
}

/** 改一条记录的字段（提示词、尺寸之类），返回改后的记录；找不到返回 undefined。 */
export async function updateHistory(id, patch) {
  const items = await loadHistory()
  const index = items.findIndex(item => item.id === id)
  if (index < 0) return undefined
  const next = { ...items[index] }
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (key === 'id' || value === undefined) continue
    next[key] = value
  }
  items[index] = next
  await saveHistory(items)
  return next
}

/** 清空历史，返回删掉的条数。 */
export async function clearHistory() {
  const items = await loadHistory()
  await saveHistory([])
  return items.length
}
