/**
 * 插件自己的运行期设置（线路、baseUrl、key、默认模型、出图目录）。
 *
 * 为什么不用 configEditor 改 cordis.patch.yml：那会重启插件、打断正在跑的
 * 生图请求。这里落一份自己的 JSON，apply 时读出来覆盖出厂 config，
 * 改完立刻生效，重启也还在。
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export function stateHome() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'image-studio')
}

export function statePath() {
  return join(stateHome(), 'settings.json')
}

export async function loadState() {
  try {
    const raw = await readFile(statePath(), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function saveState(state) {
  const target = statePath()
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, JSON.stringify(state, null, 2) + '\n', 'utf8')
  return target
}

/**
 * config.providers 是出厂值，state.providers 是用户改过的值：
 * 以 id 对齐合并（state 里出现的字段优先），state 新增的线路追加在后面。
 * state.removedProviders 里记着被用户删掉的出厂线路 id —— 出厂配置改不了，
 * 只能在这里把删掉的过滤掉，否则删完重启又冒出来。
 */
export function mergeProviders(baseProviders, stateProviders, removedProviders) {
  const gone = new Set((Array.isArray(removedProviders) ? removedProviders : []).map(String))
  const base = (Array.isArray(baseProviders) ? baseProviders : []).filter(provider => !gone.has(String(provider?.id)))
  const override = (Array.isArray(stateProviders) ? stateProviders : []).filter(provider => !gone.has(String(provider?.id)))
  if (override.length === 0) return base.map(provider => ({ ...provider }))
  const merged = base.map(provider => {
    const patch = override.find(item => item?.id === provider?.id)
    return patch ? { ...provider, ...patch } : { ...provider }
  })
  for (const provider of override) {
    if (!merged.some(item => item?.id === provider?.id)) merged.push({ ...provider })
  }
  return merged
}
