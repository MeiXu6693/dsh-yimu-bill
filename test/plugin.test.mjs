import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import * as plugin from '../plugin.mjs'
import { mountYimuTools, TOOL_DEFAULTS } from '../tools.mjs'
import * as qr from '../lib/qr.mjs'
import { createLoginController, LoginError } from '../lib/login-controller.mjs'
import { createNativePanel } from '../lib/native.mjs'
import { createHandler } from '../lib/web-api.mjs'
import { TOKEN_REF } from '../lib/constants.mjs'
import { jwtAudience, pollScanLogin, startScanLogin } from '../lib/yimu-api.mjs'
import {
  DEFAULT_SERVER_PATH,
  prefixedToolName,
  registerMcpTools,
  sanitizeToolSchema,
  textOfToolResult,
} from '../mcp-host.mjs'

/** 最小凭据服务桩。 */
function fakeCredentials(initial = {}) {
  let configured = Boolean(initial.configured)
  let token = initial.token ?? ''
  const calls = { set: [], unset: [], describe: 0, resolve: 0 }
  return {
    calls,
    async describe() {
      calls.describe += 1
      return configured ? { configured: true, source: 'file' } : { configured: false }
    },
    async resolve() {
      calls.resolve += 1
      return configured ? { value: token, source: 'file' } : undefined
    },
    async set(ref, value) {
      calls.set.push([ref, value])
      configured = true
      token = value
    },
    async unset(ref) {
      calls.unset.push(ref)
      configured = false
      token = ''
    },
  }
}

/** 构造一个 aud 可读的假 JWT（不用于校验签名）。 */
function fakeJwt(aud) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ aud, exp: 9999999999 })).toString('base64url')
  return `${header}.${payload}.signature`
}

/** 控制器测试用的固定时钟。 */
function clock(startAt = 1_000) {
  let current = startAt
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

/** 在假环境里加载 client.js，返回它在当前宿主环境注册的 slot。 */
async function loadClientBundle({ appWebView, userAgent }) {
  const g = globalThis
  const prevWindow = Object.prototype.hasOwnProperty.call(g, 'window') ? g.window : undefined
  const prevDocument = Object.prototype.hasOwnProperty.call(g, 'document') ? g.document : undefined
  const prevNavigator = Object.getOwnPropertyDescriptor(g, 'navigator')
  const defs = []
  const fakeWindow = {
    __ModuleLoader__: {
      load(def) {
        defs.push(def)
      },
    },
  }
  if (appWebView) fakeWindow.DshGoIsland = { postMessage() {} }
  g.window = fakeWindow
  g.document = { head: { append() {} }, createElement: () => ({ dataset: {}, style: {}, textContent: '' }) }
  if (userAgent !== undefined) Object.defineProperty(g, 'navigator', { value: { userAgent }, configurable: true })
  try {
    await import(`../client.js?test=${appWebView ? 'app' : 'browser'}&ua=${encodeURIComponent(userAgent ?? '')}`)
    const React = { createElement: () => null, useEffect() {}, useRef: () => ({}), useState: () => [null, () => {}] }
    const app = defs.at(-1).factory((name) => (name === 'react' ? React : undefined))
    const registrations = []
    app.apply({
      effect() {
        return () => {}
      },
      slots: {
        inject(_name, callback) {
          callback()
        },
        register(options, _Component) {
          registrations.push([options.name, options.key ?? options.id])
          return () => {}
        },
      },
    })
    return registrations
  } finally {
    if (prevWindow === undefined) delete g.window
    else g.window = prevWindow
    if (prevDocument === undefined) delete g.document
    else g.document = prevDocument
    if (prevNavigator === undefined) delete g.navigator
    else Object.defineProperty(g, 'navigator', prevNavigator)
  }
}

/** 假响应对象。 */
function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
    },
    end(body) {
      this.body = body ?? ''
    },
  }
}

/** 构造可迭代请求体。 */
function fakeReq(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** 建一个可用的控制器（默认真实控制器 + 假官方接口）。 */
function harness(options = {}) {
  const credentials = fakeCredentials(options.credentials)
  const time = clock(options.now)
  const loginApi = options.loginApi ?? {
    start: () => Promise.resolve('session-1'),
    poll: () => Promise.resolve({ state: 'pending' }),
  }
  const controller = createLoginController({
    credentials,
    loginApi,
    probe: options.probe ?? (() => Promise.resolve({ tools: 11, sample: 'ok', elapsedMs: 12 })),
    now: time.now,
    ttlMs: options.ttlMs ?? 120_000,
  })
  return { controller, credentials, time, loginApi }
}

test('模块元信息与本地化标题', () => {
  assert.equal(plugin.name, 'yimu-bill')
  assert.deepEqual(plugin.inject, ['credentials', 'webServer'])
  assert.equal(typeof mountYimuTools, 'function')
  assert.equal(TOOL_DEFAULTS.toolsEnabled, true)
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./tools'], undefined)
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.ok(pkg.files.includes('locale/*.json'))
  for (const lang of ['zh', 'en']) {
    const locale = JSON.parse(readFileSync(new URL(`../locale/${lang}.json`, import.meta.url), 'utf8'))
    assert.equal(locale.meta.title, '一木记账')
    assert.doesNotMatch(locale.meta.description, /记账模式/)
  }
})

test('bundle 只有一木记账主插件，不再声明模式或独立工具行', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: yimu-bill\n/)
  assert.equal((patch.match(/^\s*- id:/gm) ?? []).length, 1)
  assert.doesNotMatch(patch, /preset-yimu-bill|dsh-yimu-bill\/tools/)
})

test('官方扫码接口：会话创建与状态信封', async () => {
  const start = async () => ({ ok: true, status: 200, json: async () => ({ result: 'session-9' }) })
  assert.equal(await startScanLogin(start), 'session-9')
  await assert.rejects(
    startScanLogin(async () => ({ ok: true, status: 200, json: async () => ({}) })),
    /扫码会话创建失败/,
  )
  await assert.rejects(
    startScanLogin(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    /HTTP 503/,
  )

  const ok = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ code: 0, token: 'jwt', result: { id: 7, email: 'a@b.c' } }),
  })
  assert.deepEqual(await pollScanLogin('s', ok), {
    state: 'ok',
    jwt: 'jwt',
    userId: '7',
    user: { id: 7, email: 'a@b.c' },
  })
  const pending = async () => ({ ok: true, status: 200, json: async () => ({ code: 1, msg: 'no data' }) })
  assert.deepEqual(await pollScanLogin('s', pending), { state: 'pending' })
  const odd = async () => ({ ok: true, status: 200, json: async () => ({ code: 2, msg: 'x' }) })
  await assert.rejects(pollScanLogin('s', odd), /code=2/)
})

test('官方扫码接口：JWT aud 解析', () => {
  assert.equal(jwtAudience(fakeJwt('user-1')), 'user-1')
  assert.equal(jwtAudience('bad'), '')
  assert.equal(jwtAudience(undefined), '')
})

test('包不再导出独立工具插件，默认 MCP 入口仍然存在', async () => {
  await assert.rejects(() => import('dsh-yimu-bill/tools'))
  assert.match(DEFAULT_SERVER_PATH, /yimu-bill-cloud-mcp\/src\/index\.js$/)
})

test('控制器：未登录状态', async () => {
  const { controller } = harness()
  assert.deepEqual(await controller.status(), { configured: false, userId: '', source: '' })
})

test('控制器：扫码开始 → 轮询成功写凭据', async () => {
  const jwt = fakeJwt('user-1')
  const { controller, credentials } = harness({
    loginApi: {
      start: () => Promise.resolve('session-1'),
      poll: () => Promise.resolve({ state: 'ok', jwt, userId: 'user-1', user: { email: 'a@b.c' } }),
    },
  })
  const started = await controller.startLogin()
  assert.equal(started.sessionId, 'session-1')
  assert.match(started.qr, /^data:image\/png;base64,/)
  assert.equal(started.expiresAt, 1_000 + 120_000)

  const polled = await controller.pollLogin('session-1')
  assert.deepEqual(polled, { state: 'ok', userId: 'user-1', email: 'a@b.c' })
  assert.deepEqual(credentials.calls.set, [[TOKEN_REF, jwt]])
  assert.equal(controller.sessions.size, 0)
  assert.equal((await controller.status()).configured, true)
})

test('控制器：开始扫码限频', async () => {
  const { controller } = harness()
  await controller.startLogin()
  await assert.rejects(() => controller.startLogin(), (error) => error.status === 429)
})

test('控制器：二维码过期与轮询错误', async () => {
  const { controller, time } = harness({
    ttlMs: 100,
    loginApi: {
      start: () => Promise.resolve('session-1'),
      poll: () => Promise.reject(new Error('上游超时')),
    },
  })
  await controller.startLogin()
  time.advance(50)
  assert.deepEqual(await controller.pollLogin('session-1'), { state: 'error', error: '上游超时' })
  time.advance(100)
  assert.deepEqual(await controller.pollLogin('session-1'), { state: 'expired' })
  assert.deepEqual(await controller.pollLogin('unknown'), { state: 'expired' })
})

test('控制器：退出登录清凭据与在途会话', async () => {
  const { controller, credentials } = harness({ credentials: { configured: true, token: 't' } })
  await controller.startLogin()
  assert.deepEqual(await controller.logout(), {})
  assert.deepEqual(credentials.calls.unset, [TOKEN_REF])
  assert.equal(controller.sessions.size, 0)
})

test('控制器：测试连接的限频与未登录拒绝', async () => {
  const { controller } = harness()
  await assert.rejects(() => controller.probe(), (error) => error.status === 400)

  const logged = harness({ credentials: { configured: true, token: 't' } })
  const result = await logged.controller.probe()
  assert.equal(result.tools, 11)
  await assert.rejects(() => logged.controller.probe(), (error) => error.status === 429)
})

test('控制器：测试连接把上游错误映射为 502', async () => {
  const { controller } = harness({
    credentials: { configured: true, token: 't' },
    probe: () => Promise.reject(new Error('云端网络暂时不可用')),
  })
  await assert.rejects(() => controller.probe(), (error) => error.status === 502 && /网络暂时不可用/.test(error.message))
})

test('MCP schema 清洗：去掉 $schema/format，保留允许关键字', () => {
  const clean = sanitizeToolSchema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    additionalProperties: false,
    required: ['type'],
    properties: {
      type: { type: 'string', enum: ['expense', 'income'], format: 'text', description: '类型' },
      month: { type: 'string', title: '月份', default: '2026-11', minLength: 7 },
    },
  })
  assert.equal(clean.$schema, undefined)
  assert.equal(clean.type, 'object')
  assert.equal(clean.additionalProperties, false)
  assert.deepEqual(clean.required, ['type'])
  assert.deepEqual(clean.properties.type.enum, ['expense', 'income'])
  assert.equal(clean.properties.type.description, '类型')
  assert.equal(clean.properties.type.format, undefined)
  assert.equal(clean.properties.month.title, '月份')
  assert.equal(clean.properties.month.default, '2026-11')
  assert.equal(clean.properties.month.minLength, undefined)
  assert.deepEqual(clean.properties.month.properties, undefined)
})

test('MCP schema 清洗：anyOf 收敛为 oneOf，根不是 object 时兜底', () => {
  const clean = sanitizeToolSchema({
    type: 'object',
    properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
  })
  assert.equal(clean.properties.value.oneOf.length, 2)
  assert.deepEqual(sanitizeToolSchema({ type: 'string' }), {
    type: 'object',
    additionalProperties: true,
    properties: {},
  })
})

test('工具映射：前缀、schema、execute、render、dispose', async () => {
  const defs = new Map()
  const ctx = {
    tools: {
      register(definition) {
        defs.set(definition.name, definition)
        return () => defs.delete(definition.name)
      },
    },
  }
  const calls = []
  const host = {
    tools: [
      { name: 'overview', description: '摘要', inputSchema: { type: 'object', properties: {} } },
      { name: 'bill_add', description: '记一笔', inputSchema: { type: 'object', properties: {} } },
    ],
    async callText(name, args) {
      calls.push([name, args])
      return `result:${name}`
    },
  }
  const off = registerMcpTools(ctx, host, { prefix: 'yimu_' })
  assert.deepEqual([...defs.keys()], ['yimu_overview', 'yimu_bill_add'])
  assert.equal(defs.get('yimu_overview').description, '摘要')
  assert.equal(defs.get('yimu_overview').parameters.type, 'object')
  assert.equal(defs.get('yimu_overview').output.schema.type, 'object')

  const value = await defs.get('yimu_overview').execute({ month: '2026-11' })
  assert.deepEqual(value, { text: 'result:overview' })
  assert.deepEqual(calls, [['overview', { month: '2026-11' }]])
  assert.deepEqual(defs.get('yimu_overview').output.render({}, value), [
    { type: 'text', text: 'result:overview' },
  ])

  off()
  assert.equal(defs.size, 0)
})

test('MCP 工具结果：isError 抛错，空文本回退结构化内容', () => {
  assert.throws(() => textOfToolResult({ isError: true, content: [{ type: 'text', text: 'boom' }] }), /boom/)
  assert.equal(textOfToolResult({ content: [{ type: 'text', text: 'ok' }] }), 'ok')
  assert.equal(textOfToolResult({ structuredContent: { a: 1 }, content: [] }), '{"a":1}')
  assert.equal(prefixedToolName('yimu_', 'query_bills'), 'yimu_query_bills')
})

/** 让后台凭据读取与 MCP 启动 Promise 跑完。 */
async function settle(ms = 20) {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

/** 工具生命周期测试用的宿主上下文。 */
function toolHarness({ token = '', startHost, register } = {}) {
  const defs = new Map()
  const cleanups = []
  const listeners = new Map()
  const credentials = {
    token,
    configured: token !== '',
    async resolve() {
      return this.token === '' ? undefined : { value: this.token }
    },
    async describe() {
      return { configured: this.configured }
    },
  }
  const ctx = {
    tools: {
      register:
        (definition) =>
          register
            ? register(definition, defs)
            : (defs.set(definition.name, definition), () => defs.delete(definition.name)),
    },
    credentials,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    logger: { info() {}, warn() {} },
  }
  const off = mountYimuTools(ctx, { toolPrefix: 'yimu_' }, startHost === undefined ? {} : { startHost })
  return { defs, credentials, listeners, off, cleanups }
}

/** 假的已连接 MCP host。 */
function fakeMcpHost(names = ['overview', 'query_bills']) {
  return {
    tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
    calls: [],
    closed: 0,
    async callText(name, args) {
      this.calls.push([name, args])
      return `result:${name}`
    },
    async close() {
      this.closed += 1
    },
  }
}

test('工具半：未登录时只注册 yimu_status', async () => {
  const h = toolHarness()
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  const value = await h.defs.get('yimu_status').execute({})
  assert.equal(value.configured, false)
  assert.match(h.defs.get('yimu_status').output.render({}, value)[0].text, /扫码登录/)
  h.off()
  assert.equal(h.defs.size, 0)
})

test('工具半：MCP 启动失败不抛错，状态工具给出原因', async () => {
  const h = toolHarness({
    token: 'fake-token',
    startHost: async () => {
      throw new Error('boom')
    },
  })
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  const value = await h.defs.get('yimu_status').execute({})
  assert.equal(value.configured, true)
  assert.equal(value.connected, false)
  assert.match(value.error, /boom/)
  h.off()
})

test('工具半：登录注册全部宿主工具，退出撤下，再登录恢复', async () => {
  const names = ['overview', 'query_bills', 'stats', 'accounts', 'bill_add', 'bills_add', 'bill_update', 'bill_delete', 'transfer_add', 'report', 'admin']
  const hosts = []
  const h = toolHarness({
    token: 'fake-token',
    startHost: async () => {
      const host = fakeMcpHost(names)
      hosts.push(host)
      return host
    },
  })
  await settle()
  const expected = ['yimu_status', ...names.map((name) => `yimu_${name}`)]
  assert.deepEqual([...h.defs.keys()], expected)
  const value = await h.defs.get('yimu_status').execute({})
  assert.equal(value.connected, true)
  assert.deepEqual(value.tools, names)
  assert.deepEqual(await h.defs.get('yimu_query_bills').execute({ month: '2026-12' }), { text: 'result:query_bills' })
  assert.deepEqual(hosts[0].calls, [['query_bills', { month: '2026-12' }]])

  h.credentials.token = ''
  h.credentials.configured = false
  h.listeners.get('credentials/reference-updated')('YIMU_TOKEN')
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  assert.equal(hosts[0].closed, 1)
  assert.equal((await h.defs.get('yimu_status').execute({})).connected, false)

  h.credentials.token = 'fake-token'
  h.credentials.configured = true
  h.listeners.get('credentials/reference-updated')('YIMU_TOKEN')
  await settle()
  assert.deepEqual([...h.defs.keys()], expected)
  assert.equal(hosts.length, 2)
  h.off()
  assert.deepEqual([...h.defs.keys()], [])
  assert.equal(hosts[1].closed, 1)
  h.off()
  assert.equal(hosts[1].closed, 1)
})

test('工具半：过期的 MCP 启动结果在退出后自行丢弃', async () => {
  let release
  const stale = fakeMcpHost(['overview'])
  const pending = new Promise((resolve) => {
    release = resolve
  })
  const h = toolHarness({
    token: 'fake-token',
    startHost: async () => pending,
  })
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  h.credentials.token = ''
  h.credentials.configured = false
  h.listeners.get('credentials/reference-updated')('YIMU_TOKEN')
  await settle()
  release(stale)
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  assert.equal(stale.closed, 1)
  h.off()
  assert.deepEqual([...h.defs.keys()], [])
})

test('工具半：任一工具注册失败时关闭 MCP，不留下半套工具', async () => {
  const host = fakeMcpHost(['overview', 'bill_add'])
  const h = toolHarness({
    token: 'fake-token',
    startHost: async () => host,
    register(definition, target) {
      if (definition.name === 'yimu_bill_add') throw new Error('工具重名：yimu_bill_add')
      target.set(definition.name, definition)
      return () => target.delete(definition.name)
    },
  })
  await settle()
  assert.deepEqual([...h.defs.keys()], ['yimu_status'])
  assert.equal(host.closed, 1)
  const value = await h.defs.get('yimu_status').execute({})
  assert.equal(value.connected, false)
  assert.match(value.error, /工具重名/)
  h.off()
})

test('网页半侧 handler：路由、方法、JSON 体与错误映射', async () => {
  const controller = {
    status: async () => ({ configured: true }),
    startLogin: async () => ({ sessionId: 's1' }),
    pollLogin: async (sessionId) => ({ state: 'pending', sessionId }),
    logout: async () => ({}),
    probe: async () => ({ tools: 11 }),
  }
  const handler = createHandler(controller)

  const statusRes = fakeRes()
  await handler(fakeReq('GET', '/api/yimu-bill/status'), statusRes)
  assert.equal(statusRes.status, 200)
  assert.deepEqual(JSON.parse(statusRes.body), { ok: true, configured: true })

  const pollRes = fakeRes()
  await handler(fakeReq('POST', '/api/yimu-bill/login/poll', { sessionId: 's1' }), pollRes)
  assert.equal(pollRes.status, 200)
  assert.deepEqual(JSON.parse(pollRes.body), { ok: true, state: 'pending', sessionId: 's1' })

  const badMethod = fakeRes()
  await handler(fakeReq('GET', '/api/yimu-bill/login/start'), badMethod)
  assert.equal(badMethod.status, 405)

  const unknown = fakeRes()
  await handler(fakeReq('GET', '/api/yimu-bill/nope'), unknown)
  assert.equal(unknown.status, 404)

  const badJson = fakeRes()
  await handler(fakeReq('POST', '/api/yimu-bill/login/poll', 'not-json'), badJson)
  assert.equal(badJson.status, 400)
  assert.equal(JSON.parse(badJson.body).ok, false)

  const failing = createHandler({
    ...controller,
    status: async () => {
      throw new LoginError(418, '我是茶壶')
    },
  })
  const failingRes = fakeRes()
  await failing(fakeReq('GET', '/api/yimu-bill/status'), failingRes)
  assert.equal(failingRes.status, 418)
  assert.deepEqual(JSON.parse(failingRes.body), { ok: false, error: '我是茶壶' })
})

test('原生面板：检查登录状态时刷新不申请二维码', async () => {
  let starts = 0
  let releaseStatus
  const statusGate = new Promise((resolve) => { releaseStatus = resolve })
  const controller = {
    async status() {
      await statusGate
      return { configured: false }
    },
    async startLogin() {
      starts += 1
      return { sessionId: 's1' }
    },
    async pollLogin() {
      return { state: 'pending' }
    },
    async logout() {
      return {}
    },
    async probe() {
      return { tools: 11 }
    },
  }
  const panel = createNativePanel(controller, {
    qrPng: async () => 'data:image/png;base64,AAAA',
    intervalMs: 1_000,
  })
  const cleanup = panel.data({}, () => {}, { locale: 'zh' })
  const refresh = await panel.actions.refresh().result()
  assert.equal(starts, 0)
  assert.match(refresh.toast, /请稍候/)
  releaseStatus()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(starts, 1)
  cleanup()
})

test('控制半 apply：注册网页路由；无 dshGo 时不注册原生面板、不报错', () => {
  const routes = []
  const injected = []
  const ctx = {
    credentials: fakeCredentials(),
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    inject(deps) {
      injected.push(deps)
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    logger: { warn() {} },
  }
  assert.doesNotThrow(() => plugin.apply(ctx, {}))
  assert.deepEqual(injected, [['dshGo'], ['tools']])
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/api/yimu-bill')
  assert.equal(typeof routes[0].handler, 'function')
})

test('控制半 apply：toolsEnabled=false 时不请求工具服务，保留登录入口', () => {
  const injected = []
  const ctx = {
    credentials: fakeCredentials(),
    webServer: { register: () => () => {} },
    inject(deps) {
      injected.push(deps)
      return () => {}
    },
    effect(fn) {
      return fn()
    },
    logger: { warn() {} },
  }
  assert.doesNotThrow(() => plugin.apply(ctx, { toolsEnabled: false }))
  assert.deepEqual(injected, [['dshGo']])
})

test('原生面板：二维码 PNG 体积与格式', async () => {
  const url = await qr.qrDataUrlPng('login:abc')
  assert.match(url, /^data:image\/png;base64,/)
  const bytes = Buffer.from(url.split(',')[1], 'base64')
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.ok(bytes.length > 100)
  assert.ok(url.length < 65_536)
})

test('原生面板：未登录出二维码，扫码成功后自动显示已登录', async () => {
  let configured = false
  const controller = {
    async status() {
      return { configured }
    },
    async startLogin() {
      return { sessionId: 's1' }
    },
    async pollLogin() {
      configured = true
      return { state: 'ok', userId: 'u1' }
    },
    async logout() {
      configured = false
      return {}
    },
    async probe() {
      return { tools: 11 }
    },
  }
  const panel = createNativePanel(controller, {
    qrPng: async (text) => `data:image/png;base64,${Buffer.from(text).toString('base64')}`,
    intervalMs: 5,
  })
  const states = []
  const cleanup = panel.data({}, (data) => states.push(data), { locale: 'zh' })
  await new Promise((resolve) => setTimeout(resolve, 30))

  const view = panel.view()
  assert.equal(view.children[1].type, 'image')
  assert.deepEqual(view.children[1].src, { $: 'data.qr' })
  assert.ok(states.some((state) => String(state.qr).startsWith('data:image/png;base64,')))
  assert.match(states.at(-1).statusText, /已登录（userId u1）/)
  assert.match(states.at(-1).hint, /已登录/)
  assert.equal(states.at(-1).alt, '已登录')

  const refresh = await panel.actions.refresh().result()
  assert.match(refresh.patch.qr, /^data:image\/png;base64,/)
  const tested = await panel.actions.test().result()
  assert.match(tested.toast, /11 个工具/)
  panel.actions.logout()
  const logout = await panel.actions.logout().result()
  assert.equal(logout.patch.statusText, '已退出登录')
  cleanup()
})

test('原生面板：已登录提示与两步退出确认', async () => {
  let logoutCalls = 0
  const controller = {
    async status() {
      return { configured: true, userId: 'u1' }
    },
    async startLogin() {
      return { sessionId: 's1' }
    },
    async pollLogin() {
      return { state: 'pending' }
    },
    async logout() {
      logoutCalls += 1
      return {}
    },
    async probe() {
      return { tools: 11 }
    },
  }
  const panel = createNativePanel(controller, {
    qrPng: async () => 'data:image/png;base64,AAAA',
    intervalMs: 1_000,
  })
  const states = []
  const cleanup = panel.data({}, (data) => states.push(data), { locale: 'zh' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.match(states.at(-1).hint, /已登录/)
  assert.equal(states.at(-1).alt, '已登录')
  const first = panel.actions.logout()
  assert.match(first.toast, /再点一次/)
  assert.equal(logoutCalls, 0)
  const second = await panel.actions.logout().result()
  assert.equal(logoutCalls, 1)
  assert.match(second.patch.hint, /已退出登录/)
  cleanup()
})

test('原生面板：二维码过期后提示刷新', async () => {
  const controller = {
    async status() {
      return { configured: false }
    },
    async startLogin() {
      return { sessionId: 's1' }
    },
    async pollLogin() {
      return { state: 'expired' }
    },
    async logout() {
      return {}
    },
    async probe() {
      return { tools: 11 }
    },
  }
  const panel = createNativePanel(controller, {
    qrPng: async () => 'data:image/png;base64,AAAA',
    intervalMs: 5,
  })
  const states = []
  const cleanup = panel.data({}, (data) => states.push(data), { locale: 'zh' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.match(states.at(-1).hint, /过期/)
  assert.equal(states.at(-1).alt, '二维码已过期')
  cleanup()
})

test('原生面板：控制半在有 dshGo 时注册 yimu-login（从主入口注册，避免子路径行被桥接丢弃）', () => {
  const panels = new Map()
  const dshGo = {
    panel(id, definition) {
      panels.set(id, definition)
      return () => {}
    },
  }
  const ctx = {
    credentials: fakeCredentials(),
    webServer: {
      register() {
        return () => {}
      },
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['dshGo'])
      callback({ dshGo })
      return () => {}
    },
    effect(fn) {
      fn()
      return () => {}
    },
    logger: { warn() {} },
  }
  plugin.apply(ctx, { toolsEnabled: false })
  assert.ok(panels.has('yimu-login'))
  assert.equal(typeof panels.get('yimu-login').view, 'function')
  assert.equal(typeof panels.get('yimu-login').data, 'function')
  assert.equal(typeof panels.get('yimu-login').actions.refresh, 'function')
})

test('网页入口：浏览器里注册「设置 → 一木记账」和插件详情页两处', async () => {
  const registrations = await loadClientBundle({ appWebView: false })
  assert.deepEqual(registrations, [
    ['settings.section', 'yimu-bill'],
    ['plugins.bundle.config', 'dsh-yimu-bill'],
  ])
})

test('网页入口：dsh-go App 网页岛里隐藏「设置 → 一木记账」，只留插件详情页', async () => {
  const registrations = await loadClientBundle({ appWebView: true })
  assert.deepEqual(registrations, [['plugins.bundle.config', 'dsh-yimu-bill']])
})

test('网页入口：Android WebView UA 兜底隐藏设置入口', async () => {
  const registrations = await loadClientBundle({
    appWebView: false,
    userAgent: 'Mozilla/5.0 (Linux; Android 17; Pixel 9 Build/BP2A; wv) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36',
  })
  assert.deepEqual(registrations, [['plugins.bundle.config', 'dsh-yimu-bill']])
})

test('入口收敛：App 只有插件详情页一个原生面板，网页版保留设置入口', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.doesNotMatch(patch, /dsh-yimu-bill\/native/)
  assert.doesNotMatch(patch, /yimu-bill-native/)
  const panel = manifest.dshGo?.contributes?.panels?.find((item) => item.id === 'yimu-login')
  assert.ok(panel)
  // App：只放插件详情页（设置 → 插件 → 一木记账），不再出现在对话详情 / 全部功能。
  assert.deepEqual(panel.placement, ['plugin'])
  // 网页半侧：设置首页入口 + 插件详情页配置区两个 slot，App 里隐藏设置首页那个。
  assert.deepEqual(manifest.dsh?.client?.inject, [
    '@deepseek-ai/dsh-client-ui-settings',
    '@deepseek-ai/dsh-client-ui-plugin-manager',
  ])
})
