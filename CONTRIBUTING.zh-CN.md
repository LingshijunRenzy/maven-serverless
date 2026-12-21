# 贡献指南

[English](CONTRIBUTING.md) · [开发指南](docs/zh-CN/development.md)

贡献应改善可复用模板，并保持文档行为可复现。漏洞按 [SECURITY.zh-CN.md](SECURITY.zh-CN.md) 报告，不要在公开 issue 中提交利用细节或凭据。

## 准备环境

使用 Node.js 26.13.0、pnpm 10.32.1；没有 Corepack 时显式安装 pnpm，再按锁文件安装依赖：

```sh
npm install --global pnpm@10.32.1
pnpm install --frozen-lockfile
```

`pnpm local:prepare` 和可选 `pnpm local:seed` 仅需 Node/pnpm 与项目安装的 Wrangler；完整 `pnpm run doctor` 和真实客户端夹具另需 Java 21、Maven 3.10.0、Gradle 9.8.2。[开发指南](docs/zh-CN/development.md) 包含浏览器要求、本地准备和完整验证命令。云凭据、制品仓库凭据、`.dev.vars`、`.state`、签名私钥和展开秘密后的客户端配置不得进入 commit 或 PR 输出。

## 提出修改

较大的接口或行为调整应先提交 issue，说明具体问题、期望行为和可行的最小复现。小型文档修正和范围明确的修复可直接提交 PR。

保持修改聚焦；行为或准备流程变化时同步更新英文与简体中文文档。尽量保持 URL 和 API 兼容，明确描述迁移与运维步骤。数据库修改需要新增迁移并验证，不要重写已经应用的迁移。

安全相关修改必须保持私有 R2、D1 primary 鉴权与指针读取、独立权限、会话 Origin/CSRF、最终发布到期/撤销 guard、元数据原字节、发行制品不可变性与资源限额。相关源文件变化时同步依赖版本、锁文件、wrapper 和生成 binding。

## 验证

代码修改执行标准本地检查：

```sh
pnpm check
```

按[开发指南](docs/zh-CN/development.md)运行受影响的安全、真实客户端、浏览器、恢复与负载检查。发布、存储、认证和资源处理变化需要完整的已配置验证。仅文档修改时校验链接、示例和当前代码一致性，不得声称未执行测试已通过。

## Pull Request

说明具体问题和最终行为、实际运行的检查、未运行检查及原因，以及必要迁移或运维动作。UI 变化仅在有帮助时附截图，并移除私有数据。生成状态、凭据、本地缓存、云标识不得进入 diff。生成仓库需要显式开启 CI，没有自动运行不表示验证通过。
