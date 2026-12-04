/**
 * 脱离 DSH 的端到端自检：假 ctx 拿住两个工具，然后用真 key 真的画一张、改一张、跑一次 Nano Banana。
 *
 * 用法（Windows）：
 *   $env:ELECTRON_RUN_AS_NODE=1
 *   $env:DSH_HOME="$env:TEMP\dsh-image-smoke"
 *   $env:QUEQIAO_KEY='sk-...'
 *   & 'C:\...\DeepSeek Harness.exe' tools/smoke.mjs
 *
 * 不想花钱就把 SMOKE_SKIP=1 打开，只跑「线路可见性 + 设置落盘」。
 */
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 自检绝不能碰真实 profile 的设置：没给 DSH_HOME 就自己造一个临时家目录。
if (!process.env.DSH_HOME) {
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-image-smoke-home-'))
}
const { apply } = await import('../src/index.js')

const BASE = process.env.SMOKE_BASE ?? 'https://queqiaoapi.com/v1'

const config = {
  defaultProvider: 'queqiao-gpt',
  outputDir: '',
  providers: [
    {
      id: 'queqiao-gpt',
      label: 'smoke openai',
      kind: 'openai-images',
      baseUrl: BASE,
      apiKeyEnv: 'QUEQIAO_KEY',
      defaultModel: 'gpt-image-2.6-flare',
      defaultSize: '1024x1024',
      defaultQuality: 'low',
    },
    {
      id: 'queqiao-gemini',
      label: 'smoke gemini',
      kind: 'gemini-image',
      mode: 'native',
      baseUrl: BASE,
      apiKeyEnv: 'QUEQIAO_KEY',
      defaultModel: 'gemini-3-pro-image',
      defaultImageSize: '1K',
    },
  ],
}

const registered = new Map()
const fakeCtx = {
  tools: {
    register(tool) {
      registered.set(tool.name, tool)
      return () => registered.delete(tool.name)
    },
  },
  logger: { info: message => console.log('[ctx]', message), warn: message => console.log('[warn]', message) },
  on() { return () => {} },
}

function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) process.exitCode = 1
}

const exec = { signal: undefined }

apply(fakeCtx, config)
check('注册了两个工具', registered.size === 2, [...registered.keys()].join(', '))

const configTool = registered.get('image_config')
const genTool = registered.get('image_generate')

const shown = await configTool.execute({ action: 'show' }, exec)
check('show 输出带线路表', /queqiao-gpt/.test(shown.text) && /设置文件/.test(shown.text))
console.log(shown.text)

const set = await configTool.execute({ action: 'set', provider: 'queqiao-gpt', defaultQuality: 'low', outputDir: 'smoke-out' }, exec)
check('set 写盘成功', /已更新/.test(set.text))

const tested = await configTool.execute({ action: 'test', provider: 'queqiao-gpt' }, exec)
check('test 连通', /OK/.test(tested.text), tested.text.replace(/\n/g, ' | ').slice(0, 300))

if (process.env.SMOKE_SKIP === '1') {
  console.log('SMOKE_SKIP=1：跳过真实出图')
} else {
  const gen = await genTool.execute({
    prompt: '一只柴犬坐在雪地里，扁平插画，米白背景',
    quality: 'low',
    size: '1024x1024',
  }, exec)
  const file = gen.files[0]
  const bytes = await readFile(file)
  check('文生图落盘', bytes.length > 20000, `${file} ${bytes.length}B ${gen.seconds}s`)

  const edit = await genTool.execute({
    prompt: '背景换成夜空烟花，柴犬和围巾不要变',
    referenceImages: [file],
    quality: 'low',
  }, exec)
  const edited = await readFile(edit.files[0])
  check('改图落盘', edited.length > 20000, `${edit.files[0]} ${edited.length}B ${edit.seconds}s`)

  const gem = await genTool.execute({
    provider: 'queqiao-gemini',
    prompt: '一只橘猫趴在窗台上晒太阳，水彩风，图里写「午睡」两个字',
    aspectRatio: '1:1',
    imageSize: '1K',
  }, exec)
  const gemBytes = await readFile(gem.files[0])
  check('Nano Banana 落盘', gemBytes.length > 20000, `${gem.files[0]} ${gemBytes.length}B ${gem.seconds}s`)

  const manifest = { base: BASE, at: new Date().toISOString(), files: [...gen.files, ...edit.files, ...gem.files] }
  const dir = await mkdtemp(join(tmpdir(), 'image-smoke-'))
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  console.log('manifest:', join(dir, 'manifest.json'))
}
