// 运行时桥：在 DSH 里拿宿主提供的 defineTool；脱离宿主（本地脚本自测）也能跑。
let defineToolImpl = null

try {
  const mod = await import('@deepseek-ai/dsh-tools')
  defineToolImpl = mod.defineTool ?? mod.default?.defineTool ?? null
} catch { /* 不在宿主里：保持透传 */ }

/** 恒等回退：工具对象本身就是 tools 服务注册所需的形状。 */
export const defineTool = defineToolImpl ?? (definition => definition)

export const hasHostRuntime = Boolean(defineToolImpl)
