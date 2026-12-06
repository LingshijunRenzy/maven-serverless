# 部署

[English](../en/deployment.md) | [简体中文](deployment.md) | [文档索引](README.md)

从 **[Use this template](https://github.com/LingshijunRenzy/maven-serverless/generate)** 创建的自有仓库部署。本指南使用 `acme-maven` 作为项目名称，请将名称和示例域名替换为自己的值。

## 部署前准备

- 完成[本地准备](getting-started.md)，安装锁文件中的依赖。
- 选择已开通 Workers、R2、D1 的 Cloudflare 账号，确认服务限制和计费。
- 准备两个不同且归你所有的域名，例如 `maven-staging.example.com` 和 `maven.example.com`，并将所在 DNS zone 接入目标 Cloudflare 账号。配置中的 `custom_domain: true` 会在部署时由 Cloudflare 自动创建所需 DNS 记录并签发证书，无需手动添加 A/CNAME；目标主机名不能已有 CNAME 记录，部署凭据还需具备 Custom Domain 管理权限。
- 为 staging 和 production 准备独立的存储、数据库和密钥。
- 使用 `pnpm exec wrangler login` 登录，或使用限制在目标账号的 API token 和 `CLOUDFLARE_ACCOUNT_ID`；为目标账号和 zone 授予 Worker 部署、D1 迁移、资源创建及 Custom Domain 管理所需权限。

以下创建资源、迁移、设置密钥及发布命令会执行真实云操作；`template:configure` 和 `validate:deploy` 只操作本地。

## 1. 创建云资源

在选定账号中创建 bucket 和数据库。`--update-config=false` 将配置填写留给下一步的模板配置命令。

```bash
pnpm exec wrangler r2 bucket create acme-maven-staging-artifacts --update-config=false
pnpm exec wrangler r2 bucket create acme-maven-production-artifacts --update-config=false
pnpm exec wrangler d1 create acme-maven-staging-db --update-config=false
pnpm exec wrangler d1 create acme-maven-production-db --update-config=false
```

分别记录 D1 返回的 `database_id` UUID。R2 bucket 应保持私有，通过 Worker 提供制品访问，确保仓库权限生效。复用已有资源时，填写其实际数据库 ID，并确认资源名称与配置一致。

## 2. 配置模板

将下面两个带引号的 UUID 占位值替换为创建 D1 时返回的实际 ID：

项目名称使用 1–40 个小写字母、数字或连字符，以字母开头、字母或数字结尾；域名参数只填写 DNS 名称，不带 `https://`、端口或路径。

```bash
pnpm template:configure \
  --name acme-maven \
  --staging-host maven-staging.example.com \
  --staging-database-id '<staging-database-uuid>' \
  --production-host maven.example.com \
  --production-database-id '<production-database-uuid>' \
  --site-title 'Acme Maven' \
  --site-subtitle 'Artifacts for Acme platform teams' \
  --site-link 'https://www.acme.example/engineering' \
  --site-icon '/icon.svg' \
  --site-brand-color '#2563eb'
```

可选的 `--site-*` 参数会同时写入两个环境的 `SITE_TITLE`、`SITE_SUBTITLE`、`SITE_LINK`、`SITE_ICON`、`SITE_BRAND_COLOR` 和 `SITE_FOOTER`。未提供时，命令使用项目名称作为标题、`Public Maven repository hosted with Maven Serverless` 作为副标题、`https://<production-host>` 作为链接，icon 为空，品牌色为 `#2563eb`，页脚为 `Private by default. Maven compatible by design.`。`--site-brand-color` 必须是一个不透明的 `#RRGGBB` 值；页脚最多 500 个 UTF-8 字节，传入空字符串会隐藏它。`--site-title` 不能为空且最多 100 个 UTF-8 字节，`--site-subtitle` 最多 500 字节；`--site-link` 最多 2048 字节，必须为空或不含内嵌凭据的绝对 HTTP(S) URL；`--site-icon` 最多 2048 字节，必须为空、安全的相对或根相对路径，或不含内嵌凭据的绝对 HTTP(S) URL。subtitle、link 或 icon 传入空字符串会隐藏对应元素，未提供 icon 时保留内置字母标记。使用同源 icon 时，将文件放在 `web/public/icon.svg` 并传入 `icon.svg` 或 `/icon.svg`。渲染、URL 与色板生成的完整规则见[配置说明](configuration.md#站点身份)。

可以追加 `--account-id '<32-hex-character-account-id>'`，将账号写入配置；不使用该参数时，通过 Wrangler 登录身份或 `CLOUDFLARE_ACCOUNT_ID` 选择账号。

该命令只修改本地 `wrangler.jsonc` 和 `package.json` 的 `name`，自动生成以下名称：

| 资源 | Staging | Production |
| --- | --- | --- |
| Worker | `acme-maven-staging` | `acme-maven-production` |
| R2 bucket | `acme-maven-staging-artifacts` | `acme-maven-production-artifacts` |
| D1 数据库 | `acme-maven-staging-db` | `acme-maven-production-db` |
| HTTPS origin | `https://maven-staging.example.com` | `https://maven.example.com` |

已有实际部署配置时，命令默认拒绝覆盖。只有确实要替换本地配置时才使用 `--force`；该参数不会重命名或迁移已有云资源。提交前检查 `git diff -- package.json wrangler.jsonc`。账号和数据库 ID 属于配置标识，密钥应保存在 Git 之外。

每个环境中，R2 绑定名必须为 `R2_ARTIFACTS`，D1 绑定名必须为 `DB`，Custom Domain 必须与 `APP_ORIGIN` 对应；`workers_dev` 和预览地址已关闭。staging 和 production 的资源名称与数据库 ID 必须相互独立。

## 3. 本地验证

```bash
pnpm validate:deploy
```

该命令检查两个环境、运行时预算和绑定，构建网页资源，并在本地运行 Wrangler `deploy --dry-run`。已配置的仓库检查实际填写的值；原始模板则使用带示例值的临时配置，不修改部署配置。

两种模式通过都只表示本地配置和打包检查成功，不能确认数据库 ID 在账号中存在、凭据权限充分、DNS 就绪或远程应用正常。执行后续云操作前，需要确认这些条件。

当前默认值包括单制品 64 MiB、元数据 1 MiB、会话有效期八小时，以及每小时每仓库 1 GiB、每 token 512 MiB 的上传预算；定时清理每五分钟运行一次。修改预算前阅读[配置说明](configuration.md)，`src/env.ts` 还会验证参数之间的约束。

## 4. 执行远程迁移

使用数据库**名称**，明确指定环境及远程数据库：

```bash
pnpm exec wrangler d1 migrations apply acme-maven-staging-db --env staging --remote
```

首次发布 production 前，也应完成它的迁移：

```bash
pnpm exec wrangler d1 migrations apply acme-maven-production-db --env production --remote
```

Wrangler 会应用 `migrations/` 中尚未执行的文件。更新已有实例时，修改远程数据前应按[运维指南](operations.md)准备备份并确认迁移兼容性。

## 5. 设置初始化密钥

为两个环境分别生成不同的高熵初始化密钥，保存在密码管理器中。应用接受 32–512 个 UTF-8 字节，拒绝控制字符，要求至少 16 种不同的字节值；使用随机密钥，不使用易记短语。

可用以下命令在本地生成密钥，将输出保存到密码管理器；每个环境分别执行一次：

```bash
node --input-type=module -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(32).toString("base64url"))'
```

分别交互式设置：

```bash
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env staging
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env production
```

在 Wrangler 提示中粘贴对应密钥。如果 Worker 尚不存在，Wrangler 可能提示创建它，确认目标账号和该环境的 Worker 名称后再接受。`wrangler secret put` 会立即创建并部署一个 Worker 版本，因此首次设置时 Worker 可能在此步骤先出现；第 6 步的 `wrangler deploy` 再发布项目的完整代码和配置。

配置将该密钥标记为必需，应在首次部署前设置。不要写入 `wrangler.jsonc`、提交 `.dev.vars`、复用本地样例凭据或通过工作流输入传递密钥；部署工作流不会代为设置它。

## 6. 发布并初始化 staging

```bash
pnpm exec wrangler deploy --env staging
```

Custom Domain 和 HTTPS 可用后，打开 `https://maven-staging.example.com/setup`，输入 staging 初始化密钥。应用会签发新的管理员 token，并初始化 `releases`、`snapshots` 和 `private` 仓库。保存 token ID 和只显示一次的 secret，返回仓库首页后点击页头的 **Sign in** 登录。

在 `/admin/tokens` 为 Maven 或 Gradle 客户端签发 service token，选择仓库与路径前缀，为下载者勾选 Read，为需要读取私有制品的发布者同时勾选 Read 和 Write。Write 包含发布与删除，不隐含 Read；更窄的仅发布或仅删除授权可通过 API 签发。管理员 token 用于管理操作，客户端密钥应保存在已提交的构建文件之外，详见 [Maven 和 Gradle](maven.md)。

通过真实 HTTPS 域名验证 staging：登录、检查仓库可见性、使用受限 service token 发布和下载测试制品，并确认没有授权的客户端不能访问私有制品。本地干跑不会执行这些检查。

## 7. 发布 production

完成 staging 检查后，确认 production 数据库迁移和初始化密钥均已就绪，再发布：

```bash
pnpm exec wrangler deploy --env production
```

使用 production 初始化密钥完成 `https://maven.example.com/setup`，保存新签发的管理员凭据，并签发 production service token。对 production 重复 HTTPS 和客户端检查。每个数据库只能初始化一次，修改 `BOOTSTRAP_SECRET` 不会重置已初始化的实例。

后续更新使用已验证的版本，执行兼容的迁移，再部署指定环境。备份和恢复见[运维指南](operations.md)；回滚 Worker 代码不会回滚 D1 数据变化或 R2 内容。

## GitHub Actions

工作流面向从模板生成的仓库运行，上游模板仓库被排除。

### 启用 CI

在 **Settings → Secrets and variables → Actions → Variables** 中创建仓库变量 `ENABLE_CI`，值为 `true`，启用 push 和 pull request 的自动 CI。也可以在自己的生成仓库中通过 **CI → Run workflow** 手动触发 `workflow_dispatch`。CI 只执行本地检查和测试，不创建或部署云资源。

### 启用部署

1. 将配置后的 `wrangler.jsonc` 和 package 名称提交到自己仓库的默认分支。
2. 创建仓库变量 `ENABLE_DEPLOY`，值为 `true`。
3. 在 **Settings → Environments** 中创建 `staging` 和 `production`，按需设置分支限制及 required reviewers。
4. 在每个 GitHub environment 中设置 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID` 两个 secret，指向拥有该环境资源的账号。
5. 按前述步骤自行创建 R2 和 D1 资源，并通过 Wrangler 设置各 Worker 的 `BOOTSTRAP_SECRET`。
6. 打开 **Actions**，选择 `deploy.yml` 对应的部署工作流，点击 **Run workflow**，选择默认分支，并将 `environment` 输入设为 `staging` 或 `production`。

部署只由 `workflow_dispatch` 手动触发，同时要求 `ENABLE_DEPLOY=true`、从模板生成的仓库以及默认分支。工作流使用所选 GitHub environment 的 secrets 和保护规则，先本地验证，再应用远程 D1 迁移，最后部署 Worker；不会创建 bucket 或数据库，也不接受初始化密钥参数。

首次通过工作流部署后，仍需完成对应环境的 `/setup` 和云端检查。凭据管理见[安全指南](security.md)，持续维护见[运维指南](operations.md)。

后续源码升级使用[模板更新工作流](template-updates.md)，由 PR 审核合并代码并保留实例配置，审核后的部署仍单独手动触发。

## 官方参考

- [GitHub：从模板创建仓库](https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-repository-from-a-template)
- [Wrangler 命令](https://developers.cloudflare.com/workers/wrangler/commands/)
- [创建 R2 bucket](https://developers.cloudflare.com/r2/buckets/create-buckets/)
- [D1 迁移](https://developers.cloudflare.com/d1/reference/migrations/)
- [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Workers Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [GitHub 部署环境](https://docs.github.com/en/actions/deployment/targeting-different-environments/managing-environments-for-deployment)
