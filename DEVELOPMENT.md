# dsh-yimu-bill 开发文档

本文面向贡献者和维护者；终端用户的安装、登录、使用和安全说明见 [README.md](README.md)。

## 架构

```
dsh-go App                        DSH Web（浏览器 / 桌面端）
设置 → 插件 → 一木记账              设置 → 一木记账（明显入口）
原生面板 lib/native.mjs            设置 → 插件 → dsh-yimu-bill（详情页）
        │ ctx.inject(['dshGo'])     登录页 client.js（settings.section + bundle.config）
        │                                  │ 同源 fetch /api/yimu-bill/*
        └──────────────┬───────────────────┘
                       ▼
宿主半侧 plugin.mjs（全局行，不注册工具）
  ├─ 登录控制器 lib/login-controller.mjs ──► 官方扫码接口 lib/yimu-api.mjs
  ├─ 测试连接 ──► mcp-host.mjs ──► yimu-bill-cloud-mcp（临时进程，调 overview）
  ├─ /api/yimu-bill/* 路由 lib/web-api.mjs（网页版用）
  └─ 写 DSH 凭据 YIMU_TOKEN
                    │ credentials/reference-updated
                    ▼
记账模式 preset
  └─ tools.mjs（preset 作用域）
       ├─ 读 YIMU_TOKEN
       ├─ startMcpHost() ──► yimu-bill-cloud-mcp（常驻子进程）
       └─ 注册 yimu_* + yimu_status
```

- **同一套能力，两种界面**：登录控制器和 DSH 凭据只有一份；[dsh-go](https://github.com/ccch1mneyyy/dsh-go) App 用原生面板
  （`placement: "plugin"`，设置 → 插件 → 一木记账），DSH Web 用 React 登录页。
- 网页版登录页注册在两个位置：**设置 → 一木记账**（`settings.section`，明显的设置入口）
  和 **设置 → 插件 → dsh-yimu-bill** 的配置区（`plugins.bundle.config`）。
- dsh-go App 的网页岛里会自动**隐藏** `settings.section`（检测到 App 注入的 `DshGoIsland`
  通道就跳过注册）：App 把网页设置分区当网页岛打开，无法直接显示二维码，索性不展示这个打不开的入口。
  App 的二维码入口就是 **设置 → 插件 → 一木记账** 的原生面板。
- 原生面板注册必须发生在主入口 `plugin.mjs`：dsh-go 桥接只把「裸包名」的插件行归属到插件包，
  `dsh-yimu-bill/native` 这类子路径行无法归属，注册会被拒绝（详见 `release-notes/v0.2.3.md`）。
- 工具注册使用 Cordis 的「调用方作用域」语义：在 preset revision 内注册的工具，只对被绑定到该模式的会话可见。
- MCP server 由 npm 依赖 `yimu-bill-cloud-mcp` 提供；MCP SDK 从该依赖解析，插件不直接依赖 `@deepseek-ai` 包。

## 自定义

- 想把工具加到别的模式：在 `cordis.patch.yml` 里覆盖该 `preset-*` 行的 `config.plugins`，追加
  `- id: yimu-bill-tools` / `name: dsh-yimu-bill/tools`。参考 [`preset.example.yml`](preset.example.yml)。
  注意这会在用户补丁里写入该模式的完整配置覆写，DSH 升级标准模式时不会自动同步。
- 想改登录逻辑：`lib/login-controller.mjs` 是会话/限频入口，`lib/yimu-api.mjs` 是官方接口唯一入口；
  `plugin.mjs` 只负责装配、网页路由与原生面板注册。

## 开发

```bash
npm install
npm test        # 二维码 PNG + 接口契约 + 控制器 + schema 清洗 + 工具映射 + 网页 API + 面板注册
```

代码结构：

| 文件 | 职责 |
|---|---|
| `plugin.mjs` | DSH 入口：`apply` + 登录控制器装配 + 网页路由 + dsh-go 原生面板注册 |
| `lib/yimu-api.mjs` | 官方扫码接口唯一入口；接口变化只改这里 |
| `lib/login-controller.mjs` | 扫码会话、限频、凭据写入、测试连接 |
| `lib/qr.mjs` | 二维码 PNG data URL |
| `lib/web-api.mjs` | 网页版用的 `/api/yimu-bill/*` 路由处理器 |
| `lib/native.mjs` | dsh-go 原生面板：二维码、状态、测试、退出 |
| `lib/constants.mjs` | `TOKEN_REF` 等共享常量 |
| `client.js` | 网页版登录页（`settings.section` + `plugins.bundle.config`） |
| `tools.mjs` | 记账模式工具半（私有托管 MCP） |
| `mcp-host.mjs` | MCP 适配：schema 清洗、工具映射、探测 |

官方接口来自一木网页端，不是公开契约；若上游调整，只改 `lib/yimu-api.mjs`，并用
`test/plugin.test.mjs` 里的 fake fetch 契约测试固定信封解析。

## 发布

- 版本号同步：`package.json` 与 `package-lock.json`；服务端版本已改为运行时读取 `package.json`。
- 打 tag 并推送：`git tag -a vX.Y.Z -m "..." && git push origin vX.Y.Z`。
- tag 触发 [`.github/workflows/release.yml`](.github/workflows/release.yml)：测试 → 版本校验 →
  npm 发布 → 创建 GitHub Release（优先 `release-notes/<tag>.md`）；重复 release 与已存在的 npm 版本都幂等跳过。
- npm 发布默认走 **npm Trusted Publishing（GitHub OIDC）**：在 npm 包设置的 Trusted Publisher 里填
  `MeiXu6693` / `dsh-yimu-bill` / workflow `release.yml`，workflow 已声明 `id-token: write`，
  发布时自动生成 provenance，不需要任何 secret。若想临时改用 token，在仓库 Secrets 配置 `NPM_TOKEN`
  即会走 token 分支（覆盖 OIDC）；发布状态以 `npm view dsh-yimu-bill version` 为准。
- 补发/重跑某个已存在的 tag：在 Actions 里手动运行 release workflow，`tag` 填 `vX.Y.Z`，
  等价于 `gh workflow run release.yml --ref main -f tag=vX.Y.Z`。
- CI 的 `npm pack --dry-run` 会校验 `files` 白名单，防止漏发 `lib/` 或客户端文件。

## 持续集成

| Workflow | 触发 | 内容 |
|---|---|---|
| [`test.yml`](.github/workflows/test.yml) | push / PR | Node 22/24 单测 + 打包白名单 |
| [`release.yml`](.github/workflows/release.yml) | tag `v*.*.*` / 手动（补发） | 测试 → 版本校验 → npm 发布 → GitHub Release |
| [`image-compat.yml`](.github/workflows/image-compat.yml) | 每天一次 / 手动 / workflow 或兼容脚本变更 | 跟随 dsh-docker 发版，在发布镜像里做兼容测试；记账模式挂了自动重新生成并开 PR |

### 跟随 dsh-docker 发版（镜像兼容）

`image-compat.yml` 查询 [`MeiXu6693/dsh-docker`](https://github.com/MeiXu6693/dsh-docker) 的最新 Release
（tag `dsh-v<镜像 tag>`），拉取对应镜像，用本仓库当前提交 `npm pack` 出的包做端到端验证：

1. `dsh plugin --profile web add` 能装进镜像的 profile，并自动登记为 bundle；
2. 重启容器后插件随 profile 加载，`/api/yimu-bill/status` 正常应答；
3. `/api/yimu-bill/login/start` 能真实连到一木云端，返回 session 与二维码 PNG；
4. 镜像内 DSH 版本与 Release 的 tag 一致（`/etc/dsh-version` 的 `DSH_VERSION`）；
5. 「记账模式」预设能组装：预设引用的每个插件都能在镜像里解析
   （`preset-sync.mjs --verify`），`POST /api/agentPresets/list` 里 `yimu-bill` 没有
   `broken`，且 `agentPresets/read` 仍带 `dsh-yimu-bill/tools` 与 `toolPrefix: yimu_`。

第 5 条是「记账模式失效」的判据：预设是 standard 的逐行复制，DSH 升级改名插件行
（例如 `0.2.3-alpha.4` 把 `@deepseek-ai/dsh-tool-office` 换成 `dsh-tool-document`）后，
复制会指向不存在的包，preset 挂载失败，Web 菜单里直接不再出现该模式。客户端过滤的正是
roster 里的 `broken` 字段，所以这项检查和界面看到的一致。

**自动修复**：第 5 条失败时，CI 用镜像自带的 `standard.patch.yml` 重新生成预设列表
（`scripts/preset-sync.mjs --write`），重启容器复验。复验通过就把新的 `cordis.patch.yml`
推成 `ci/preset-sync-*` 分支并开 PR，不自动改 `main`。修不好时 job 直接失败并打印
`broken` 原因。

去重：同一个镜像构建（镜像 tag + Release 的 `dsh-build-inputs`/`updated_at` 哈希）成功测过后，
后续 schedule 命中 actions/cache 标记直接跳过；失败不写标记，第二天自动重试。dsh-docker 用
同一个 tag 重建镜像时哈希会变，所以会再跑一次。手动入口：Actions → **image-compat** →
*Run workflow*（可填镜像 tag，或勾选 force 重跑）。它只覆盖宿主半侧；dsh-go 原生面板需要
App 环境，由 `test/plugin.test.mjs` 里的假 `dshGo` 覆盖。

### 记账模式预设的同步

`cordis.patch.yml` 里 `preset-yimu-bill` 的 `plugins:` 列表不要手改，它是脚本生成的：

```bash
npm run preset:check   # 与当前安装的 DSH 标准模式对比，漂移时退出 1
npm run preset:sync    # 按当前 DSH 重新生成（会保留 tool-fs.applyPatch 与 yimu-bill-tools）
node scripts/preset-sync.mjs --verify --resolve-from "$DSH_PROFILE_DIR" --resolve-from /app  # 逐行解析检查
```

脚本以 `@deepseek-ai/dsh-web-app/presets/standard.patch.yml` 为唯一真源，按行复制后只在末尾
追加 `yimu-bill-tools`；本地差异只有 `tool-fs.applyPatch: false` 一处，写在
`scripts/preset-sync.mjs` 的 `ROW_OVERRIDES` 里。手动升级 DSH 后先跑 `preset:check`，
再跑 `npm test`（`test/preset-sync.test.mjs` 固定了跟随、幂等与保留覆盖的行为）。

本地复现：

```bash
npm pack --pack-destination /tmp
IMAGE=ghcr.io/meixu6693/dsh:<镜像 tag> PLUGIN_TARBALL=/tmp/dsh-yimu-bill-<版本>.tgz \
  bash scripts/test-image-compat.sh

# 连自动修复一起跑（本机有 docker 时）：
IMAGE=... PLUGIN_TARBALL=... SYNC_PRESET=1 SYNC_OUT=/tmp/cordis.patch.yml \
  bash scripts/test-image-compat.sh
```

> 该 workflow 变绿表示「当前 HEAD 兼容新镜像」；已发布 npm 版本若仍是旧版，需要按上面的发布流程发一次版。
