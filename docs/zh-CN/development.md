# 开发与验证

[English](../en/development.md) · [贡献指南](../../CONTRIBUTING.zh-CN.md) · [配置](configuration.md)

运行本地服务仅需固定版本 Node.js、pnpm 和项目依赖安装的 Wrangler；Java、Maven、Gradle 用于客户端验证，不是服务启动前提。开发通过 Wrangler 在本地运行 Worker、本地 D1 和本地 R2。模板不会创建或部署云资源；本地验证不证明云端可用性、安全性、性能或灾难恢复保证。

## 工具链

| 工具 | 仓库要求 | 用途 |
|---|---|---|
| Node.js | `26.13.0`，与 `.node-version`、package engines 一致 | CLI、构建、测试；恢复使用 `node:sqlite` |
| pnpm | **`10.32.1`**，与 packageManager、engines 一致 | 所有包管理命令 |
| Wrangler | `4.170.0`，通过锁文件安装 | 运行时准备和本地 Worker |
| Java | JDK 21；完整 doctor 期待 `21.0.13.0.3` 版本字符串 | 完整 doctor 和客户端夹具 |
| Maven | `3.10.0` | doctor、真实 Maven 客户端测试 |
| Gradle | `9.8.2` | doctor 检查全局命令；客户端测试使用固定 wrapper |
| Chromium | 通过仓库固定的 Playwright 安装 | 浏览器与完整安全验证 |

Node 26 可能不捆绑 Corepack，不能假设 `corepack` 存在。需要时可直接安装 pnpm：

```sh
npm install --global pnpm@10.32.1
node --version
pnpm --version
pnpm install --frozen-lockfile
```

若使用 Corepack，应通过工具链管理器显式安装、启用，并确认选择 packageManager 指定版本。Corepack 可选，不要用 latest 替换固定 pnpm。

`local:prepare` 和 `local:seed` 都使用运行时 doctor scope：检查 Node 与 `.node-version`、engines 一致，pnpm 与 10.32.1、packageManager/engines 一致，并将 `pnpm exec wrangler --version` 与依赖精确版本比较。声明或安装版本不匹配时，在准备或填充本地数据前失败。`pnpm run doctor` 保留完整 Node/pnpm/Java/Maven/全局 Gradle 检查；请使用显式的 `run` 写法，因为不带 `run` 的 `pnpm doctor` 会调用 pnpm 内置命令而不是本仓库的 package script。即使另一个 JDK 能编译夹具，其 vendor/build 字符串不同也可能触发严格比较失败。Gradle Wrapper 不能代替 doctor 所需的全局 Gradle。依赖、浏览器、Gradle 发行包和 Maven 插件下载需要网络，Worker 状态仍保留在本地。

## 模板配置

```sh
pnpm template:configure --help
pnpm template:check
```

生成仓库可通过 `pnpm template:update --check` 检查、通过 `pnpm template:update --apply` 应用源码更新。更新 PR、实例配置保留规则和旧仓库首次接入方式见[模板更新](template-updates.md)。

`template:configure --help` 显示参数；实际配置必须提供名称、两个主机名和两个真实 D1 UUID，完整命令见部署指南。`template:check` 检查双语正式文件、链接和模板工作流保护；两者都不创建 D1/R2，不部署 Worker。账户资源、环境、秘密和升级流程见[部署](deployment.md)。云凭据和 bootstrap secret 不得进入版本控制。

## 本地环境

安装 Node.js 26.13.0、pnpm 10.32.1 和锁定依赖后运行：

```sh
pnpm local:prepare
pnpm dev
```

`local:prepare` 校验本地配置与运行时工具版本、创建或验证私有 `.dev.vars` bootstrap 凭据，并应用 D1 迁移。未填充样例的实例可在 `/setup` 初始化，并保存返回的管理员凭据。

若需要样例仓库和令牌凭据，在 `local:prepare` 之后、启动服务之前执行；同样只需 Node/pnpm/Wrangler：

```sh
pnpm local:seed
```

`local:seed` 使用运行时 doctor，创建或复用 `.state/local-fixtures/credentials.json` 私有凭据，种入公开、私有、停用仓库及独立 admin/read/deploy/delete 测试令牌。已有凭据冲突会报错，不会悄悄替换。新数据库应先 prepare 再 seed。

`pnpm dev` 构建网页资源，并在 `http://127.0.0.1:8787` 启动本地 Wrangler，状态保存在 `.state/dev`，启用定时任务测试支持；它不自动准备或填充数据库。`.dev.vars` 和夹具凭据必须保持私有且不提交。仓库索引位于 `/`，单个仓库的浏览路径为 `/browse/<repository-slug>/`；点击任意页面页头的 **Sign in** 会打开登录浮窗，基本处理状态为 `/healthz`。初始化和凭据见 [API](api.md)。

本地持久化是可丢弃的开发数据。重新开始前停止服务，将需要保留的状态移入私有备份再重建。不要无差别删除 `.state`，其中可能保存仍需要的夹具秘密、缓存或恢复集。

## 命令

| 命令 | 用途 / 要求 |
|---|---|
| `pnpm build:web` | Vite 构建客户端资源 |
| `pnpm build` | 构建客户端和 Worker；Worker 使用本地配置 Wrangler dry run |
| `pnpm types:generate` | 根据本地配置生成 Worker binding 类型 |
| `pnpm typecheck` | 构建资源、生成类型并检查 Worker/scripts/web TypeScript |
| `pnpm lint` | Biome lint，warning 视为错误 |
| `pnpm format:check` | Biome 格式检查 |
| `pnpm test:unit` | Vitest 纯单元测试 |
| `pnpm test:workers` | 构建资源并执行本地 Workers/D1/R2 集成测试 |
| `pnpm test:security:workers` | 传输、认证、会话、发布、额度与维护回归集 |
| `pnpm test:security:browser` | 浏览器安全回归，需要 Chromium |
| `pnpm test:security` | Workers/浏览器安全验证及依赖审计 |
| `pnpm test:clients:maven` | 真实 Maven 发布/解析和跨客户端场景，需要 JDK/Maven、Gradle Wrapper 下载 |
| `pnpm test:clients:gradle` | 真实 Gradle 发布/解析，使用固定 wrapper、JDK，包含 Maven 互操作 |
| `pnpm test:clients` | 两套客户端测试 |
| `pnpm test:browser` | 隔离本地 Worker 与 Chromium 验证 |
| `pnpm test:recovery` | 隔离本地 D1+R2 备份恢复验证 |
| `pnpm check:budgets` | 构建并检查客户端 gzip 预算、资源引用与秘密模式暴露 |
| `pnpm validate:deploy` | 构建资源并使用 dry-run 输出验证 staging/production 配置；原始模板使用临时示例值，已配置仓库验证真实配置 |
| `pnpm template:update --check` | 获取模板改动并生成报告，不修改项目文件 |
| `pnpm template:update --apply` | 对干净的生成仓库应用无冲突更新，保留实例配置 |
| `pnpm check` | 构建、类型、lint、格式、单元与 Workers 测试 |
| `pnpm test:all` | 构建/静态/单元/Workers/安全/客户端/恢复/浏览器/资源预算验证，不含负载测试 |
| `pnpm test:load` | 本地负载与资源验证，时间较长且占用较多资源 |
| `pnpm release:check:local` | 部署配置验证、完整测试聚合和负载验证，不部署云资源 |
| `pnpm manifest:update` | 修改已跟踪回归源文件后更新回归 manifest 摘要，需检查变更 |
| `pnpm db:migrate:local` | 在 `.state/dev` 应用本地 D1 迁移 |

`pnpm manifest:update` 用于有意修改回归 manifest 跟踪文件后显式刷新摘要，应检查 diff 并重新运行相关验证。测试不会自动刷新 hash，也不会靠刷新 hash 将失败检查转换为成功。

CI wrapper（如 `test:unit:gate`、`test:workers:gate`、`test:security:gate`）还会检查结构化结果和退出状态。日常迭代使用针对性的原始测试命令，合并前运行 CI 所要求的检查。

## 浏览器测试

```sh
pnpm exec playwright install chromium
pnpm test:browser
pnpm test:security:browser
```

Linux CI 或全新 Linux 环境，在允许安装系统包时可使用 `pnpm exec playwright install --with-deps chromium`。浏览器脚本创建新的本地 Worker、临时回环端口、私有 bootstrap 凭据，并在 `.state/browser-runs` 输出报告；脚本提供 Playwright 必需环境，应使用包命令入口，不应将测试指向任意部署实例。测试使用单个 Chromium worker，无重试。

## Maven 与 Gradle 夹具

```sh
pnpm test:clients:maven
pnpm test:clients:gradle
```

真实客户端验证需要 Java 21、Maven 3.10.0、Gradle 9.8.2，与仅需 Node 工具链的本地准备、样例填充分开。项目位于 `tests/fixtures/maven`、`tests/fixtures/gradle`，测试脚本提供坐标、仓库 URL、凭据、构建目录和签名材料。直接执行缺少环境的 wrapper 不是正式入口。脚本在 `.state/client-runs`、`.state/gradle-clients-*` 使用隔离状态、缓存、新凭据和私有报告。Gradle 发行版本与校验和已固定，更新夹具时应保持 wrapper 完整性；不得提交生成的签名材料或凭据。

## 恢复与负载

恢复脚本在 `.state/recovery-runs` 使用本地资源，验证 manifest、引用以及缺失/损坏对象，不是远程恢复工具。负载脚本在 `.state/load-runs` 使用隔离本地状态，测量读取延迟、8/32/64 MiB 上传及并发 1、4，收集资源分析；阈值仅描述本地运行，不承诺生产容量。修改流式上传、发布、资源准入或恢复时应执行相应较重检查。

## GitHub Actions

`ci.yml` 自动运行要求生成仓库（`is_template=false`）且仓库变量 `ENABLE_CI=true`，也支持手动触发；`validation.yml` 通过手动触发执行集成验证。`deploy.yml` 要求非模板仓库、`ENABLE_DEPLOY=true`、默认分支和目标环境部署 secrets。开启检查不会自动创建云资源。部署控制见[部署](deployment.md)，验证任务不应携带云凭据。

## 目录职责

| 目录 | 职责 |
|---|---|
| `src/domain` | 逻辑路径、Maven 布局、权限、元数据、发布类型 |
| `src/application` | 认证、会话、上传/下载/删除、仓库/令牌管理、额度、GC |
| `src/adapters/d1`、`src/adapters/r2` | 数据库/目录操作与对象存储 |
| `src/http`、`src/ui`、`web` | HTTP 路由/中间件、服务端 UI、浏览器资源 |
| `migrations` | D1 schema 演进 |
| `scripts` | 本地准备、验证及客户端/浏览器/恢复/负载测试 |
| `tests/unit`、`tests/workers`、`tests/browser`、`tests/fixtures` | 单元、Workers、浏览器与真实客户端测试 |

修改行为时同步更新双语文档，并在适合的边界补测试。保持 primary 鉴权与指针读取、私有 R2、最终发布 guard、元数据原字节、独立权限和受限资源操作。
