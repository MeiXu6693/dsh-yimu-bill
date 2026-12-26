/**
 * 一木记账工具半：由主插件在宿主作用域内可选挂载。
 *
 * 登录后把一木 MCP 的全部工具注册为宿主级 DSH 工具，不再依赖自定义
 * Agent 预设。未登录或退出后只保留 yimu_status，用来说明登录状态。
 * MCP 进程由本模块私有托管，token 只作为子进程环境变量存在。
 *
 * @module tools
 */

import path from 'node:path'
import { DEFAULT_SERVER_PATH, registerMcpTools, startMcpHost, truncate } from './mcp-host.mjs'
import { TOKEN_REF } from './lib/constants.mjs'

export { TOKEN_REF }

/** 工具相关的默认配置；与主插件配置合并后传入。 */
export const TOOL_DEFAULTS = Object.freeze({
  /** 是否向宿主注册记账工具；关闭后只保留登录管理。 */
  toolsEnabled: true,
  /** 工具名前缀，避免和别的插件撞名。 */
  toolPrefix: 'yimu_',
  /** MCP 握手/列工具超时。 */
  startupTimeoutMs: 20_000,
})

/** 把连接状态渲染成中文工具结果。 */
function renderStatus(value) {
  if (!value.configured) {
    return '一木记账尚未登录：打开 DSH 设置 → 一木记账（网页版）或 设置 → 插件 → 一木记账（App）→ 扫码登录后再试。'
  }
  if (value.connected) {
    const tools = Array.isArray(value.tools) && value.tools.length > 0 ? value.tools.map((tool) => `${value.prefix}${tool}`).join('、') : '（无）'
    return `一木记账已登录，MCP 已连接（${value.tools.length} 个工具）：${tools}`
  }
  if (value.error) return `一木记账 MCP 未连接：${value.error}`
  return '一木记账已登录，正在连接 MCP…'
}

/**
 * 在当前 ctx 的宿主作用域注册记账工具，并随 ctx 卸载而清理。
 * @param {object} ctx 支持工具的宿主插件上下文（需要 tools、credentials）。
 * @param {object} [rawConfig] 主插件配置。
 * @param {{startHost?: typeof startMcpHost}} [runtime] 测试用的 MCP 启动器替身；正常路径不传。
 * @returns {() => void} 幂等的清理函数；缺少 tools 能力时注册失败会记录日志并返回空清理。
 */
export function mountYimuTools(ctx, rawConfig = {}, runtime = {}) {
  const config = { ...TOOL_DEFAULTS, ...rawConfig }
  const startHost = runtime.startHost ?? startMcpHost
  const serverPath = String(config.mcpServerPath ?? '').trim() || DEFAULT_SERVER_PATH
  const serverCwd = String(config.mcpServerCwd ?? '').trim() || path.dirname(path.dirname(serverPath))

  /** 最近一次连接状态；yimu_status 读取。 */
  const state = { configured: false, connected: false, tools: [], error: '' }
  /** 当前 MCP host，null 表示未连接。 */
  let host = null
  /** 当前注册的工具撤下函数。 */
  let unregister = () => {}
  /** 代际号：凭据变化/卸载时让过期的启动结果自行丢弃。 */
  let generation = 0
  let disposed = false
  /** 常驻状态工具的撤下函数。 */
  let statusDispose = () => {}

  const stop = () => {
    unregister()
    unregister = () => {}
    const current = host
    host = null
    if (current !== null) void current.close().catch(() => {})
  }

  const teardown = () => {
    if (disposed) return
    disposed = true
    generation += 1
    stop()
    const disposeStatus = statusDispose
    statusDispose = () => {}
    try {
      disposeStatus()
    } catch {
      // 上下文已撤下自动持有的注册时，重复 dispose 可能抛错。
    }
  }

  /** 读取凭据并（重新）连接 MCP；失败只记录状态。 */
  const start = async () => {
    const gen = ++generation
    stop()
    if (disposed) return
    let token = ''
    try {
      token = String((await ctx.credentials.resolve(TOKEN_REF))?.value ?? '')
    } catch (error) {
      ctx.logger?.warn?.(`[yimu-bill] 读取凭据失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (gen !== generation || disposed) return
    if (token === '') {
      Object.assign(state, { configured: false, connected: false, tools: [], error: '' })
      return
    }
    Object.assign(state, { configured: true, connected: false, tools: [], error: '' })
    try {
      const next = await startHost({
        serverPath,
        serverCwd,
        token,
        timeoutMs: config.startupTimeoutMs,
      })
      if (gen !== generation || disposed) {
        await next.close()
        return
      }
      let nextUnregister
      try {
        nextUnregister = registerMcpTools(ctx, next, { prefix: config.toolPrefix })
      } catch (error) {
        // 重名或 schema 被拒绝时不能留下半个 MCP 连接或部分工具。
        await next.close()
        throw error
      }
      if (gen !== generation || disposed) {
        nextUnregister()
        await next.close()
        return
      }
      host = next
      unregister = nextUnregister
      Object.assign(state, {
        connected: true,
        tools: host.tools.map((tool) => String(tool.name)),
        error: '',
      })
      ctx.logger?.info?.(`[yimu-bill] MCP 就绪：${state.tools.length} 个工具`)
    } catch (error) {
      if (gen !== generation || disposed) return
      Object.assign(state, {
        connected: false,
        tools: [],
        error: truncate(error instanceof Error ? error.message : String(error), 500),
      })
      ctx.logger?.warn?.(`[yimu-bill] MCP 启动失败：${state.error}`)
    }
  }

  // 常驻状态工具：未登录、连接失败时也能给用户/Agent 一个明确提示。
  try {
    statusDispose = ctx.tools.register({
      name: 'yimu_status',
      description: '一木记账状态：登录凭据、MCP 连接与可用记账工具。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true, properties: {} },
        render: (_args, value) => [{ type: 'text', text: renderStatus({ ...value, prefix: config.toolPrefix }) }],
      },
      async execute() {
        let configured = state.configured
        try {
          const described = await ctx.credentials.describe(TOKEN_REF)
          configured = Boolean(described?.configured)
        } catch {
          // describe 失败时沿用最近一次已知状态。
        }
        return { configured, connected: state.connected, tools: state.tools, error: state.error }
      },
    })
  } catch (error) {
    ctx.logger?.warn?.(`[yimu-bill] 注册记账工具失败：${error instanceof Error ? error.message : String(error)}`)
    return () => {}
  }

  ctx.effect(
    () => teardown,
    'yimu-bill-tools: mcp host',
  )
  ctx.effect(
    () =>
      ctx.on('credentials/reference-updated', (ref) => {
        if (ref === TOKEN_REF) {
          void start().catch((error) => {
            if (disposed) return
            state.connected = false
            state.tools = []
            state.error = truncate(error instanceof Error ? error.message : String(error), 500)
            ctx.logger?.warn?.(`[yimu-bill] 刷新记账工具失败：${state.error}`)
          })
        }
      }),
    'yimu-bill-tools: credential watch',
  )

  // 启动在后台完成；工具注册后由 DSH 在后续模型步骤提供给会话，不阻塞宿主加载。
  void start().catch((error) => {
    if (disposed) return
    state.connected = false
    state.tools = []
    state.error = truncate(error instanceof Error ? error.message : String(error), 500)
    ctx.logger?.warn?.(`[yimu-bill] 启动记账工具失败：${state.error}`)
  })

  return teardown
}
