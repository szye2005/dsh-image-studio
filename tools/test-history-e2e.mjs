/**
 * 端到端：临时 DSH_HOME（拷真实 settings.json 进来）→ 真画一张 low → 看历史里有没有记上。
 * 会花一次最便宜的生图费用（约 ¥0.05）。SMOKE_SKIP=1 只跑历史读写，不真出图。
 */
import { copyFile, mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const realHome = join(homedir(), '.dsh')
const tempHome = await mkdtemp(join(tmpdir(), 'dsh-image-e2e-'))
process.env.DSH_HOME = tempHome
await mkdir(join(tempHome, 'image-studio'), { recursive: true })
await copyFile(join(realHome, 'image-studio', 'settings.json'), join(tempHome, 'image-studio', 'settings.json'))

const { apply } = await import('../src/index.js')
const registered = new Map()
apply({
  tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } },
  logger: { info() {}, warn(message) { console.log('[warn]', message) } },
  effect(fn) { return fn() },
  on() { return () => {} },
  inject() { return () => {} },
}, {})

const tool = registered.get('image_generate')
const skip = process.env.SMOKE_SKIP === '1'

if (!skip) {
  const started = Date.now()
  const result = await tool.execute({
    prompt: '一只戴红围巾的柴犬坐在雪地里，扁平插画风，米白背景，居中构图，不要文字',
    size: '1024x1024',
    quality: 'low',
    n: 1,
    outPath: join(tempHome, 'images', 'e2e.png'),
  }, { signal: AbortSignal.timeout(600000) })
  console.log('出图完成', ((Date.now() - started) / 1000).toFixed(1) + 's', result.files)
  const info = await stat(result.files[0])
  console.log('文件大小', info.size, 'bytes')
}

const historyPath = join(tempHome, 'image-studio', 'history.json')
const parsed = JSON.parse(await readFile(historyPath, 'utf8'))
const first = parsed.items?.[0]
console.log('历史条数', parsed.items?.length)
console.log('最新一条', JSON.stringify({
  prompt: first?.prompt?.slice(0, 20),
  provider: first?.provider,
  model: first?.model,
  shape: first?.shape,
  seconds: first?.seconds,
  files: first?.files,
  source: first?.source,
  params: first?.params,
}))
if (!first || first.source !== 'tool' || !existsSync(first.files?.[0] ?? '')) {
  console.error('FAIL 历史没记对')
  process.exitCode = 1
} else {
  console.log('OK 历史记录完整')
}
