// 一次性出图：用真实 settings.json 里的线路画一张，验证面板参数能否原样生效。
// 用法: ELECTRON_RUN_AS_NODE=1 "<DSH exe>" tools/gen-once.mjs
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { generateOpenAI } from '../src/providers.js'

const home = process.env.DSH_HOME || join(homedir(), '.dsh')
const settingsFile = join(home, 'image-studio', 'settings.json')
const settings = JSON.parse(await read(settingsFile))

const provider = settings.providers.find(p => p.id === 'queqiao-gpt')
const apiKey = provider.apiKey || process.env[provider.apiKeyEnv]

const started = Date.now()
const result = await generateOpenAI(provider, {
  apiKey,
  prompt: '一只戴红围巾的柴犬坐在雪地里，扁平插画风，米白背景，居中构图，不要文字',
  model: 'gpt-image-2.6-flare',
  size: '1024x1024',
  quality: 'low',
  n: 1,
}, AbortSignal.timeout(600_000))

const outDir = process.env.GEN_OUT || join(process.cwd(), 'out')
await mkdir(outDir, { recursive: true })
const written = []
for (const [i, item] of result.items.entries()) {
  const ext = (item.mimeType || 'image/png').split('/')[1] || 'png'
  const target = join(outDir, `shiba-panel-${i + 1}.${ext === 'jpeg' ? 'jpg' : ext}`)
  await writeFile(target, Buffer.from(item.base64, 'base64'))
  written.push(target)
}
console.log(JSON.stringify({ written, seconds: ((Date.now() - started) / 1000).toFixed(1), texts: result.texts }, null, 2))

async function read(file) {
  const { readFile } = await import('node:fs/promises')
  return readFile(file, 'utf8')
}
