/**
 * 「出高清版自动挑 2K/4K 模型」的离线自检：
 * 名字认家族、家族和线路协议要对得上、失败/没 key 不影响其它线路、结果有缓存。
 * 用法：node tools/test-highres.mjs
 */
import { autoPickHighRes, clearHighResCache, highResFamily, pickHighResModel, ratioFromSize } from '../src/highres.js'

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures += 1
}

/* 名字认家族 */
check('gemini-3-pro-image 认成 gemini', highResFamily('gemini-3-pro-image')?.family === 'gemini')
check('gemini-nano-banana-2.1 认成 gemini', highResFamily('gemini-nano-banana-2.1')?.family === 'gemini')
check('imagen-4.0-generate 认成 gemini', highResFamily('imagen-4.0-generate')?.family === 'gemini')
check('seedream-3.0 认成 openai', highResFamily('seedream-3.0')?.family === 'openai')
check('flux-dev 认成 openai', highResFamily('flux-dev')?.family === 'openai')
check('名字带 2K/4K 的算高清模型', highResFamily('gpt-image-2-2K/4K') !== undefined, JSON.stringify(highResFamily('gpt-image-2-2K/4K')))
check('gpt-image-2.6-flare 不算高清模型', highResFamily('gpt-image-2.6-flare') === undefined)
check('空名字不炸', highResFamily(undefined) === undefined)

/* 家族 ↔ 线路协议必须对上 */
const geminiProvider = { id: 'gemini-line', kind: 'gemini-image', baseUrl: 'https://a/v1' }
const openaiProvider = { id: 'gpt-line', kind: 'openai-images', baseUrl: 'https://b/v1' }
const geminiOnOpenai = { id: '混装线', kind: 'openai-images', baseUrl: 'https://c/v1' }

const picked1 = pickHighResModel([{ provider: geminiProvider, models: ['gemini-3-pro-image'] }])
check('Gemini 线路上的 gemini 模型会被选中', picked1?.model === 'gemini-3-pro-image', JSON.stringify(picked1?.model))

const picked2 = pickHighResModel([{ provider: geminiOnOpenai, models: ['gemini-3-pro-image'] }])
const picked2same = pickHighResModel([{ provider: geminiProvider, models: ['gemini-3-pro-image'] }])
check(
  '跨协议的 gemini 模型降权而不是直接排除',
  picked2?.model === 'gemini-3-pro-image' && picked2.score < picked2same.score,
  `${picked2?.score} < ${picked2same.score}`,
)

const picked2b = pickHighResModel([
  { provider: geminiOnOpenai, models: ['gemini-3-pro-image', 'gpt-image-2-2K/4K'] },
])
check('名字里明确写 2K/4K 的优先于跨协议 gemini', picked2b?.model === 'gpt-image-2-2K/4K', String(picked2b?.model))

const picked2c = pickHighResModel(
  [{ provider: openaiProvider, models: ['gpt-image-2.5-flare-2K/4K', 'gpt-image-2.5-sunburst-2K/4K'] }],
  { preferredModel: 'gpt-image-2.5-sunburst' },
)
check('优先选跟原模型同名的 2K/4K 变体', picked2c?.model === 'gpt-image-2.5-sunburst-2K/4K', String(picked2c?.model))

const picked3 = pickHighResModel([
  { provider: openaiProvider, models: ['gpt-image-2.6-flare', 'seedream-3.0'] },
])
check('OpenAI 线路上的 seedream 会入选', picked3?.model === 'seedream-3.0', String(picked3?.model))

const picked4 = pickHighResModel(
  [
    { provider: openaiProvider, models: ['seedream-3.0'] },
    { provider: geminiProvider, models: ['gemini-3-pro-image'] },
  ],
)
check('Gemini 原生 4K 优先于 seedream', picked4?.model === 'gemini-3-pro-image', String(picked4?.model))

const picked5 = pickHighResModel(
  [
    { provider: { id: 'x', kind: 'gemini-image' }, models: ['gemini-3-pro-image'] },
    { provider: { id: 'y', kind: 'gemini-image' }, models: ['gemini-3-pro-image'] },
  ],
  { preferredId: 'y' },
)
check('同分时优先原记录那条线路', picked5?.provider.id === 'y', String(picked5?.provider.id))

const picked6 = pickHighResModel([{ provider: openaiProvider, models: ['gpt-image-2.6-sunburst', 'dall-e-3'] }])
check('一个高清模型都没有时返回 undefined', picked6 === undefined)

/* 自动扫描：缓存、失败隔离、没 key 跳过 */
clearHighResCache()
let calls = 0
const providers = [
  { id: 'a', kind: 'openai-images', baseUrl: 'https://a/v1' },
  { id: 'b', kind: 'gemini-image', baseUrl: 'https://b/v1' },
  { id: 'c', kind: 'openai-images', baseUrl: 'https://c/v1' },
]
const fakeList = async provider => {
  calls += 1
  if (provider.id === 'a') throw new Error('这个站挂了')
  if (provider.id === 'c') return ['gpt-image-2.6-flare']
  return ['gemini-3-pro-image', 'gemini-nano-banana-2.1']
}
const apiKeyOf = provider => (provider.id === 'c' ? '' : 'sk-test')

const first = await autoPickHighRes({ providers, apiKeyOf, listModels: fakeList, now: 1_000 })
check('挂掉的线路不影响挑模型', first?.model === 'gemini-3-pro-image', String(first?.model))
check('只扫有 key 的线路（a、b 各一次）', calls === 2, String(calls))

const second = await autoPickHighRes({ providers, apiKeyOf, listModels: fakeList, now: 2_000 })
check('10 分钟内命中缓存不重复扫（挂掉的线路也短缓存）', calls === 2 && second?.model === 'gemini-3-pro-image', String(calls))

const third = await autoPickHighRes({ providers, apiKeyOf, listModels: fakeList, now: 1_000 + 11 * 60 * 1000 })
check('缓存过期后重新扫', calls === 4, String(calls))

const none = await autoPickHighRes({
  providers: [{ id: 'd', kind: 'openai-images', baseUrl: 'https://d/v1' }],
  apiKeyOf: () => 'sk-test',
  listModels: async () => ['gpt-image-2.6-flare'],
  now: 5_000,
})
check('没找到高清模型返回 undefined（调用方退回原线路）', none === undefined)

/* 比例推断 */
check('1024x1536 推成 2:3', ratioFromSize('1024x1536') === '2:3', ratioFromSize('1024x1536'))
check('1536x1024 推成 3:2', ratioFromSize('1536x1024') === '3:2', ratioFromSize('1536x1024'))
check('1024x1024 推成 1:1', ratioFromSize('1024x1024') === '1:1', ratioFromSize('1024x1024'))
check('2048x1152 推成 16:9', ratioFromSize('2048x1152') === '16:9', ratioFromSize('2048x1152'))
check('认不出返回空串', ratioFromSize('auto') === '' && ratioFromSize(undefined) === '')

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`)
process.exitCode = failures === 0 ? 0 : 1
