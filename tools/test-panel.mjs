/**
 * 面板接口的离线自检：不起 DSH、不花 token，只把 webServer 换成假货，
 * 然后按浏览器的方式请求 /config、/config(POST)、/file，检查返回值。
 *
 * 用法：ELECTRON_RUN_AS_NODE=1 node tools/test-panel.mjs
 */
import { Readable } from 'node:stream'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'dsh-image-panel-'))
process.env.QUEQIAO_KEY = 'sk-panel-test'

const { apply } = await import('../src/index.js')
const { openaiRoots } = await import('../src/providers.js')

const routes = new Map()
const registered = new Map()
const ctx = {
  tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name) } },
  webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  logger: { info() {}, warn(message) { console.log('[warn]', message) } },
  effect(fn) { const dispose = fn(); return dispose },
  on() { return () => {} },
}

apply(ctx, {
  defaultProvider: 'queqiao-gpt',
  providers: [
    { id: 'queqiao-gpt', label: 'GPT', kind: 'openai-images', baseUrl: 'https://queqiaoapi.com/v1', defaultModel: 'gpt-image-2.6-flare' },
  ],
})

function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) process.exitCode = 1
}

const route = routes.get('/_dsh-image-studio')
check('路由挂上 /_dsh-image-studio', Boolean(route), route ? route.kind : 'missing')

async function call(method, path, body) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  req.method = method
  req.url = path
  req.socket = { remoteAddress: '127.0.0.1' }
  const out = { status: 0, headers: {}, body: '' }
  const res = {
    writeHead(status, headers) { out.status = status; out.headers = headers },
    end(chunk) { if (chunk) out.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk },
  }
  await route.handler(req, res)
  return out
}

const config = await call('GET', '/_dsh-image-studio/config')
const payload = JSON.parse(config.body)
check('GET /config 200 且有线路', config.status === 200 && payload.providers?.length === 1, JSON.stringify(payload.providers?.[0]?.id))
check('key 已脱敏', payload.providers?.[0]?.hasKey === true && !config.body.includes('sk-panel-test'))

const saved = await call('POST', '/_dsh-image-studio/config', { provider: 'queqiao-gpt', baseUrl: 'https://relay.example/v1' })
const savedBody = JSON.parse(saved.body)
check('POST /config 改 baseUrl 生效', saved.status === 200 && savedBody.providers?.[0]?.baseUrl === 'https://relay.example/v1')

const forged = await call('POST', '/_dsh-image-studio/config', { provider: 'queqiao-gpt', apiKey: 'sk-new-key-abcdefghijklmnop' })
check('POST /config 换 key', forged.status === 200 && JSON.parse(forged.body).providers[0].keyHint.includes('sk-new'))

const remote = await (async () => {
  const req = Readable.from([])
  req.method = 'GET'
  req.url = '/_dsh-image-studio/config'
  req.socket = { remoteAddress: '10.0.0.8' }
  const out = { status: 0, body: '' }
  await route.handler(req, {
    writeHead(status) { out.status = status },
    end(chunk) { if (chunk) out.body += chunk },
  })
  return out
})()
check('外网地址访问被拒', remote.status === 403, String(remote.status))

const missing = await call('GET', '/_dsh-image-studio/nope')
check('未知接口 404', missing.status === 404)

const revealNoPath = await call('POST', '/_dsh-image-studio/reveal', {})
check('reveal 缺 path 400', revealNoPath.status === 400, String(revealNoPath.status))
const revealGone = await call('POST', '/_dsh-image-studio/reveal', { path: 'D:\\不存在\\没有这个文件.png' })
check('reveal 文件不存在 404（不会去拉 explorer）', revealGone.status === 404 && revealGone.body.includes('文件不存在'), String(revealGone.status))

/* ---------------- 线路增删 ---------------- */
const added = await call('POST', '/_dsh-image-studio/config', {
  provider: 'my-relay',
  label: '自己的中转站',
  baseUrl: 'https://my.relay/v1',
  apiKey: 'sk-mine-1234567890',
  defaultModel: 'gpt-image-2.6-flare',
  kind: 'openai-images',
})
const addedBody = JSON.parse(added.body)
check('新增自定义线路', added.status === 200 && addedBody.providers.some(item => item.id === 'my-relay'), addedBody.providers?.map(item => item.id).join(','))

const removed = await call('POST', '/_dsh-image-studio/config', { op: 'delete-provider', provider: 'my-relay' })
check('删除线路', removed.status === 200 && !JSON.parse(removed.body).providers.some(item => item.id === 'my-relay'))

const noSuch = await call('POST', '/_dsh-image-studio/config', { op: 'delete-provider', provider: 'ghost' })
check('删不存在的线路报错', noSuch.status === 500, String(noSuch.status))

/* ---------------- 获取模型 ---------------- */
const noBase = await call('POST', '/_dsh-image-studio/models', { apiKey: 'sk-x' })
check('获取模型缺 baseUrl 报错', noBase.status === 400, String(noBase.status))

const originalFetch = globalThis.fetch
// 本地起两个假中转站：relayA 正常，relayB 的 /v1/models 故意 404（拿来验回退）
const { createServer } = await import('node:http')
const MODELS = JSON.stringify({
  data: [{ id: 'gpt-4o' }, { id: 'gpt-image-2.6-flare' }, { id: 'gemini-3-pro-image' }, { id: 'text-embedding-3' }],
})
const okRelay = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(MODELS)
})
const hits = []
const v1BrokenRelay = createServer((req, res) => {
  hits.push(req.url)
  if (req.url.startsWith('/v1/models')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"error":"Not Found"}')
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(MODELS)
})
await new Promise(done => okRelay.listen(0, '127.0.0.1', done))
await new Promise(done => v1BrokenRelay.listen(0, '127.0.0.1', done))
const okBase = `http://127.0.0.1:${okRelay.address().port}`
const brokenBase = `http://127.0.0.1:${v1BrokenRelay.address().port}`

const modelsRes = await call('POST', '/_dsh-image-studio/models', { baseUrl: `${okBase}/v1`, apiKey: 'sk-x' })
const modelsBody = JSON.parse(modelsRes.body)
check('获取模型能拉清单', modelsRes.status === 200 && modelsBody.count === 4, `count=${modelsBody.count}`)
check('生图模型排前面', modelsBody.models?.[0]?.imageish === true && modelsBody.models?.length === 4, modelsBody.models?.map(item => item.name).join(','))

/* ---------------- baseUrl 不带 /v1 也要能用 ---------------- */
check('baseUrl 不带 /v1 会补上', openaiRoots('https://host')[0] === 'https://host/v1', JSON.stringify(openaiRoots('https://host')))
check('baseUrl 带 /v1 原样用', openaiRoots('https://host/v1/')[0] === 'https://host/v1', JSON.stringify(openaiRoots('https://host/v1/')))
check('自定义前缀不重复拼', openaiRoots('https://host/openai/v1')[0] === 'https://host/openai/v1', JSON.stringify(openaiRoots('https://host/openai/v1')))
check('不带 /v1 时保留原样兜底', openaiRoots('https://host')[1] === 'https://host', JSON.stringify(openaiRoots('https://host')))

const retried = await call('POST', '/_dsh-image-studio/models', { baseUrl: brokenBase, apiKey: 'sk-x' })
const triedAfter = hits.slice()
okRelay.close()
v1BrokenRelay.close()
check(
  '不带 /v1 的 baseUrl 会自动回退重试',
  retried.status === 200 && triedAfter[0] === '/v1/models' && triedAfter[1] === '/models',
  triedAfter.join(' → '),
)
check('真实 HTTP 直连不走代理', originalFetch === globalThis.fetch, 'fetch 没被替换')

/* ---------------- 代理：线路填了 proxy 走代理，没填还是直连 ---------------- */
const { requestBuffer } = await import('../src/transport.js')
const proxyHits = []
const fakeProxy = createServer((req, res) => {
  proxyHits.push({ url: req.url, auth: req.headers['proxy-authorization'] ?? '' })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(MODELS)
})
fakeProxy.on('connect', (req, socket) => {
  proxyHits.push({ url: `CONNECT ${req.url}` })
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  // 假代理不真转发：掐掉 socket，让后面的 TLS 握手必然失败——但 CONNECT 本身已证明换了路
  socket.destroy()
})
await new Promise(done => fakeProxy.listen(0, '127.0.0.1', done))
const proxyBase = `http://127.0.0.1:${fakeProxy.address().port}`

// 直连必死的端口：走假代理能通，就证明请求真的换了路
const deadRelay = createServer()
await new Promise(done => deadRelay.listen(0, '127.0.0.1', done))
const deadPort = deadRelay.address().port
deadRelay.close()

const viaProxy = await call('POST', '/_dsh-image-studio/models', {
  baseUrl: `http://127.0.0.1:${deadPort}/v1`,
  apiKey: 'sk-x',
  proxy: proxyBase,
})
check('填了 proxy：直连必死的地址也能靠代理拉到模型', viaProxy.status === 200 && JSON.parse(viaProxy.body).count === 4, String(viaProxy.status))
check('代理收到的是绝对 URL（http 转发格式）',
  proxyHits.some(hit => hit.url === `http://127.0.0.1:${deadPort}/v1/models`),
  proxyHits.map(hit => hit.url).join(','))

await requestBuffer(`http://127.0.0.1:${deadPort}/x`, { proxy: `http://user:pass@127.0.0.1:${fakeProxy.address().port}` })
check('代理带账号密码时发 Proxy-Authorization',
  proxyHits.at(-1)?.auth === 'Basic ' + Buffer.from('user:pass').toString('base64'),
  proxyHits.at(-1)?.auth)

proxyHits.length = 0
let tunnelError = ''
try {
  await requestBuffer('https://example.invalid/v1/models', { proxy: proxyBase, timeoutMs: 5000 })
} catch (error) {
  tunnelError = String(error?.message ?? error)
}
check('https 目标先让代理开 CONNECT 隧道',
  proxyHits.some(hit => hit.url === 'CONNECT example.invalid:443'),
  proxyHits.map(hit => hit.url).join(','))
check('隧道后走的是 TLS 而不是本地 DNS（假代理掐 socket 后报 TLS/断连，不是 ENOTFOUND）',
  tunnelError !== '' && !/ENOTFOUND|getaddrinfo/i.test(tunnelError),
  tunnelError.slice(0, 70))

let socksError = ''
try {
  await requestBuffer('https://example.invalid/', { proxy: 'socks5://127.0.0.1:1080' })
} catch (error) {
  socksError = String(error?.message ?? error)
}
check('socks5 代理给明确提示（只认 http/https）', socksError.includes('socks'), socksError.slice(0, 60))

const setProxy = await call('POST', '/_dsh-image-studio/config', { provider: 'queqiao-gpt', proxy: 'http://127.0.0.1:9999' })
check('proxy 能存进线路',
  setProxy.status === 200 && JSON.parse(setProxy.body).providers?.find(item => item.id === 'queqiao-gpt')?.proxy === 'http://127.0.0.1:9999',
  String(setProxy.status))
const clearProxy = await call('POST', '/_dsh-image-studio/config', { provider: 'queqiao-gpt', proxy: '' })
check('proxy 留空＝清掉代理换回直连',
  clearProxy.status === 200 && JSON.parse(clearProxy.body).providers?.find(item => item.id === 'queqiao-gpt')?.proxy === '',
  String(clearProxy.status))
fakeProxy.close()

/* ---------------- 历史记录 ---------------- */
const empty = await call('GET', '/_dsh-image-studio/history')
check('GET /history 初始为空', empty.status === 200 && JSON.parse(empty.body).items.length === 0)

const { appendHistory } = await import('../src/history.js')
const record = await appendHistory({
  prompt: '测试用柴犬',
  provider: 'queqiao-gpt',
  model: 'gpt-image-2.6-flare',
  shape: '1024x1024 / quality=low',
  seconds: 12.3,
  files: [join(process.env.DSH_HOME, 'fake.png')],
})
const listed = await call('GET', '/_dsh-image-studio/history')
check('历史写入后可读', listed.status === 200 && JSON.parse(listed.body).items[0]?.id === record.id)

const deleted = await call('POST', '/_dsh-image-studio/history', { id: record.id })
check('历史可删', deleted.status === 200 && JSON.parse(deleted.body).items.length === 0)

const edited = await appendHistory({ prompt: '原来的提示词', files: [] })
const editRes = await call('POST', '/_dsh-image-studio/history', { op: 'edit', id: edited.id, prompt: '改过的提示词' })
const editBody = JSON.parse(editRes.body)
check('历史可改提示词', editRes.status === 200 && editBody.items?.[0]?.prompt === '改过的提示词', String(editBody.items?.[0]?.prompt))

// 回归：忘了带 op 的改提示词请求，绝不能被当成删记录
const legacy = await appendHistory({ prompt: '老客户端写法', files: [] })
const beforeLegacy = JSON.parse((await call('GET', '/_dsh-image-studio/history')).body).items.length
const legacyEdit = await call('POST', '/_dsh-image-studio/history', { id: legacy.id, prompt: '只给 id + prompt' })
const legacyBody = JSON.parse(legacyEdit.body)
check(
  '不带 op 的改提示词不会删记录',
  legacyEdit.status === 200
    && legacyBody.items?.length === beforeLegacy
    && legacyBody.items?.find(item => item.id === legacy.id)?.prompt === '只给 id + prompt',
  `改前=${beforeLegacy} 改后=${legacyBody.items?.length}`,
)
await call('POST', '/_dsh-image-studio/history', { op: 'clear' })

const { writeFile } = await import('node:fs/promises')
const doomed = join(process.env.DSH_HOME, 'doomed.png')
await writeFile(doomed, 'x')
const withFile = await appendHistory({ prompt: '要连图一起删', files: [doomed] })
const purge = await call('POST', '/_dsh-image-studio/history', { id: withFile.id, withFile: true })
const purgeBody = JSON.parse(purge.body)
const { existsSync } = await import('node:fs')
check('删记录+图会删文件', purge.status === 200 && purgeBody.removedFiles === 1 && !existsSync(doomed), `removedFiles=${purgeBody.removedFiles}`)

await call('POST', '/_dsh-image-studio/history', { op: 'clear' })

await appendHistory({ prompt: 'a', files: [] })
await appendHistory({ prompt: 'b', files: [] })
const cleared = await call('POST', '/_dsh-image-studio/history', { op: 'clear' })
check('历史可清空', cleared.status === 200 && JSON.parse(cleared.body).cleared === 2)

/* ---------------- 自定义尺寸校验 ---------------- */
const { listModels: _unused } = await import('../src/providers.js')
const gen = registered.get('image_generate')
let badSize = ''
try {
  await gen.execute({ prompt: 'x', size: '不是尺寸' }, { signal: AbortSignal.timeout(1000) })
} catch (error) {
  badSize = String(error?.message ?? error)
}
check('非法尺寸被拦下', badSize.includes('尺寸格式不对'), badSize.slice(0, 40))

/* ---------------- 默认模型写成一串时，出图取第一个 ---------------- */
const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg=='
const seen = []
const genRelay = createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    seen.push({ url: req.url, body: raw })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: PNG_1PX }] }))
  })
})
await new Promise(done => genRelay.listen(0, '127.0.0.1', done))
const genBase = `http://127.0.0.1:${genRelay.address().port}`

// 把线路配成「默认模型是逗号串」，baseUrl 指向本地假中转站
const tuned = await call('POST', '/_dsh-image-studio/config', {
  provider: 'queqiao-gpt',
  baseUrl: genBase,
  apiKey: 'sk-local-test',
  defaultModel: 'gpt-image-2, gpt-image-2.6-flare',
  // 出图落盘也放临时家里，别往用户工作区的 images/ 里丢测试图
  outputDir: join(process.env.DSH_HOME, 'out'),
})
check('可以保存多模型默认串', tuned.status === 200, String(tuned.status))

const generated = await call('POST', '/_dsh-image-studio/generate', {
  provider: 'queqiao-gpt',
  prompt: '本地假中转站出图',
  size: '1024x1024',
  quality: 'low',
})
const sendModel = (() => {
  const entry = seen.find(item => item.url.includes('/images/generations'))
  if (!entry) return ''
  try {
    return JSON.parse(entry.body).model ?? ''
  } catch {
    return ''
  }
})()
check('多模型默认串只发第一个模型', sendModel === 'gpt-image-2', `实际发送 model=${sendModel || '(空)'}`)
check('出图请求真的打到 generation 接口', Boolean(seen.find(item => item.url.includes('/images/generations'))), seen.map(item => item.url).join(','))
check('出图成功并落盘', generated.status === 200 && JSON.parse(generated.body).ok === true, String(generated.status))

/* ---------------- 慢线路：async 任务 + 轮询（旧版这里是挂住浏览器连接 → Failed to fetch） ---------------- */
const jobStarted = await call('POST', '/_dsh-image-studio/generate', {
  provider: 'queqiao-gpt',
  prompt: '异步出图',
  size: '1024x1024',
  quality: 'low',
  async: true,
})
const jobStartedBody = JSON.parse(jobStarted.body)
check('async 立刻回 job id', jobStarted.status === 200 && jobStartedBody.async === true && Boolean(jobStartedBody.id), jobStarted.body.slice(0, 90))

let jobStatus = {}
for (let attempt = 0; attempt < 200; attempt += 1) {
  const status = await call('GET', `/_dsh-image-studio/generate-status?id=${encodeURIComponent(jobStartedBody.id)}`)
  jobStatus = JSON.parse(status.body)
  if (jobStatus.state !== 'running') break
  await new Promise(resolve => setTimeout(resolve, 25))
}
check('async 任务能查到 done 和结果', jobStatus.state === 'done' && (jobStatus.result?.files ?? []).length > 0, JSON.stringify(jobStatus).slice(0, 120))
check('async 结果和同步结果同构',
  Boolean(jobStatus.result?.ok && jobStatus.result?.provider && jobStatus.result?.shape && typeof jobStatus.result?.seconds === 'number'),
  Object.keys(jobStatus.result ?? {}).join(','))

const missingJob = await call('GET', '/_dsh-image-studio/generate-status?id=job-nope')
check('查不存在的任务回 404 且给提示', missingJob.status === 404 && /重新点生成/.test(missingJob.body), String(missingJob.status))

/* ---------------- 输出格式：默认 jpeg，但后缀永远跟真实字节 ---------------- */
const genBody = JSON.parse(generated.body)
const genSent = (() => {
  const entry = seen.find(item => item.url.includes('/images/generations'))
  try {
    return JSON.parse(entry.body)
  } catch {
    return {}
  }
})()
check('不传格式就请求 jpeg（body 带 output_format=jpeg）', genSent.output_format === 'jpeg', JSON.stringify(genSent).slice(0, 140))
check('线路嘴上答应 jpeg、回的却是 PNG 字节 → 老老实实存成 .png',
  String(genBody.files?.[0] ?? '').endsWith('.png'), String(genBody.files?.[0]))
check('并且把「线路不认 output_format」讲给用户',
  (genBody.texts ?? []).some(text => text.includes('output_format')), JSON.stringify(genBody.texts))
check('历史里记真实格式 + 用户原本要什么',
  genBody.record?.params?.outputFormat === 'png' && genBody.record?.params?.requestedOutputFormat === 'jpeg',
  JSON.stringify({ got: genBody.record?.params?.outputFormat, want: genBody.record?.params?.requestedOutputFormat }))

const pngGen = await call('POST', '/_dsh-image-studio/generate', { provider: 'queqiao-gpt', prompt: '明确要 png', outputFormat: 'png', quality: 'low' })
const pngBody = JSON.parse(pngGen.body)
check('明确要 png 就存 .png', pngBody.ok === true && String(pngBody.files?.[0] ?? '').endsWith('.png'), String(pngBody.files?.[0]))
check('明确要 png 时不多嘴', !(pngBody.texts ?? []).some(text => text.includes('output_format')), JSON.stringify(pngBody.texts))

const badFormat = await call('POST', '/_dsh-image-studio/generate', { provider: 'queqiao-gpt', prompt: '格式乱写', outputFormat: 'tiff' })
check('格式写错直接报错，不静默改成 jpeg',
  String(JSON.parse(badFormat.body)?.error ?? '').includes('只认 png / jpeg / webp'),
  String(JSON.parse(badFormat.body)?.error ?? '').slice(0, 50))
genRelay.close()

/* ---------------- 参考图路径：漏分隔符要能修，修不了要给候选 ---------------- */
const { mkdir: makeDirs } = await import('node:fs/promises')
const shotDir = join(process.env.DSH_HOME, 'Downloads')
await makeDirs(shotDir, { recursive: true })
const shotFile = join(shotDir, '清新粉蓝系少女棚拍全身肖像.png')
await writeFile(shotFile, Buffer.from(PNG_1PX, 'base64'))
// 用户手打最容易犯的错：目录和文件名之间漏了一个 \
const typoPath = shotDir + shotFile.slice(shotDir.length + 1)

const statFixed = await call('GET', `/_dsh-image-studio/stat?p=${encodeURIComponent(typoPath)}`)
const fixedBody = JSON.parse(statFixed.body)
check('/stat 漏分隔符能修好',
  statFixed.status === 200 && fixedBody.exists === true && fixedBody.repaired === true && fixedBody.path === shotFile,
  fixedBody.path)

const statNear = await call('GET', `/_dsh-image-studio/stat?p=${encodeURIComponent(join(shotDir, '清新粉蓝系少女.png'))}`)
const nearBody = JSON.parse(statNear.body)
check('/stat 文件名不对时给同目录候选',
  statNear.status === 200 && nearBody.exists === false && (nearBody.candidates ?? []).includes(shotFile),
  JSON.stringify(nearBody.candidates))

const editSeen = []
const editRelay = createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    editSeen.push({ url: req.url, bytes: Buffer.concat(chunks) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ b64_json: PNG_1PX }] }))
  })
})
await new Promise(done => editRelay.listen(0, '127.0.0.1', done))
await call('POST', '/_dsh-image-studio/config', { provider: 'queqiao-gpt', baseUrl: `http://127.0.0.1:${editRelay.address().port}` })

const fixedGen = await call('POST', '/_dsh-image-studio/generate', {
  provider: 'queqiao-gpt',
  prompt: '漏了分隔符的参考图也要能改图',
  referenceImages: [typoPath],
  quality: 'low',
})
const fixedGenBody = JSON.parse(fixedGen.body)
const editCall = editSeen.find(item => item.url.includes('/images/edits'))
check('出图时参考图漏分隔符会自动修好',
  fixedGen.status === 200 && fixedGenBody.ok === true && Boolean(editCall),
  `status=${fixedGen.status} 打到=${editCall ? '/images/edits' : '(没打到)'}`)
check('修路径的说明会回给用户',
  (fixedGenBody.texts ?? []).some(text => text.includes('分隔符')),
  JSON.stringify(fixedGenBody.texts))
check('修好的路径会写进历史记录',
  (fixedGenBody.record?.params?.referenceImages ?? []).includes(shotFile),
  JSON.stringify(fixedGenBody.record?.params?.referenceImages))
editRelay.close()

const hopeless = await call('POST', '/_dsh-image-studio/generate', {
  provider: 'queqiao-gpt',
  prompt: '根本不存在的参考图',
  referenceImages: [join(shotDir, 'zzz没这个文件.png')],
})
const hopelessBody = JSON.parse(hopeless.body)
check('参考图真不存在时报人话（不是 ENOENT）',
  hopeless.status === 500 && hopelessBody.error.includes('参考图读不到') && !hopelessBody.error.includes('ENOENT'),
  String(hopelessBody.error).slice(0, 60))

/* ---------------- 格式工具单测（src/formats.js） ---------------- */
const { normalizeFormat, sniffFormat, extensionOf, withExtension } = await import('../src/formats.js')
check('jpg / JPEG / .png 都能归一，tiff 认不出来',
  normalizeFormat('jpg') === 'jpeg' && normalizeFormat('JPEG') === 'jpeg' && normalizeFormat('.png') === 'png' && normalizeFormat('tiff') === null)
check('嗅探认得出 PNG / JPEG / WEBP 字节',
  sniffFormat(Buffer.from(PNG_1PX, 'base64')) === 'png'
  && sniffFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])) === 'jpeg'
  && sniffFormat(Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')) === 'webp')
check('jpeg 落盘用 .jpg，换后缀只换尾巴',
  extensionOf('jpeg') === 'jpg' && withExtension('C:\\a\\img.png', 'jpeg') === 'C:\\a\\img.jpg')

console.log(routes.size === 1 && registered.size === 2 ? 'ALL GOOD' : 'CHECK MANUALLY')
