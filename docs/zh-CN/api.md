# HTTP API

[English](../en/api.md) · [客户端](maven.md) · [安全](security.md)

管理端点统一位于 `/api/v1`。仓库管理使用仓库 **ID**，制品 URL 使用仓库 **slug**。应用响应均为 `Cache-Control: no-store`，排查错误时使用 `X-Request-ID` 关联日志。

## API 文档与 OpenAPI

每个实例都在自己的 origin 上提供无需认证的 API 文档：

- 可浏览 API 文档：`https://<host>/api-docs`，仅使用自托管脚本和样式在浏览器中渲染 OpenAPI 文档（不依赖外部 CDN），与站点 Content-Security-Policy 相容。
- 机器可读 OpenAPI 3.1 规格：`https://<host>/openapi.json`（`Content-Type: application/json; charset=utf-8`）。权威静态源文件为 [docs/openapi.json](../openapi.json)，按 System、Management API、Maven 标签组织，包含 `basicAuth`、`bearerAuth`、`sessionCookie` 安全方案、管理 JSON 错误体、Maven 纯文本错误、游标分页及虚拟校验和语义。

修改路由、参数、响应、状态码或错误码时请同步更新该静态规格；worker 测试会验证 `/openapi.json` 与 `/api-docs` 无需认证即可访问，并检查关键路径。

## 认证

发送 `Authorization: Basic <base64(tokenId:secret)>` 或 `Authorization: Bearer tokenId.secret`。无效凭据会导致失败，即使公开仓库原本允许匿名读取。`admin` 是具有仓库与令牌管理权限的角色；`service` 令牌按仓库、路径前缀和 capability 显式授权。`read`、`deploy`、`delete` 相互独立。

前端签发页面支持自定义 token ID、tag、过期单位，并为每个仓库与路径提供独立的 **Read**、**Write** checkbox。Read 对应 `read`，Write 对应 `deploy` 和 `delete`；发布私有制品并读取元数据时应同时勾选。已有 token 保留原授权，API 仍接受三种独立 capability，以便签发更窄的权限。32 条授权限制按展开后的 capability 计算，Read 和 Write 同选占三条。

浏览器登录创建 HttpOnly 会话 cookie。部署环境使用 `__Host-maven_session; Secure; Path=/; SameSite=Lax`，本地使用 `maven_session_dev`。会话寿命不能超过配置 TTL 或令牌到期时间，每次验证都会检查令牌当前到期与撤销状态。

会话认证的写请求必须携带精确的 `Origin: <APP_ORIGIN>` 和登录或 `GET /session` 返回的 `X-CSRF-Token`；登录要求 Origin，但此时无需已有 CSRF token。Authorization 认证的写请求可以省略 Origin，但提供时必须匹配。两种方式都拒绝 `Sec-Fetch-Site: cross-site`。Authorization 优先于 cookie；`DELETE /session` 必须使用会话，因此注销时不要携带 Authorization。

## 端点

下表路径均相对于 `/api/v1`。JSON 使用 `Content-Type: application/json`，可附加 `charset=utf-8`；拒绝非 identity 内容编码。未特别说明时，输入对象和查询参数严格校验。

| 方法与路径 | 权限 | 请求 / 结果 |
|---|---|---|
| `POST /bootstrap` | 初始化秘密，且尚未初始化 | `{ "secret": "…" }`；`201` 返回安装信息与首个 admin 令牌 |
| `POST /session` | 令牌凭据、匹配 Origin | `{ "tokenId": "…", "secret": "…" }`；`200`、cookie、identity、csrfToken、expiresAt |
| `GET /session` | 有效令牌或会话 | `200` 返回身份；header 认证的 CSRF 与到期字段为 null |
| `DELETE /session` | 会话、Origin、CSRF | 删除当前会话并清除 cookie；`204` |
| `GET /repositories` | 匿名可见公开仓库，service 可见授权仓库，admin 可见全部 | `cursor`、`limit`、`includeInactive`；`{ items, nextCursor }`；包含停用仓库仅限 admin |
| `POST /repositories` | admin | 仓库创建 JSON；`201`、Location、ETag、仓库文档 |
| `GET /repositories/:id` | 仓库可见性 / read 授权，或 admin | `200` 仓库文档含 `etag`，同时返回 ETag header |
| `PATCH /repositories/:id` | admin，必须 If-Match | 可编辑字段；`200` 更新后的文档与 ETag |
| `GET /repositories/:id/entries` | 公开匿名读取或授权 read | `prefix`、`cursor`、`limit`；直接子项 `{ items, nextCursor }`；目录条目含 `etag` |
| `GET /repositories/:id/files` | 公开匿名读取或对应路径 read | 必填 `path`；`200` 文件信息含大小、digests、etag |
| `DELETE /repositories/:id/files` | admin，或同时具备 read 与 delete | 精确 `path` 和 If-Match 必填；`204`；文件不存在返回 `404` |
| `DELETE /repositories/:id/directories` | admin，或覆盖该目录的 read 与 delete | 必填非根规范目录 `path` 与 If-Match 目录 ETag；`204`；目录不存在返回 `404`；超过 100 个文件返回 `409 DIRECTORY_TOO_LARGE` |
| `GET /tokens` | admin | `{ items }`，含状态和授权，不含秘密 |
| `POST /tokens` | admin | 令牌创建 JSON；`201` 返回 `{ token, secret }` |
| `POST /tokens/:id/revoke` | admin | 无需请求体；`204`；不能撤销最后一个当前有效管理员 |
| `GET /audit` | admin | `cursor`、`limit`；分页审计事件 |

仓库创建字段为 `slug`、`displayName`、`versionPolicy`（`release`、`snapshot`、`mixed`）、布尔值 `allowRedeploy`，以及可选 `visibility`（`public`、`private`，默认 `private`）。slug 匹配 `[a-z0-9][a-z0-9-]{0,62}`，创建后不可更改。PATCH 接受非空的 `displayName`、`visibility`、`versionPolicy`、`allowRedeploy`、`status` 字段组合；status 为 `active`、`disabled`、`archived`。停用仓库拒绝 Maven 请求；归档不会物理删除制品。

令牌创建字段为必填的 `tag`、`role`（`admin`、`service`）、可选 `tokenId`、可选的 `expiresIn` 与 `expiresUnit`（`hour`、`day`、`week`、`month`、`year`），以及最多 32 条可选 `grants`。自定义 `tokenId` 必须以 `t_` 开头，可包含字母、数字、`_` 或 `-`，总长度不得超过 32 个字符，不另设最短长度。过期字段必须同时提供或同时省略；省略时使用角色默认时长。一个 month 按 30 天计算，year 按 365 天计算，最长有限期限为 365 天。在界面把 `Expires in` 留空或填写 0，并保留单位，即可签发永久令牌。授权格式为 `{ repositoryId, prefix, capability }`；路径区分大小写、按完整段匹配，`""` 覆盖全仓库。admin 不能携带授权规则；service 可无授权，此时没有私有仓库操作权限。admin 默认 365 天、service 默认 90 天。修改凭据或权限应创建替代令牌再撤销旧令牌；没有令牌编辑端点。时间戳均为 Unix 毫秒，永久令牌的响应中 `expiresAt` 为 `null`。

仓库、浏览、审计分页默认 50 条，最多 100 条；保持查询范围，沿 `nextCursor` 读取至 null。游标不可自行构造，绑定对应查询与访问上下文。浏览 prefix 默认根目录 `""`；path 是无前导斜线的仓库逻辑路径，query 值需 URL 编码。

`GET /repositories/:id/entries` 返回的目录条目带有不透明的带引号 `etag`，当该目录下任何文件被发布、替换或删除时都会变化。`DELETE /repositories/:id/directories` 是目录递归删除端点，要求 `path` 为唯一查询参数且是非根规范目录路径，并携带与当前目录 ETag 匹配的 `If-Match`。admin，或同时具备覆盖该目录路径的 `read` 与 `delete` 授权的 service 令牌（此类授权前缀覆盖全部后代文件）可调用；服务端还会在事务内逐个核验后代文件权限。删除是原子的：移除所有后代文件、虚拟校验和视图与子树目录行，将各文件的 upload_operation 标记为 retired 交给后台 GC（不内联删除 R2 对象），并为每个文件写入一条 `delete` 审计事件以及一条 `delete.directory` 事件。前缀相似的兄弟目录、该目录之外的元数据和仓库行不受影响。已存在的空目录携带匹配 ETag 可成功删除；目录不存在返回 `404`，成功删除后重试也返回 `404`。缺少 `If-Match` 返回 `428`，快照后并发变更导致过期返回 `412`，目录包含超过 100 个文件会在任何修改前返回 `409 DIRECTORY_TOO_LARGE`。仓库根目录、`.`/`..`、绝对路径或尾部分隔符、`*`、非法规范路径以及校验和后缀虚拟路径返回 `400`；精确文件路径不是目录（`404`）。仓库仍只支持归档，不支持批量删除。`/browse` UI 只向有权限删除该目录的身份显示文件夹删除入口，并展示包含目录路径与当前目录 ETag 的确认弹窗。

## 初始化与管理流程

初始化仅执行一次，首个管理员秘密仅返回一次；同时创建私有 `releases`（release，禁止重新部署）、`snapshots`（snapshot，允许重新部署）、`private`（mixed，禁止重新部署）仓库。已初始化返回 `409 ALREADY_INITIALIZED`；更改 bootstrap secret 不会重置安装。含秘密响应应直接保存到私有存储；不要开启 shell tracing，也不要将输出写入公共日志。

```sh
# APP_URL and BOOTSTRAP_SECRET must already be set in the private environment.
node --input-type=module -e \
  'process.stdout.write(JSON.stringify({secret:process.env.BOOTSTRAP_SECRET}))' |
  curl --fail-with-body --silent --show-error \
    --header 'Content-Type: application/json' --data-binary @- \
    "$APP_URL/api/v1/bootstrap"
```
初始化后，将返回的管理员 ID 和 secret 注入私有环境。示例另建 `team-releases`，避免与初始化仓库重名；以下 helper 通过 curl 标准输入传递 Authorization，避免出现在进程参数里；`APP_URL` 使用实例 HTTPS origin。

```sh
# Set APP_URL, ADMIN_TOKEN_ID and ADMIN_TOKEN_SECRET through your private environment.
api() {
  printf 'header = "Authorization: Bearer %s.%s"\n' \
    "$ADMIN_TOKEN_ID" "$ADMIN_TOKEN_SECRET" |
    curl --fail-with-body --silent --show-error --config - "$@"
}

api "$APP_URL/api/v1/repositories" \
  --header 'Content-Type: application/json' \
  --data '{"slug":"team-releases","displayName":"Private releases","visibility":"private","versionPolicy":"release","allowRedeploy":false}'

# Set REPOSITORY_ID to the returned id, not the slug.
api "$APP_URL/api/v1/tokens" \
  --header 'Content-Type: application/json' \
  --data "{\"tokenId\":\"t_KuayueMavenCi001\",\"tag\":\"CI publisher\",\"role\":\"service\",\"expiresIn\":30,\"expiresUnit\":\"day\",\"grants\":[{\"repositoryId\":\"$REPOSITORY_ID\",\"prefix\":\"com/acme\",\"capability\":\"read\"},{\"repositoryId\":\"$REPOSITORY_ID\",\"prefix\":\"com/acme\",\"capability\":\"deploy\"}]}"

api "$APP_URL/api/v1/repositories/$REPOSITORY_ID"

# Set REPOSITORY_ETAG to the exact quoted ETag from the preceding response.
api "$APP_URL/api/v1/repositories/$REPOSITORY_ID" \
  --request PATCH --header 'Content-Type: application/json' \
  --header "If-Match: $REPOSITORY_ETAG" --data '{"status":"disabled"}'

# Set TOKEN_ID_TO_REVOKE to the service token id to retire.
api "$APP_URL/api/v1/tokens/$TOKEN_ID_TO_REVOKE/revoke" --request POST
```
如需仓库响应 header，可给 GET 添加 curl `--include`，也可直接复制响应文档中的 `etag`。新 service 秘密应立即保存，后续列表无法取回。消费令牌仅授予 `read`，删除权限单独分配。撤销管理员前保证另一个管理员仍有效。

## Maven HTTP 端点

| 方法 | 路径 / 行为 | 权限 |
|---|---|---|
| `GET`、`HEAD` | `/maven/:slug/<logical-path>`；制品字节或虚拟校验和；`200`、条件 `304`、单区间 `206` | read，或公开仓库匿名读取 |
| `PUT` | 同一存储文件路径；新建 `201`、相同制品幂等成功或元数据替换 `204`、不可变制品内容冲突 `409` | deploy |
| `PUT` | `.md5`、`.sha1`、`.sha256`、`.sha512` 后缀；校验当前父文件；`204` | 父路径 deploy |
| `DELETE` | 精确存储文件路径；`204`；无 If-Match 时不存在也返回 `204` | delete；If-Match 可选 |
| `GET` | `/healthz`；`{ "status": "ok" }` | 无需认证，但仍执行配置与传输校验 |

`/maven` 目录请求不列出条目，应使用 `/browse` UI 或管理 entries API。`/browse` 目录列表只对同时拥有 `read` 和 `delete` 权限的身份（或管理员）显示逐文件与逐目录删除入口，文件详情页保留相同的显式 ETag 确认。Maven DELETE 始终只针对单个精确文件；目录递归删除仅通过管理 API `/repositories/:id/directories` 与 `/browse` 文件夹操作提供，仓库本身不支持批量删除，归档仓库也不会移除制品。校验和不能单独删除（`405`），删除父文件会使虚拟校验和消失。Maven DELETE 只要求 `delete`；管理 API 删除要求 `read`、`delete` 和条件匹配。Maven PUT 接受 `If-Match` 或仅创建的 `If-None-Match: *`，不要同时使用。读取支持 ETag 和日期条件；无效或不可满足的区间可返回 `416`。不可变性与元数据并发规则见[客户端](maven.md)。

## 错误

管理错误格式：

```json
{"error":{"code":"FORBIDDEN","message":"…","requestId":"req_…"}}
```

Maven 错误是含稳定错误码和请求 ID 的纯文本，HEAD 无响应体；Maven `401` 通过 `WWW-Authenticate` 声明 Basic 认证。不同端点错误码可能不同，应按状态与 code 处理，不依赖自然语言 message。

| 状态 | 常见错误码 / 含义 | 处理 |
|---|---|---|
| `400` | INVALID_INPUT、INVALID_TOKEN_INPUT、INVALID_REQUEST、INVALID_JSON、INVALID_HEADER、HTTPS_REQUIRED | 修正输入或传输 |
| `401` | AUTHENTICATION_REQUIRED、INVALID_AUTHENTICATION、TOKEN_INVALID、INVALID_BOOTSTRAP_SECRET | 使用当前有效凭据 |
| `403` | FORBIDDEN、ADMIN_REQUIRED、SESSION_REQUIRED | 检查授权、角色、Origin、CSRF 或会话方式 |
| `404` | NOT_FOUND、TOKEN_NOT_FOUND | 检查身份、有效仓库和路径；不可见资源可能隐藏 |
| `405` | METHOD_NOT_ALLOWED | 遵守 Allow；不支持单独删除校验和 |
| `408` | BODY_READ_TIMEOUT、BODY_TIMEOUT | 受限请求体读取超过截止时间 |
| `409` | ALREADY_INITIALIZED、SLUG_CONFLICT、LAST_ADMIN、WRITE_CONFLICT、CHECKSUM_MISMATCH、OPERATION_EXPIRED、DIRECTORY_TOO_LARGE | 解决初始化、身份、生命周期、发布、校验和或目录规模冲突 |
| `412` | PRECONDITION_FAILED、REPOSITORY_REVISION_MISMATCH | 先读取当前状态，再决定是否重试 |
| `413` | BODY_TOO_LARGE、METADATA_TOO_LARGE | 缩小请求到配置上限以内 |
| `416` | 不可满足或不支持的区间 | 请求支持的区间或完整文件 |
| `422` | INVALID_METADATA、INVALID_MAVEN_LAYOUT、VERSION_POLICY_VIOLATION | 修正内容、坐标或版本策略 |
| `428` | PRECONDITION_REQUIRED | If-Match 携带当前带引号的 ETag |
| `429` | AUTHENTICATION_RATE_LIMITED、ACTIVE_SESSION_LIMIT、SESSION_CREATE_RATE_LIMITED、BODY_ADMISSION_EXCEEDED、METADATA_ADMISSION_EXCEEDED、UPLOAD_REPOSITORY_BYTES_EXCEEDED、UPLOAD_TOKEN_BYTES_EXCEEDED、UPLOAD_REPOSITORY_WRITES_EXCEEDED、UPLOAD_TOKEN_WRITES_EXCEEDED、GC_BACKLOG_LIMIT_EXCEEDED | 存在 Retry-After 时遵守，并降低负载 |
| `500` | INTERNAL_ERROR、认证或会话完整性错误 | 通过请求 ID 检查服务端完整性 |
| `503` | CONFIGURATION_UNAVAILABLE、认证 / 目录 / 存储不可用 | 检查配置和依赖，恢复后退避重试 |
