/**
 * 从磁盘上的图片重建历史记录。
 *
 * 历史 JSON 里只存元数据，图片本体在出图目录里。所以哪怕历史被误删/清空，
 * 只要图还在，就能把记录一条条补回来（提示词这类信息找不回来，占位成「(重建)」）。
 *
 * 用法：
 *   ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs                # 扫默认出图目录
 *   ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs D:\pics\out    # 扫指定目录
 *   ELECTRON_RUN_AS_NODE=1 node tools/rebuild-history.mjs --dry          # 只看会补多少条
 */
import { readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { appendHistory, historyPath, loadHistory } from '../src/history.js'
import { loadState } from '../src/settings.js'

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const dirArg = args.find(item => !item.startsWith('--'))

const state = await loadState()
const configured = String(state.outputDir ?? '').trim()
const target = resolve(dirArg ?? (configured || join(process.cwd(), 'images')))
const IMAGE_RE = /\.(png|jpe?g|webp)$/i

const existing = await loadHistory()
const known = new Set(existing.flatMap(item => item.files ?? []))

let entries = []
try {
  entries = (await readdir(target, { withFileTypes: true })).filter(item => item.isFile() && IMAGE_RE.test(item.name))
} catch (error) {
  console.error(`读不到目录 ${target}：${error.message}`)
  process.exit(1)
}

entries.sort((a, b) => a.name.localeCompare(b.name))
let added = 0
for (const entry of entries) {
  const full = join(target, entry.name)
  if (known.has(full)) continue
  const info = await stat(full)
  if (!dry) {
    await appendHistory({
      prompt: '(重建：原提示词已丢失)',
      source: 'rebuild',
      shape: '',
      seconds: 0,
      at: info.mtime.toISOString(),
      files: [full],
    })
  }
  added += 1
}

console.log(
  `${dry ? '[dry] 会补' : '已补'} ${added} 条（目录 ${target}，已有记录 ${existing.length} 条，历史文件 ${historyPath()}）`,
)
