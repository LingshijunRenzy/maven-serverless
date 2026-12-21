# maven-serverless

[English](README.md) | [简体中文](README.zh-CN.md)

采用 MIT 许可证的 GitHub template，使用 Cloudflare Workers、R2 和 D1 托管自己的 Maven 仓库。

每个实例都在 `/api-docs` 提供可浏览的 API 文档，并在 `/openapi.json` 提供机器可读的 OpenAPI 3.1 规格；权威规格源文件为 [docs/openapi.json](docs/openapi.json)。

点击 **[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)**，在自己的账号下创建仓库，然后阅读[快速开始](docs/zh-CN/getting-started.md)或[部署指南](docs/zh-CN/deployment.md)。

## 功能

- 通过 Maven 和 Gradle 发布、下载制品，支持元数据、签名和校验和旁文件。
- 公开和私有仓库，以及 release、snapshot、mixed 版本策略。
- 浏览器界面用于浏览制品、管理仓库和 token。
- 可参照 Reposilite 自定义标题、副标题、组织链接和 logo 的站点品牌。
- 可选的 `CORS_ALLOWED_ORIGINS` 允许列表，供浏览器跨域读取公开 Maven 制品和只读仓库 API；默认关闭。
- service token 按仓库、路径前缀及 `read`、`deploy`、`delete` 能力授权。
- Workers 处理 HTTP 请求，R2 保存制品内容，D1 保存仓库元数据和权限信息。
- local、staging、production 独立配置，GitHub Actions 按需启用。

默认单个制品上限为 **64 MiB**，Maven 元数据上限为 **1 MiB**。应用还限制上传和会话预算，默认值与约束见[配置说明](docs/zh-CN/configuration.md)；Cloudflare 账号自身的限制与计费同时适用。

## 本地运行

本地运行只需 Node.js **26.13.0** 和 pnpm **10.32.1**，Wrangler 随项目依赖安装。完整开发工具链及客户端集成测试还需 Java、Maven 和 Gradle，详见[开发指南](docs/zh-CN/development.md)。

```bash
git clone https://github.com/YOUR_ACCOUNT/YOUR_REPOSITORY.git
cd YOUR_REPOSITORY
pnpm install --frozen-lockfile
pnpm local:prepare
pnpm local:seed
pnpm dev
# Worker 启动后，在另一个终端执行：
pnpm local:artifacts
```

打开 <http://127.0.0.1:8787>，点击页头的 **Sign in**，使用 `.state/local-fixtures/credentials.json` 中的 `tokens.admin.tokenId` 和 `tokens.admin.secret` 登录。本地样例包含公开、私有、停用仓库及具有不同权限的 service token。本地 Worker 运行时执行 `local:artifacts`，可幂等添加用于前端测试的公开与私有 Maven artifact。

本地准备使用 `wrangler.local.jsonc`，数据保存在 `.state/dev`，本地初始化密钥保存在 `.dev.vars`。这些文件应保持私有，云环境需要重新创建凭据。

## 部署自己的仓库

[部署指南](docs/zh-CN/deployment.md)介绍如何分别创建 R2 bucket 和 D1 数据库、填写域名与数据库 ID、执行迁移、设置 `BOOTSTRAP_SECRET`，以及通过 `/setup` 初始化管理员。

`pnpm template:configure` 还接受 `--site-title`、`--site-subtitle`、`--site-link`、`--site-icon`、`--site-brand-color` 和 `--site-footer`；限制与主题生成规则见[配置说明](docs/zh-CN/configuration.md#站点身份)。

```bash
pnpm validate:deploy
```

该命令只执行本地配置检查和 Wrangler 干跑，未配置的模板会使用临时示例值。通过检查**不代表**已验证 Cloudflare 账号、创建云资源、应用远程迁移或发布 Worker。

CI 默认关闭。在自己生成的仓库中设置 `ENABLE_CI=true` 可启用自动 CI，也可以手动运行 CI。部署要求手动触发工作流、设置 `ENABLE_DEPLOY=true`、使用默认分支，并提供所选 GitHub environment 的凭据，详见 [GitHub Actions 配置](docs/zh-CN/deployment.md#github-actions)。

## 文档

| 指南 | 用途 |
| --- | --- |
| [快速开始](docs/zh-CN/getting-started.md) | 创建自己的仓库并在本地体验 |
| [部署](docs/zh-CN/deployment.md) | 创建资源、配置及发布 staging 和 production |
| [模板更新](docs/zh-CN/template-updates.md) | 获取源码更新并保留实例配置 |
| [Maven 和 Gradle](docs/zh-CN/maven.md) | 配置客户端及发布制品 |
| [配置](docs/zh-CN/configuration.md) | 运行时参数、限制与环境绑定 |
| [API](docs/zh-CN/api.md) | 鉴权及 HTTP 接口 |
| [运维](docs/zh-CN/operations.md) | 维护、备份、恢复与更新 |
| [开发](docs/zh-CN/development.md) | 构建及测试项目 |
| [安全](docs/zh-CN/security.md) | 凭据、访问控制与部署注意事项 |

完整索引见[中文文档](docs/zh-CN/README.md)或 [English documentation](docs/en/README.md)。

## 贡献与许可证

贡献方式见 [CONTRIBUTING.zh-CN.md](CONTRIBUTING.zh-CN.md)，漏洞报告方式见 [SECURITY.zh-CN.md](SECURITY.zh-CN.md)。

本项目采用 [MIT 许可证](LICENSE)，依赖及参考项目说明见 [THIRD_PARTY_NOTICES.zh-CN.md](THIRD_PARTY_NOTICES.zh-CN.md)。
