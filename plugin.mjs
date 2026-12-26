/**
 * dsh-yimu-bill — 一木记账 DSH 宿主半侧入口。
 *
 * 主插件统一负责：
 *   - 网页半侧（DSH Web / 桌面端）：`/api/yimu-bill/*` 路由，给插件设置里的
 *     一木记账面板（client.js）用；
 *   - dsh-go App：通过 ctx.inject(['dshGo']) 注册同一个登录控制器的原生面板
 *     （设置 → 插件 → 一木记账，清单 placement: "plugin"）；
 *   - 记账工具：在支持 `tools` 服务的宿主里可选挂载，登录后把全部 MCP 工具
 *     注册到宿主作用域，不再依赖“记账模式”自定义预设。
 *
 * 两边共用同一个登录控制器和 DSH 凭据。dsh-go 等没有 `tools` 服务的环境
 * 仍能加载登录与面板，不会被工具能力连带禁用。
 *
 * 官方接口在 lib/yimu-api.mjs，二维码在 lib/qr.mjs，登录状态在 lib/login-controller.mjs，
 * HTTP 适配在 lib/web-api.mjs，记账工具生命周期在 tools.mjs。
 *
 * @module dsh-yimu-bill
 */

import path from 'node:path'
import { DEFAULT_SERVER_PATH, probeMcp } from './mcp-host.mjs'
import { DEFAULT_LOGIN_TTL_MS } from './lib/constants.mjs'
import { createLoginController } from './lib/login-controller.mjs'
import { createNativePanel, PANEL_ID } from './lib/native.mjs'
import { createHandler } from './lib/web-api.mjs'
import { mountYimuTools, TOOL_DEFAULTS } from './tools.mjs'

/** Cordis 插件名（loader 诊断用）。 */
export const name = 'yimu-bill'

/** 依赖的 host 服务；tools 为可选的工具能力。 */
export const inject = ['credentials', 'webServer']

/** 插件默认配置；loader 的 config 覆盖。 */
const DEFAULTS = Object.freeze({
  /** 二维码有效期（展示与宿主侧过期判定）。 */
  loginTtlMs: DEFAULT_LOGIN_TTL_MS,
  /** 测试连接时 MCP 握手超时。 */
  probeTimeoutMs: 20_000,
  /** MCP 入口；留空时取 npm 依赖或相邻仓库。 */
  mcpServerPath: '',
  /** MCP 仓库工作目录；留空时取 serverPath 的仓库根。 */
  mcpServerCwd: '',
  ...TOOL_DEFAULTS,
})

/**
 * 插件入口：装配登录控制器、注册设置页与 dsh-go 原生面板，并按需挂载工具。
 * @param {object} ctx cordis 上下文（已注入 credentials、webServer）。
 * @param {object} [rawConfig] 插件行配置。
 */
export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULTS, ...rawConfig }
  const serverPath = String(config.mcpServerPath ?? '').trim() || DEFAULT_SERVER_PATH
  const serverCwd = String(config.mcpServerCwd ?? '').trim() || path.dirname(path.dirname(serverPath))
  const controller = createLoginController({
    credentials: ctx.credentials,
    ttlMs: config.loginTtlMs,
    probe: (input) =>
      probeMcp({
        serverPath,
        serverCwd,
        token: input.token,
        timeoutMs: config.probeTimeoutMs,
      }),
  })
  const handler = createHandler(controller, ctx.logger)
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: '/api/yimu-bill',
        handler,
      }),
    'yimu-bill: /api/yimu-bill routes',
  )
  // dsh-go 原生面板必须从主入口（裸包名插件行）注册：桥接按插件行名反查归属包，
  // `dsh-yimu-bill/native` 这类子路径行归属失败，panel() 会抛
  // "call ctx.dshGo.* as a method from a plugin context"。没有 dshGo 服务的主机不进回调。
  ctx.inject(['dshGo'], (dshCtx) => {
    dshCtx.dshGo.panel(PANEL_ID, createNativePanel(controller))
  })
  // tools 只在支持的宿主里可选启用；缺少工具服务时登录页和原生面板继续工作。
  if (config.toolsEnabled === true) {
    ctx.inject(['tools'], (toolsCtx) => {
      mountYimuTools(toolsCtx, config)
    })
  }
}
