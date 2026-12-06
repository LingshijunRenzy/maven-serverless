# kuayue-maven：Cloudflare 部署指令指南

本指南以 `kuayue-maven` 为 Worker/项目名，使用 GitHub Actions 分别部署 staging 和 production。请把示例域名、GitHub owner 和 D1 ID 替换为自己的实际值。域名只写主机名，不带 `https://`、端口或路径。

## 需要准备的值

| 项目 | 示例 | 说明 |
| --- | --- | --- |
| GitHub owner | `YOUR_GITHUB_OWNER` | 生成仓库所在账号或组织 |
| staging 域名 | `maven-staging.example.com` | Cloudflare DNS zone 中的域名 |
| production 域名 | `maven.example.com` | 与 staging 不同的域名 |
| Cloudflare 账号 | 目标账号 | 两组资源应属于预期账号 |

命令会创建以下资源名称：

| 类型 | staging | production |
| --- | --- | --- |
| Worker | `kuayue-maven-staging` | `kuayue-maven-production` |
| R2 bucket | `kuayue-maven-staging-artifacts` | `kuayue-maven-production-artifacts` |
| D1 database | `kuayue-maven-staging-db` | `kuayue-maven-production-db` |

## 1. 从模板生成仓库并安装依赖

在 GitHub 打开模板仓库的 **Use this template**，创建名为 `kuayue-maven` 的独立仓库。然后在本机克隆：

```bash
git clone https://github.com/YOUR_GITHUB_OWNER/kuayue-maven.git
cd kuayue-maven
node --version
pnpm --version
pnpm install --frozen-lockfile
```

项目要求 Node.js `26.13.0`、pnpm `10.32.1`。以下 Wrangler 命令都通过项目锁定版本运行。

## 2. 登录 Cloudflare 并创建资源

```bash
pnpm exec wrangler login
pnpm exec wrangler whoami
```

确认登录的是目标 Cloudflare 账号，再创建两个环境各自的 bucket 和数据库：

```bash
pnpm exec wrangler r2 bucket create kuayue-maven-staging-artifacts --update-config=false
pnpm exec wrangler r2 bucket create kuayue-maven-production-artifacts --update-config=false
pnpm exec wrangler d1 create kuayue-maven-staging-db --update-config=false
pnpm exec wrangler d1 create kuayue-maven-production-db --update-config=false
```

记录两条 D1 创建结果中的 `database_id`。staging 和 production 必须使用各自的 ID、bucket 和数据库，不能共用。两个域名必须归你所有，且其 DNS zone 已接入目标 Cloudflare 账号。无需手动创建 A/CNAME 记录：配置了 `custom_domain: true` 后，部署 Worker 时 Cloudflare 会自动创建所需 DNS 记录并签发证书。目标主机名若已有 CNAME，需先移除再部署。

R2 bucket 应保持私有，制品只能经 Worker 访问，以便仓库权限生效。

## 3. 生成 Wrangler 部署配置

将下例中的域名和 UUID 替换成真实值：

以下 `--site-*` 参数要求生成仓库包含站点品牌功能。旧版模板若在 `pnpm template:configure --help` 中未显示这些选项，必须先将品牌功能代码同步到生成仓库；只添加 Wrangler 变量不会让旧版 Worker 自动支持品牌定制。

```bash
pnpm template:configure \
  --name kuayue-maven \
  --staging-host maven-staging.example.com \
  --staging-database-id '<STAGING_D1_DATABASE_UUID>' \
  --production-host maven.example.com \
  --production-database-id '<PRODUCTION_D1_DATABASE_UUID>' \
  --site-title 'Kuayue Maven' \
  --site-subtitle 'Kuayue artifact repository' \
  --site-link 'https://www.example.com' \
  --site-icon '/icon.svg' \
  --site-brand-color '#2563eb' \
  --site-footer 'Kuayue Maven 制品仓库'
```

`--site-*` 参数均可省略；示例网站地址要替换成自己的组织网站。使用 `/icon.svg` 时，将图标文件放在仓库 `web/public/icon.svg`。品牌配置（包括自定义页脚）会同时写入 `wrangler.jsonc` 的 `env.staging.vars` 和 `env.production.vars`，对应 `SITE_TITLE`、`SITE_SUBTITLE`、`SITE_LINK`、`SITE_ICON`、`SITE_BRAND_COLOR`、`SITE_FOOTER`。后续调整时，可直接编辑这两处 `vars`，提交推送后在 Actions 中重新运行对应环境的 **Deploy instance**；页脚设为空字符串即可隐藏。品牌色必须是不透明的六位 `#RRGGBB` 值，完整限制见[站点身份配置](configuration.md#站点身份)。

该命令在本地修改 `wrangler.jsonc` 和 `package.json`，不会创建或修改 Cloudflare 资源。检查生成结果和本地干跑：

```bash
git diff -- package.json wrangler.jsonc
pnpm template:check
pnpm validate:deploy
```

确认 Worker 名称、bucket 名、数据库名/ID、域名分别对应刚创建的资源。`validate:deploy` 成功只代表本地配置和 Wrangler dry-run 通过。

## 4. 设置两个初始化密钥

每个环境各生成一个不同的高熵密钥。下面命令每运行一次会输出一个新密钥；各运行一次，把结果存入密码管理器，不要提交到仓库或粘贴到工作流输入中：

```bash
node --input-type=module -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(32).toString("base64url"))'
```

把密钥分别上传到 Cloudflare 对应的 Worker：

```bash
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env staging
pnpm exec wrangler secret put BOOTSTRAP_SECRET --env production
```

每条命令提示输入时，粘贴对应环境的密钥。Cloudflare 会将其作为 Worker Secret 保存；命令不会把密钥写入 `wrangler.jsonc`。如果 Worker 尚不存在，确认名称和 Cloudflare 账号正确后再接受 Wrangler 的创建提示。`wrangler secret put` 会立即创建并部署一个 Worker 版本，因此 Worker 可能在此步骤先出现；第 6 步工作流中的 `wrangler deploy` 再发布完整应用代码和配置。

## 5. 提交配置到 GitHub

部署工作流从 GitHub 检出代码，因此配置必须提交到默认分支：

```bash
git status --short
git add package.json wrangler.jsonc
git commit -m "Configure kuayue-maven deployment"
git push origin HEAD
```

提交前检查 diff，确保没有密钥、`.dev.vars` 或本地凭据文件。域名、资源名称和 D1 ID 是部署配置，应随代码提交；Cloudflare API 凭据放在 GitHub Environment Secrets 中。

## 6. 配置 GitHub Actions

在生成的 GitHub 仓库中：

1. 打开 **Settings → Secrets and variables → Actions → Variables**，添加仓库变量 `ENABLE_DEPLOY`，值为 `true`。
2. 打开 **Settings → Environments**，创建名为 `staging` 和 `production` 的环境。可分别设置部署分支规则和 required reviewers。
3. 在每个 GitHub Environment 的 **Secrets** 中添加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。Token 应限制在目标账号/zone，并具备该环境 Worker 部署、D1 远程迁移和 Custom Domain 管理所需权限；两个环境可使用不同账号凭据。
4. 打开 **Actions**，选择 **Deploy instance** 工作流，点击 **Run workflow**，选择默认分支，并将 `environment` 设为 `staging`。

工作流先检查模板与部署配置，再运行 `pnpm validate:deploy`，随后应用所选 D1 的远程迁移并部署 Worker。它不会创建 R2/D1，也不会设置 `BOOTSTRAP_SECRET`。该工作流只允许从默认分支手动触发，并要求 `ENABLE_DEPLOY=true`。

## 7. 初始化并验证 staging

部署成功且域名 HTTPS 可用后，浏览器打开：

```text
https://maven-staging.example.com/setup
```

输入 staging 的 `BOOTSTRAP_SECRET`。保存页面签发的管理员 token ID 和只显示一次的 secret，返回仓库首页后点击页头的 **Sign in** 登录。在管理界面检查仓库，并在 `/admin/tokens` 创建受限 service token：消费者勾选 Read，需要读取私有制品的发布者同时勾选 Read 和 Write。Write 包含发布与删除；更窄的独立授权仍可通过 API 签发。

每个 D1 数据库只能通过 `/setup` 初始化一次；之后更换 `BOOTSTRAP_SECRET` 不会重置实例。

使用 staging 域名和 service token 验证登录、公开/私有仓库边界、制品下载和测试发布。Maven/Gradle 配置及凭据注入方式见[客户端指南](maven.md)。

## 8. 部署 production

确认 staging 验证通过后，再从默认分支手动运行 **Deploy instance**，这次选择 `production`。工作流会对 production D1 应用迁移并部署 production Worker。随后访问：

```text
https://maven.example.com/setup
```

输入 production 自己的 `BOOTSTRAP_SECRET`，保存新签发的管理员 token，并为 production 客户端另行创建 service token。最后通过 production HTTPS 域名验证访问和发布。

## 可选：启用持续集成

如果还希望 push 和 pull request 自动运行 CI，在仓库变量中添加 `ENABLE_CI=true`。CI 与部署分开：CI 只运行构建、类型、lint 和测试；它不会创建或部署 Cloudflare 资源。也可在 Actions 页面手动运行 CI。

## 后续客户端地址

客户端仓库地址采用以下格式：

```text
https://maven.example.com/maven/releases
https://maven.example.com/maven/snapshots
https://maven.example.com/maven/private
```

Basic 认证用户名是 service token ID，密码是 token secret。把凭据放在 Maven `settings.xml`、Gradle 私有配置或 CI Secret 中，不要写入公开源码、命令行参数或构建日志。

完整资源限制、密钥规则和运维要求见[部署指南](deployment.md)、[配置说明](configuration.md)、[安全指南](security.md)及[运维指南](operations.md)。

后续使用[模板更新](template-updates.md)合并源码升级，并保留 Kuayue 的部署配置和 logo。
