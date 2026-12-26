# dsh-yimu-bill 开发文档

本文面向贡献者和维护者；终端用户的安装、登录、使用和安全说明见 [README.md](README.md)。

## 架构

```
dsh-go App                        DSH Web（浏览器 / 桌面端）
设置 → 插件 → 一木记账              设置 → 一木记账（明显入口）
原生面板 lib/native.mjs            设置 → 一木记账（插件详情页）
        │ ctx.inject(['dshGo'])     登录页 client.js（settings.section + bundle.config）
        │                                  │ 同源 fetch /api/yimu-bill/*
        └──────────────┬───────────────────┘
                       ▼
宿主半侧 plugin.mjs（唯一插件行）
  ├─ 登录控制器 lib/login-controller.mjs ──► 官方扫码接口 lib/yimu-api.mjs
  ├─ 测试连接 ──► mcp-host.mjs ──► yimu-bill-cloud-mcp（临时进程，调 overview）
  ├─ /api/yimu-bill/* 路由 lib/web-api.mjs（网页版用）
  ├─ 写 DSH 凭据 YIMU_TOKEN
  └─ ctx.inject(['tools']) → tools.mjs（宿主作用域）
       ├─ 读 YIMU_TOKEN
       ├─ startMcpHost() ──► yimu-bill-cloud-mcp（常驻子进程）
       └─ 注册 yimu_* + yimu_status
```

- **同一套能力，两种界面**：登录控制器和 DSH 凭据只有一份；[dsh-go](https://github.com/ccch1mneyyy/dsh-go) App 用原生面板
  （`placement: "plugin"`，设置 → 插件 → 一木记账），DSH Web 用 React 登录页。
- 网页版登录页注册在两个位置：**设置 → 一木记账**（`settings.section`，明显的设置入口）
  和 **设置 → 一木记账** 的插件详情页（`plugins.bundle.config`）。
- dsh-go App 的网页岛里会自动**隐藏** `settings.section`（检测到 App 注入的 `DshGoIsland`
  通道就跳过注册）：App 把网页设置分区当网页岛打开，无法直接显示二维码，索性不展示这个打不开的入口。
  App 的二维码入口就是 **设置 → 插件 → 一木记账** 的原生面板。
- 原生面板注册必须发生在主入口 `plugin.mjs`：dsh-go 桥接只把「裸包名」的插件行归属到插件包，
  `dsh-yimu-bill/native` 这类子路径行无法归属，注册会被拒绝（详见 `release-notes/v0.2.3.md`）。
- `tools.mjs` 是内部模块，不是独立插件行，也不导出 `dsh-yimu-bill/tools` 入口。主插件在支持
  `tools` 服务的宿主中通过可选注入挂载它；缺少服务时登录和原生面板仍可工作。
- 工具在宿主作用域注册，登录后继承给会话；原生/PTC 注册表决定直接调用还是程序调用。
  插件不绕过 DSH 的模式 allow/deny 或 Agent 限制。工具生命周期随插件作用域，退出、卸载、
  凭据变化或注册失败都会清理，MCP token 只作为子进程环境变量存在。
- MCP server 由 npm 依赖 `yimu-bill-cloud-mcp` 提供；MCP SDK 从该依赖解析，插件不直接依赖 `@deepseek-ai` 包。

## 显示标题

`locale/zh.json` 和 `locale/en.json` 的 `meta.title` 都是 **一木记账**。`package.json` 通过
`./locale/*.json` 导出并列入 `files`，插件管理页和设置页无需激活插件即可读取标题。两个语言文件
都使用这个产品名，避免英文界面回退到包名。dsh-go 的中文标题在 `package.json` 的 `dshGo.title` 中保持一致。

## 配置与自定义

`cordis.patch.yml` 只挂载 `yimu-bill` 主插件。登录与工具共用一个配置行：

| 键 | 默认 | 说明 |
|---|---|---|
| `loginTtlMs` | `120000` | 二维码有效期 |
| `probeTimeoutMs` | `20000` | 测试连接的 MCP 握手超时 |
| `mcpServerPath` | 空 | MCP 入口；留空取 npm 依赖或相邻开发仓库 |
| `mcpServerCwd` | 空 | MCP 工作目录；留空取 MCP 包根 |
| `toolsEnabled` | `true` | 是否注册宿主工具；`false` 时只保留登录管理 |
| `toolPrefix` | `yimu_` | 工具名前缀 |
| `startupTimeoutMs` | `20000` | MCP 握手/列工具超时 |

不要再增加 `preset-yimu-bill` 或复制 DSH 内置模式：模式组成随 DSH 发版变化，宿主插件工具不需要
知道某个模式有哪些行。需要只保留登录页时关闭 `toolsEnabled` 即可。想改登录逻辑：
`lib/login-controller.mjs` 是会话/限频入口，`lib/yimu-api.mjs` 是官方接口唯一入口；
`plugin.mjs` 只负责装配、网页路由、原生面板与可选工具挂载。

## 开发

仓库使用 **pnpm 11**，精确版本由 `package.json` 的 `packageManager` 声明，并提交 `pnpm-lock.yaml`。CI 以 `pnpm install --frozen-lockfile` 安装锁定依赖；不要混用 npm 或 yarn，否则不会更新 pnpm 锁文件，还可能产生第二套依赖树。

```bash
pnpm install --frozen-lockfile
pnpm test        # 二维码 PNG + 接口契约 + 控制器 + schema 清洗 + 工具映射 + 生命周期 + 网页 API + 面板注册
```

pnpm 的全局内容寻址 store 可以在同一台机器上的多个 checkout 之间复用下载内容；每个工作区仍有自己的 `node_modules` 链接布局。本地调试和 CI 应优先使用仓库声明的 pnpm 版本。

代码结构：

| 文件 | 职责 |
|---|---|
| `plugin.mjs` | DSH 入口：装配登录控制器、网页路由、dsh-go 面板与可选工具 |
| `tools.mjs` | 宿主级工具生命周期：状态工具、私有 MCP、凭据更新、退出和清理 |
| `mcp-host.mjs` | MCP 适配：schema 清洗、原子工具映射、探测 |
| `lib/yimu-api.mjs` | 官方扫码接口唯一入口；接口变化只改这里 |
| `lib/login-controller.mjs` | 扫码会话、限频、凭据写入、测试连接 |
| `lib/qr.mjs` | 二维码 PNG data URL |
| `lib/web-api.mjs` | 网页版用的 `/api/yimu-bill/*` 路由处理器 |
| `lib/native.mjs` | dsh-go 原生面板：二维码、状态、测试、退出 |
| `lib/constants.mjs` | `TOKEN_REF` 等共享常量 |
| `client.js` | 网页版登录页（`settings.section` + `plugins.bundle.config`） |
| `locale/*.json` | 插件列表与设置页显示标题、描述 |

官方接口来自一木网页端，不是公开契约；若上游调整，只改 `lib/yimu-api.mjs`，并用
`test/plugin.test.mjs` 里的 fake fetch 契约测试固定信封解析。工具成功的生命周期测试通过
`mountYimuTools` 的测试专用启动器注入假 MCP host；真实扫码仍需要用户手机确认。

## 发布

- 版本号只维护 `package.json`（pnpm 锁文件的 importer 不记录根包版本）；服务端版本在运行时读取 `package.json`。
- 打 tag 并推送：`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`。
- tag 触发 [`.github/workflows/release.yml`](.github/workflows/release.yml)：测试 → 版本校验 →
  npm 发布 → 创建 GitHub Release（优先 `release-notes/<tag>.md`）；重复 release 与已存在的 npm 版本都幂等跳过。
- npm 发布走 **npm Trusted Publishing（GitHub OIDC）**：npm 包设置的 Trusted Publisher 里登记
  `MeiXu6693` / `dsh-yimu-bill` / workflow `release.yml`，workflow 已声明 `id-token: write`，
  发布时自动生成 provenance；整条流程不依赖任何 secret，也不保留 token 兜底。
  发布状态以 `pnpm view dsh-yimu-bill version` 为准。
- 补发/重跑某个已存在的 tag：在 Actions 里手动运行 release workflow，`tag` 填 `vX.Y.Z`。
- CI 的 `pnpm pack --dry-run --json` 会校验 `files` 白名单，防止漏发 `lib/`、`locale/` 或客户端文件。
- 0.3.0 起不再维护标准预设副本，因此不再需要 `preset-sync` 脚本或自动预设 PR。

## 持续集成

| Workflow | 触发 | 内容 |
|---|---|---|
| [`test.yml`](.github/workflows/test.yml) | push / PR | Node 22/24 单测 + 打包白名单 |
| [`release.yml`](.github/workflows/release.yml) | tag `v*.*.*` / 手动（补发） | 测试 → 版本校验 → npm 发布 → GitHub Release |
| [`image-compat.yml`](.github/workflows/image-compat.yml) | 每天一次 / 手动 / workflow 或兼容脚本变更 | 跟随 dsh-docker 发版，在发布镜像里验证安装、登录入口、标题资源和主插件补丁 |

### 跟随 dsh-docker 发版（镜像兼容）

`image-compat.yml` 查询 [`MeiXu6693/dsh-docker`](https://github.com/MeiXu6693/dsh-docker) 的最新 Release，
拉取对应镜像，用当前提交 `pnpm pack` 出的包做端到端验证：

1. `dsh plugin --profile web add` 能装进镜像的 profile，并自动登记为 bundle；
2. 重启容器后插件随 profile 加载，`/api/yimu-bill/status` 正常应答；
3. `/api/yimu-bill/login/start` 能真实连到一木云端，返回 session 与二维码 PNG；
4. 镜像内 DSH 版本与 Release 的 tag 一致（`/etc/dsh-version` 的 `DSH_VERSION`）；
5. 安装落盘的包导出 `./locale/*.json`、中英文标题均为“一木记账”，补丁只有 `yimu-bill` 一行；
6. 若镜像内含旧的预设或工具子行，检查失败，但 workflow 不再修改补丁或创建 PR。

工具在宿主级的映射、凭据变化与卸载由 `pnpm test` 的模拟宿主覆盖；真实扫码需要用户手机确认。
同一个镜像构建（镜像 tag + Release 的 `dsh-build-inputs`/`updated_at` 哈希）成功测过后，
后续 schedule 命中 actions/cache 标记直接跳过；失败不写标记，第二天自动重试。手动入口：
Actions → **image-compat** → *Run workflow*（可填镜像 tag，或勾选 force 重跑）。

本地复现：

```bash
pnpm pack --pack-destination /tmp
IMAGE=ghcr.io/meixu6693/dsh:<镜像 tag> PLUGIN_TARBALL=/tmp/dsh-yimu-bill-<版本>.tgz \
  bash scripts/test-image-compat.sh
```

> 该 workflow 变绿表示「当前 HEAD 兼容新镜像」；已发布 npm 版本若仍是旧版，需要按发布流程发版。
