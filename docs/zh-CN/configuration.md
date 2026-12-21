# 配置与资源限额

[English](../en/configuration.md) · [部署](deployment.md) · [运维](operations.md)

配置校验以 `src/env.ts` 为准；未提供的变量使用文档列出的运行时默认值，下表“模板值”是 Wrangler 配置显式提供的起始值。缺失或无效的必填配置使请求返回 `503 CONFIGURATION_UNAVAILABLE`，定时任务也会失败。

## 绑定与秘密

| 名称 | 类型 | 要求 |
|---|---|---|
| `DB` | D1 binding | 保存鉴权、仓库策略、文件发布指针、操作记录与审计 |
| `R2_ARTIFACTS` | R2 binding | 私有桶，保存制品原始字节 |
| `ASSETS` | Workers assets binding | `dist/client`；`run_worker_first=true`、`not_found_handling=none` |
| `BOOTSTRAP_SECRET` | Worker secret | 初始化秘密；UTF-8 字节长 32–512，无控制字符，至少 16 种不同字节 |

staging 和 production 必须使用各自独立的 D1、R2、域名和秘密。关闭 R2 的公开开发 URL 和公开自定义域名，不能让下载绕过 Worker。本地 `.dev.vars` 是私有秘密文件。`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 属于部署工具环境，不是应用运行时变量；不要把它们放入 Wrangler vars。

## 站点身份

可选的 `SITE_*` 变量分别对应 Reposilite 的 `title`、`description`、`organizationWebsite` 和 `organizationLogo` 配置。它们控制所有页面的页头与 Hero 区域，不改变仓库名称、制品 URL 或鉴权。

- `SITE_TITLE` 对应 Reposilite `title`，显示在页头和浏览器标题中；不能为空，最多 100 个 UTF-8 字节。
- `SITE_SUBTITLE` 对应 `description`，作为 Hero 文案和页面 description；可设为空字符串以隐藏 Hero 替代文案，最多 500 个 UTF-8 字节。
- `SITE_LINK` 对应 `organizationWebsite`，提供 Hero 下方的组织链接；空字符串会隐藏链接，否则必须使用绝对 URL，并在 staging 和 production 使用 HTTPS（本地还允许 HTTP）。
- `SITE_ICON` 对应 `organizationLogo`；空值保留内置字母标记，安全相对路径（例如 `icon.svg`）、根相对路径（例如 `/icon.svg`）或绝对 HTTP(S) URL 会显示图片。staging 和 production 的绝对 URL 必须使用 HTTPS。
- `SITE_BRAND_COLOR` 是浅色模式的源主题色。使用一个不透明的六位 HEX 值，例如 `#2563eb`；三位、颜色名称和带透明度格式都会被拒绝。
- `SITE_FOOTER` 是可自定义的页脚字符串。可设为空字符串以隐藏页脚，最多 500 个 UTF-8 字节。

`SITE_LINK` 与 `SITE_ICON` 最多 2048 个 UTF-8 字节，拒绝包含内嵌凭据的 URL。`SITE_ICON` 还接受相对和根相对路径，这类路径不能包含 `..` 段。变量缺失时，标题、描述和链接使用 `maven-serverless`、默认 Maven/Worker 描述及 Cloudflare Workers 网站，icon 使用内置字母标记，页脚使用“Private by default. Maven compatible by design.”。每个部署环境分别保存运行时变量，但 `validate:deploy` 要求 staging 与 production 的站点身份值一致；修改后需要重新部署。

Worker 在 `/_site/theme.css` 输出规范化品牌色及其派生色板。颜色在感知均匀的 OKLab 空间中混合；成功、信息、警告、错误保留固定语义色相；文字、控件边框、焦点指示和状态前景按 WCAG 对比度阈值自动修正。源颜色保留为 `--brand-color`，派生角色覆盖页面、表面、文字、边框、主题色、悬停、弱化、前景和焦点色，并为深色模式生成独立映射。该样式表仍是同源资源，继续兼容 `style-src 'self'`。规范依据见 [Material 3 色彩角色](https://m3.material.io/styles/color/roles)、[WCAG 对比度最低要求](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html)、[WCAG 非文本对比度](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)和 [CSS Color 4](https://www.w3.org/TR/css-color-4/)。

## 跨域读取（CORS）

`CORS_ALLOWED_ORIGINS` 是可选的环境变量，用逗号分隔允许跨域读取公开只读接口的精确浏览器 Origin 列表。未配置或留空（模板默认值）时保持 CORS 关闭，不输出任何 CORS 响应头。每个条目必须是精确的 HTTP(S) Origin，不能包含凭据、路径、query 或 fragment；纯 `http://` 只允许回环主机（`localhost`、`127.0.0.1`、`[::1]`），其它来源必须使用 HTTPS。条目周围的空白会被忽略，末尾斜杠会被规范化，重复条目会去重；空条目、非 HTTP(S) 协议、凭据或非法 Origin 会以 `INVALID_RUNTIME_CONFIG` 拒绝，错误信息包含 `CORS_ALLOWED_ORIGINS` 与出错条目位置，但不会回显具体值。整个配置最多 32 个条目、4096 个 UTF-8 字节。

CORS 仅对以下只读路由和方法生效：

- `/maven/:slug/<path>` 上的 `GET` 和 `HEAD`（元数据、制品、校验和等 Maven 读取）
- `/api/v1/repositories`、`/api/v1/repositories/:id`、`/api/v1/repositories/:id/entries`、`/api/v1/repositories/:id/files` 上的 `GET`
- `/healthz` 上的 `GET` 和 `HEAD`

请求的 `Origin` 与某个条目精确匹配时，响应会原样回显为 `Access-Control-Allow-Origin`，把 `Origin` 合并进 `Vary`，并通过 `Access-Control-Expose-Headers` 暴露 `Accept-Ranges`、`Content-Disposition`、`Content-Length`、`Content-Range`、`Content-Type`、`ETag`、`Last-Modified` 和 `X-Request-ID`。没有允许的 `Origin` 时不输出 CORS 响应头。永远不会发送 `Access-Control-Allow-Credentials`，因此跨域读取不能携带 Cookie，也不支持带凭据的 CORS 模式。

这些只读路径上的 `OPTIONS` 预检不要求认证。允许的 `Origin` 请求 `GET` 或 `HEAD` 时，Worker 返回 `204`，并带有 `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`、覆盖 `Authorization`、`Content-Type`、`If-Match`、`If-Modified-Since`、`If-None-Match`、`If-Range`、`If-Unmodified-Since`、`Range` 与 `X-Request-ID` 的 `Access-Control-Allow-Headers`，以及 `Access-Control-Max-Age: 600`。其它方法或来源的预检会以 `403` 拒绝且不带 CORS 响应头。

写与管理方法（`PUT`、`POST`、`PATCH`、`DELETE`）、`/api/v1/tokens`、`/api/v1/audit`、`/api/v1/session`、`/api/v1/bootstrap`、UI 页面和静态资源永远不会获得 CORS 响应头，即使请求 `Origin` 在允许列表中。既有安全响应头保持不变：`Cross-Origin-Resource-Policy: same-origin` 继续保护 no-cors 加载，但在来源允许时不会阻止浏览器 `cors` 模式的 fetch；`Cache-Control: no-store`、`X-Content-Type-Options` 和部署环境的 HSTS 也保持不变。

若官网使用 `https://www.kycraft.cn`、其裸域以及本地 Vite 开发服务器，可配置：

```jsonc
"CORS_ALLOWED_ORIGINS": "https://www.kycraft.cn,https://kycraft.cn,http://localhost:5173"
```

## 全部运行时变量

除枚举、Origin 和固定值外，数值必须是正十进制整数字符串；不允许 0、负数、小数、空白或前导零。`APP_ORIGIN` 不能有凭据、路径、query 或 fragment；本地必须是回环 HTTP，部署必须是 HTTPS。部署配置中的域名占位符需要替换。

| 变量 | 模板值 | 上限或格式 | 含义 |
|---|---|---|---|
| `RUNTIME_CONFIG_VERSION` | `1` | `1` | 配置格式版本 |
| `ENVIRONMENT` | `local / staging / production` | `同左枚举` | 运行环境 |
| `APP_ORIGIN` | `http://127.0.0.1:8787 （本地）` | `仅 origin` | 精确浏览器 Origin；部署环境要求 HTTPS |
| `CORS_ALLOWED_ORIGINS` | 缺失或空 → 关闭 | `逗号分隔的精确 origin；最多 32 条、4096 个 UTF-8 字节` | 公开只读接口的跨域读取；除回环 HTTP 外要求 HTTPS |
| `SITE_TITLE` | 缺失时使用 `maven-serverless` | `1–100 个 UTF-8 字节` | 页头与浏览器标题；Reposilite `title` |
| `SITE_SUBTITLE` | 缺失时使用默认描述 | `≤ 500 个 UTF-8 字节；可为空` | Hero 与页面 description；Reposilite `description` |
| `SITE_LINK` | 缺失时使用 Cloudflare Workers URL | `≤ 2048 个 UTF-8 字节；空或 HTTP(S)` | 组织网站；Reposilite `organizationWebsite` |
| `SITE_ICON` | 空 | `≤ 2048 个 UTF-8 字节；空、相对/根相对路径或 HTTP(S)` | 组织 logo；Reposilite `organizationLogo` |
| `SITE_BRAND_COLOR` | `#2563eb` | 必须为 `#RRGGBB`，大小写不敏感 | 浅色模式源主题色，用于派生浅色与深色色板 |
| `SITE_FOOTER` | `Private by default. Maven compatible by design.` | `≤ 500 个 UTF-8 字节；可为空` | 自定义页脚文案；空值隐藏页脚 |
| `HSTS_MAX_AGE_SECONDS` | `31536000 （部署环境）` | `必须为 31536000` | staging/production 必填，本地忽略 |
| `MAX_ARTIFACT_BYTES` | `67108864` | `67108864` | 每个制品 64 MiB |
| `MAX_METADATA_BYTES` | `1048576` | `1048576` | 每个精确元数据 XML 1 MiB |
| `SESSION_TTL_SECONDS` | `28800` | `28800` | 8 小时，且不能超过令牌到期时间 |
| `MAX_ACTIVE_SESSIONS_PER_TOKEN` | `5` | `20` | 同令牌未到期会话数 |
| `MAX_NEW_SESSIONS_PER_TOKEN_WINDOW` | `10` | `100` | 窗口内成功创建会话数 |
| `SESSION_CREATE_WINDOW_SECONDS` | `600` | `86400` | 会话创建窗口秒数 |
| `MAX_REQUEST_BODIES_PER_ISOLATE` | `8` | `32` | 单 isolate 中受限请求体读取并发 |
| `MAX_METADATA_PREPROCESSING_PER_ISOLATE` | `2` | `8` | 单 isolate 中元数据预处理并发 |
| `REQUEST_BODY_READ_DEADLINE_MS` | `15000` | `60000` | 受限请求体读取截止时间，毫秒 |
| `UPLOAD_BYTES_PER_REPOSITORY_WINDOW` | `1073741824` | `1099511627776` | 每仓库每窗口准入字节 1 GiB |
| `UPLOAD_BYTES_PER_TOKEN_WINDOW` | `536870912` | `1099511627776` | 每令牌每窗口准入字节 512 MiB |
| `UPLOAD_WRITES_PER_REPOSITORY_WINDOW` | `200` | `1000000 及 GC 公式` | 每仓库存储文件写入准入次数 |
| `UPLOAD_WRITES_PER_TOKEN_WINDOW` | `200` | `1000000 及 GC 公式` | 每令牌存储文件写入准入次数 |
| `UPLOAD_BUDGET_WINDOW_SECONDS` | `3600` | `86400` | 上传额度固定窗口秒数 |
| `GC_SCHEDULE_SECONDS` | `300` | `86400` | 容量校验使用的声明 cron 间隔 |
| `GC_BATCH_LIMIT` | `40` | `49` | 每次定时运行最大 GC 对象认领数 |
| `GC_CONCURRENCY` | `4` | `4` | GC 存储操作并发 |
| `GC_BACKLOG_LIMIT` | `1000` | `10000` | 待处理上传与垃圾准入阈值 |
| `CLEANUP_BATCH_LIMIT` | `50` | `100` | 每次各清理类别的最大行数 |

## 上传额度与请求体

仓库额度与令牌额度同时检查；令牌额度跨仓库共享，管理员上传也受额度约束。上传窗口按 Unix 时间对齐。存储文件写入在准入时计数，失败请求和相同字节重传仍可能消耗次数；校验和 PUT 不创建存储文件，也不走这类写入额度。

已知长度的上传按长度预留字节；未知长度按该请求最大允许大小预留。成功后按实际大小结算；失败或结算不确定时可能按声明长度或最大值计费。超期预留由定时清理回收。额度不是保留存储容量，也不是 Cloudflare 账单硬上限。

`MAX_REQUEST_BODIES_PER_ISOLATE` 限制 bootstrap、登录、管理 JSON、校验和等受限读取；它不是整个部署的并发上限。元数据另受预处理并发限制。`REQUEST_BODY_READ_DEADLINE_MS` 用于受限读取和元数据预处理，不是普通流式制品上传的整体超时。

## GC 容量约束

两项 `UPLOAD_WRITES_*` 都必须不超过：

```text
floor(floor(UPLOAD_BUDGET_WINDOW_SECONDS / GC_SCHEDULE_SECONDS) / 2)
  * GC_BATCH_LIMIT
```

默认是 `floor(floor(3600 / 300) / 2) * 40 = 240`，因此默认 200 次有效。分母 2 为存储清理与隔离后最终确认预留两轮。该约束只是配置容量检查，不保证吞吐；存储错误、重试和积压会降低实际能力。`GC_SCHEDULE_SECONDS` 不创建 cron，必须与 Wrangler triggers 的实际间隔匹配；默认 `*/5 * * * *`。

`GC_BACKLOG_LIMIT` 在 D1 准入阶段检查待处理上传与垃圾数量，并在定时任务发现到期积压超限时输出诊断。准入关闭返回 `429 GC_BACKLOG_LIMIT_EXCEEDED`；降低发布压力并检查 cron、D1 与 R2，而不是只提高阈值。`CLEANUP_BATCH_LIMIT` 分类别限制会话、速率桶、上传额度与预留清理，不限制总共只清理这么多行，也不代表制品保留策略。

## 固定实现限制

| 项目 | 当前限制 |
|---|---|
| 失败认证 | 同一可信来源 10 分钟窗口最多 20 次；共享 bootstrap、登录、API 与 Maven 认证失败计数 |
| 失败认证桶 | 最多 10000 个；生产来源依赖可信 `CF-Connecting-IP`，不可用时拒绝继续认证限流 |
| 登录 / bootstrap JSON | 各 2048 字节 |
| 仓库管理 JSON | 16384 字节 |
| 令牌创建 JSON | 32768 字节 |
| 校验和 PUT | 4096 字节 |
| 令牌 | service 默认 90 天，admin 默认 365 天；指定期限 1–365 天；最多 32 条授权 |
| 逻辑路径 | 总长 1024 UTF-8 字节，单段 255 字节，最多 32 段 |
| XML | UTF-8，嵌套深度最多 64；拒绝 DOCTYPE 和 ENTITY 声明 |
| 上传操作与额度预留 | 默认 1 小时到期；源租约 5 分钟，每 2 分钟续租 |
| GC | 退役对象宽限 24 小时；租约 15 分钟，隔离 5 分钟；退避基数 1 分钟、上限 1 小时，最多 8 次尝试 |
| 分页 | 仓库、浏览、审计默认 50，最多 100；游标不可自行构造 |
| 静态资源构建检查 | 客户端 JS gzip 总量 60 KiB，CSS gzip 总量 25 KiB |

这些值未全部暴露为环境变量，修改需要代码、迁移或验证同步调整。HTTP `429` 表示准入或限流拒绝，`408`（BODY_READ_TIMEOUT / BODY_TIMEOUT）表示受限请求体读取到期，`413` 表示超过大小限制；存在 `Retry-After` 时按其重试。
