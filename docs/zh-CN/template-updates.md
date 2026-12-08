# 从模板更新代码

[English](../en/template-updates.md) · [部署](deployment.md) · [运维](operations.md)

生成仓库可以获取 Maven Serverless 模板的源码、依赖、文档和工作流更新。更新器以首次生成的模板快照或上次记录的版本为基线，对实例和新版模板做三方合并，不要求两边拥有共同 Git 历史。

## GitHub Actions 更新

在生成仓库打开 **Actions → Update from template → Run workflow**，选择默认分支。工作流创建更新分支和 Pull Request，并运行 CI。审核并合并后，手动部署 staging，验证通过后再部署 production。

在 **Settings → Actions → General → Workflow permissions** 中允许 GitHub Actions 创建 PR。常规更新使用仓库的 `GITHUB_TOKEN`，不需要 Cloudflare 凭据或初始化密钥。设置仓库变量 `ENABLE_TEMPLATE_UPDATES=true` 可启用每周检查；未设置时只支持手动运行。模板源仓库和标记为 template 的仓库不会运行更新任务。

更新涉及 `.github/workflows/` 时，先设置仓库 Secret `TEMPLATE_UPDATE_TOKEN`。推荐仅授权给当前仓库的 fine-grained personal access token，授予 **Contents、Pull requests、Actions、Workflows** 写权限；classic token 需要相应仓库权限及 `workflow` scope。依据见[GitHub 工作流文件权限说明](https://docs.github.com/en/rest/repos/contents#create-or-update-file-contents)。

`GITHUB_TOKEN` 产生的事件可能不直接运行 CI，或需要人工批准，因此更新器会按需显式触发 CI；自定义 token 与自动 CI 均启用时，使用 PR 事件运行 CI。工作流不会自动合并或部署更新。

相同模板版本已有开放 PR 时会复用，不强制推送覆盖人工编辑。关闭的更新分支仍存在时，先删除该分支再请求相同版本，或采用本地更新。

## 保留与合并规则

| 文件或配置 | 更新行为 |
| --- | --- |
| `package.json` 的 name | 保留实例名，同时合并依赖与脚本更新 |
| Worker 名称、Account ID | 保留部署身份 |
| Custom Domain、`APP_ORIGIN`、开发与预览 URL 设置 | 保留路由和入口设置 |
| R2 bucket 名称、D1 数据库名称与 ID | 保留资源身份，合并绑定的其他配置 |
| `SITE_*` 变量 | 保留标题、副标题、组织链接、图标路径、品牌色和页脚 |
| 其他运行时变量 | 合并独立改动；本地和模板同时修改同一值时要求审核 |
| 实例新增文件，包括 logo | 保留定制文件；完全匹配旧模板版本的复制文件可升级，定制内容冲突则停止 |
| 已存在的数据库迁移 | 拒绝模板重写或删除；允许添加新迁移 |

更新器不创建云资源、不轮换密钥、不执行远程迁移，也不发布 Worker。依赖、限额和迁移变化仍需审核，部署作为独立步骤执行。

更新后的 `.template-sync.json` 记录来源仓库、分支和基线 commit，应随更新一起提交。配置采用字段级合并，JSONC 的排版与注释可能变化，但实例配置值会保留。

## 本地更新

使用完整 Git checkout，在生成仓库执行：

```sh
pnpm template:update --check
```

命令获取模板并写入 `.state/template-update/report.json`、`.state/template-update/report.md`，不改项目文件；脏工作树也可安全检查。

先提交或 stash 现有工作，再创建更新分支：

```sh
git switch -c update/maven-template
pnpm template:update --apply
pnpm install --frozen-lockfile
pnpm template:check
pnpm check
pnpm validate:deploy
```

审核 diff，将 `.template-sync.json` 与代码一起提交并创建 PR。`--apply` 要求干净工作树，任意冲突都会停止更新，不会替你提交或推送。

## 旧生成仓库的首次接入

在更新器加入以前生成的仓库需要接入一次。将新版模板克隆到独立目录，再使用其更新器检查自己的仓库：

```sh
git clone https://github.com/LingshijunRenzy/maven-serverless.git ../maven-serverless-template
node ../maven-serverless-template/scripts/update-template.mjs --root . --check
# 保存现有工作并创建更新分支后执行：
node ../maven-serverless-template/scripts/update-template.mjs --root . --apply
```

第一次更新会将生成仓库初始 commit 的文件树与模板历史匹配；fork 可使用共同 Git 祖先，后续使用 `.template-sync.json`。无法识别初始快照时，明确指定生成时使用的模板完整 SHA：

```sh
node ../maven-serverless-template/scripts/update-template.mjs \
  --root . --check --baseline '<FULL_TEMPLATE_COMMIT_SHA>'
```

基线必须属于所选模板的历史。不要猜测较新的基线，否则跳过的模板改动会被当成本地定制。

## 解决冲突

冲突发生时所有项目文件保持原样，报告列出路径与原因，工作流也会发布运行摘要。获取模板对象只更新内部 Git ref。

查看冲突文件的模板改动：

```sh
git diff '<BASELINE_COMMIT_SHA>' refs/template-sync/upstream -- path/to/file
git show refs/template-sync/upstream:path/to/file
```

手动将需要的改动合并到实例文件并提交，再为每个已解决文件传入 `--keep-local`。更新器保留人工解决的文件，应用其余改动并记录新版基线：

```sh
pnpm template:update --check --keep-local path/to/file
pnpm template:update --apply --keep-local path/to/file
```

仅对已审核的解决结果使用该参数；它也可保留实例主动删除的文件。其他冲突仍会停止整个更新。`--expected-revision '<FULL_TEMPLATE_COMMIT_SHA>'` 可拒绝检查后又变化的源版本。

使用 `--repository OWNER/REPO --ref BRANCH` 选择其他来源；切换来源要求明确审核基线。保留 `.template-sync.json` 和完整 Git 历史，以供后续更新。
