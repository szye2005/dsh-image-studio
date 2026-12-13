/**
 * 工具参数表的离线自检：不联网、不启动宿主。
 *
 * 为什么要有这个：插件在真机上解析不到 `@deepseek-ai/dsh-tools`（profile 里没有 @deepseek-ai），
 * runtime.js 会退回恒等，参数表**原样**交给模型接口。参数名一旦撞上 JSON Schema 关键字
 * （title / description / default / examples / type / required …），整批 tools 就会被接口拒掉，
 * 报 `Invalid schema for function 'image_generate': at '/title': ... 不是 type string`，
 * 而且不是只坏这一个工具——会话里每次请求都 INVALID_REQUEST。0.1.5 的 `title` 就踩过这个坑。
 *
 * 用法：node tools/test-tool-schema.mjs
 */
import { apply } from '../src/index.js'

let failures = 0
function check(label, ok, extra = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ' — ' + extra : ''}`)
  if (!ok) failures += 1
}

/** JSON Schema 里带语义的关键字：拿去当参数名，接口会当成 schema 关键字解析。 */
const RESERVED = new Set([
  'type', 'properties', 'items', 'required', 'enum', 'const', 'oneOf', 'anyOf', 'allOf',
  'additionalProperties', 'description', 'title', 'default', 'examples',
  '$ref', '$defs', '$schema', 'definitions', 'not', 'if', 'then', 'else',
  'format', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'multipleOf',
  'minItems', 'maxItems', 'uniqueItems', 'patternProperties', 'propertyNames',
])

/** 宿主 ctx 的最小替身：只收工具注册，其余一律降级。 */
const tools = []
const warnings = []
const ctx = {
  tools: { register(tool) { tools.push(tool); return () => {} } },
  logger: { info() {}, warn(message) { warnings.push(String(message)) }, error() {} },
  get() { return undefined },
  inject() {},
  on() {},
  effect(fn) { try { return fn() } catch { return undefined } },
}

apply(ctx, { providers: [], defaultProvider: '', outputDir: '' })

check('注册了两个工具', tools.length === 2, tools.map(tool => tool.name).join(', '))
check('工具名是 image_generate / image_config',
  tools.map(tool => tool.name).join(',') === 'image_generate,image_config',
  tools.map(tool => tool.name).join(','))

const allowedTypes = new Set(['string', 'number', 'integer', 'boolean', 'null', 'array', 'object', 'json'])

for (const tool of tools) {
  const names = Object.keys(tool.parameters ?? {})
  check(`${tool.name} 有参数表`, names.length > 0, String(names.length))
  const clashes = names.filter(name => RESERVED.has(name))
  check(`${tool.name} 参数名没撞 JSON Schema 关键字`, clashes.length === 0, clashes.join(', '))
  const noType = names.filter(name => !allowedTypes.has(tool.parameters[name]?.type))
  check(`${tool.name} 每个参数都声明了 type`, noType.length === 0, noType.join(', '))
  check(`${tool.name} output.schema 是显式开放/闭合的 object`,
    tool.output?.schema?.type === 'object' && typeof tool.output.schema.additionalProperties === 'boolean',
    JSON.stringify(tool.output?.schema?.type))
  check(`${tool.name} 有 execute 与描述`, typeof tool.execute === 'function' && Boolean(tool.description))
}

const generate = tools.find(tool => tool.name === 'image_generate')
const params = generate?.parameters ?? {}
check('image_generate 有 layout 参数', params.layout?.type === 'string')
check('layout 只认 single / four-panel',
  JSON.stringify(params.layout?.enum) === JSON.stringify(['single', 'four-panel']),
  JSON.stringify(params.layout?.enum))
check('角色名参数叫 characterName', params.characterName?.type === 'string')
check('不存在调参数名 title', !Object.hasOwn(params, 'title'))
check('four-panel 的说明写在描述里', /four-panel/.test(String(params.layout?.description)))
check('参考图参数是字符串数组', params.referenceImages?.type === 'array' && params.referenceImages?.items?.type === 'string')
check('注册过程没有告警', warnings.length === 0, warnings.join(' | '))

if (failures > 0) {
  console.error(`\n${failures} 项没通过`)
  process.exit(1)
}
console.log('\n工具参数表自检全部通过')
