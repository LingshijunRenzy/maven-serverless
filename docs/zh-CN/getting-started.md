# 快速开始

[English](../en/getting-started.md) | [简体中文](getting-started.md) | [文档索引](README.md)

本指南运行一个带样例数据的本地 Maven 仓库，本地体验不需要 Cloudflare 账号或云资源。

## 前置条件

安装 Git 以克隆仓库。本地运行只需 `package.json` 中固定的 Node.js **26.13.0** 和 pnpm **10.32.1**，准备脚本检查 Node.js、pnpm 及项目已安装的 Wrangler。

项目使用锁文件中的 Wrangler **4.170.0**，通过 `pnpm exec wrangler` 调用；Workers compatibility date 为 **2026-12-01**。

完整的 `pnpm run doctor` 检查及客户端集成测试还需 JDK、Maven 和 Gradle，版本要求和完整测试准备见[开发指南](development.md)。

## 创建自己的仓库

1. 打开 **[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)**，选择所有者、仓库名称和可见性。
2. 克隆生成的仓库，将以下账号和仓库名称替换为自己的值。

```bash
git clone https://github.com/YOUR_ACCOUNT/YOUR_REPOSITORY.git
cd YOUR_REPOSITORY
pnpm install --frozen-lockfile
```

保留 `pnpm-lock.yaml`，以安装项目固定的依赖版本。自动 CI 需要主动启用，创建仓库不会触发云部署。

## 准备并启动

在仓库根目录执行：

```bash
pnpm local:prepare
pnpm local:seed
pnpm dev
# Worker 启动后，在另一个终端执行：
pnpm local:artifacts
```

`local:prepare` 检查 Node.js、pnpm 和 Wrangler，生成或保留 `.dev.vars`，并应用本地 D1 迁移；`local:seed` 检查同样的运行时工具，创建样例仓库和 token 凭据，保留已有的有效凭据；Worker 启动后执行 `pnpm local:artifacts`，可幂等添加用于前端测试的公开与私有 Maven artifact；`dev` 构建网页资源，在 <http://127.0.0.1:8787> 启动本地 Worker。

| 本地文件 | 用途 |
| --- | --- |
| `wrangler.local.jsonc` | 回环 origin 及本地 R2、D1 绑定 |
| `.dev.vars` | 本地 `BOOTSTRAP_SECRET` |
| `.state/dev` | 持久化的本地 D1 和 R2 数据 |
| `.state/local-fixtures/credentials.json` | 样例 token ID、secret 和仓库信息 |

凭据和状态文件已被 Git 忽略，不应复制到 staging 或 production。

## 体验界面

点击页头的 **Sign in**，使用 `.state/local-fixtures/credentials.json` 中的 `tokens.admin.tokenId` 和 `tokens.admin.secret` 登录。通过 `/admin/repositories` 管理仓库，通过 `/admin/tokens` 签发或撤销 token。

样例仓库为 `local-public`、`local-private` 和 `local-disabled`。样例 service token 为 `readOnly`、`deployOnly` 和 `deleteOnly`，分别授予 `local-private` 仓库 `com/acme` 前缀下对应的能力。各能力相互独立，deploy 授权不会同时授予 read 权限。

本地 Maven 地址为：

```text
http://127.0.0.1:8787/maven/local-public/
http://127.0.0.1:8787/maven/local-private/
```

Maven 或 Gradle 的 HTTP Basic 认证使用 token ID 作为用户名、token secret 作为密码。客户端配置见 [Maven 和 Gradle](maven.md)，客户端应使用受限的 service token。

## 检查部署模板

```bash
pnpm validate:deploy
```

原始配置保留 `REPLACE_WITH_*` 时，该命令会生成带示例域名和数据库 ID 的临时配置进行检查；已配置的仓库则检查实际填写的值。两种模式都只运行本地 Wrangler 干跑，不会连接账号核验资源或部署应用。

正式发布请继续阅读[部署指南](deployment.md)。云环境需要自己的 R2 bucket、D1 数据库、HTTPS 域名、初始化密钥及新签发的 token。

## 常见问题

- 准备步骤在工具链检查处停止：通过 `node --version`、`pnpm --version` 和 `pnpm exec wrangler --version` 核对前述版本，安装固定版本的 Node.js、pnpm，并运行 `pnpm install --frozen-lockfile` 安装 Wrangler。
- `.dev.vars` 中的初始化密钥无效：用新生成的随机密钥替换本地值，脚本不会覆盖已有的无效值。
- 8787 端口被占用：停止占用进程后重启，准备脚本会检查本地 origin 和端口。
- 凭据与已有数据冲突：凭据文件和 `.state/dev` 需要配套保留，重置本地数据前阅读[开发指南](development.md)。
