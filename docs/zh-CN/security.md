# 安全模型

[English](../en/security.md) · [漏洞报告政策](../../SECURITY.zh-CN.md) · [配置](configuration.md) · [运维](operations.md)

Worker 是访问边界。Hono 路由使用 D1 认证和授权，R2 提供私有对象存储；D1 决定每个逻辑路径发布哪个对象。不得通过 R2 公开开发 URL、公开自定义域名或其他未认证网关暴露桶，即使仓库标记为 public。公开读取是由 Worker 执行的应用策略。

## 认证与权限

令牌包含 ID 和密码学随机 secret。Basic 使用 `tokenId:secret`，Bearer 使用 `tokenId.secret`。D1 保存绑定令牌 ID 的 SHA-256 摘要，不保存可取回的 secret。新秘密仅在创建响应中出现一次，没有秘密查询端点。凭据不得放入浏览器存储、提交文件、URL、追踪或日志。

service 授权组合仓库 ID、区分大小写的规范路径前缀和一个 `read`、`deploy` 或 `delete` capability。前缀按完整段匹配：`com/acme` 覆盖 `com/acme/demo`，不覆盖 `com/acmecorp`。权限相互独立；消费需要 read，标准发布需要 read/deploy，删除单独授予。admin 是可以管理仓库、令牌并操作仓库的高权限角色，日常 CI 发布不应使用管理员凭据。

当前实现通过普通 D1 binding 读取鉴权与发布指针，未启用副本读取会话，因此这些读取走 primary。修改适配器时必须保持这条一致性边界。鉴权不可用、授权状态损坏或配置无效应失败关闭；不能引入延长已撤销访问的正向授权缓存或公开降级。

## 浏览器会话、Origin 与 CSRF

部署会话使用 Secure、HttpOnly、仅当前 host 的 `__Host-maven_session` cookie，Path=/、SameSite=Lax；本地 HTTP 使用 `maven_session_dev`。会话最多八小时，也不能超过所属令牌剩余寿命；每次验证检查当前到期与撤销。

会话写请求需要精确匹配配置的 Origin 与有效 `X-CSRF-Token`，登录在创建会话前要求匹配 Origin。header 认证写请求为兼容 CLI 可省略 Origin，但提供时必须匹配；跨站 fetch 写请求被拒绝。header 凭据优先于 cookie，cookie 不会放宽错误 header 或缺失的授权。

失败认证按可信来源限流，会话创建速率与活跃会话数另行限制。生产来源依赖 Cloudflare 的可信客户端 IP header；增加前置网关时必须维护信任边界。这些限制只控制具体资源压力，不能替代账户级流量防护。

## 发布与解析

上传先写入唯一 R2 key，再由 D1 提交逻辑路径指针。最终发布事务 guard 重新检查仓库 revision/status、deploy 授权、令牌当前撤销与到期、上传操作到期、源租约交接和写条件；到期按 D1 语句执行时间检查。令牌在上传期间到期或撤销后，不能仅凭最初认证成功发布新指针。撤销不会强制召回已经开始传输的下载。

禁止重新部署时，相同制品字节幂等成功，不同字节冲突。精确元数据与其签名附件允许替换；XML 原字节保存且不合并。同一仓库/groupId/artifactId 发布必须串行，避免元数据互相覆盖。发布事务按文件执行，不是多文件发行事务，也不提供签名发行保证；独立 delete 授权仍可删除。

元数据仅接受受限 UTF-8 XML，拒绝 DOCTYPE/ENTITY，关闭实体处理并限制嵌套。制品最多 64 MiB、元数据最多 1 MiB，配置可进一步降低；准入、上传额度、源租约和受限维护额外控制资源消耗。签名附件只保存，不做密码学验证。MD5/SHA-1 兼容校验和不证明发布者身份，应按自身供应链策略验证可信签名或更强摘要。

## 传输与响应

staging、production 要求 HTTPS；Cloudflare 提供 TLS 版本信息时，仅接受 TLS 1.2 或 1.3。Worker 不将可伪造的 forwarded-protocol header 视为安全传输证明。部署响应带 `max-age=31536000; includeSubDomains` HSTS，运维应确保受影响子域支持 HTTPS。

应用响应使用 no-store 和 same-origin 资源策略；制品响应使用安全内容 header，浏览与管理和原始制品下载分离。不能削弱 Worker-first 静态资源路由，也不能新增绕过私有路径认证的代理缓存。Maven/Gradle 客户端缓存仍由客户端负责。

## 实例运维责任

模板不会自动创建云资源，也不保证部署实例的安全。实例运营者负责域名/TLS、R2 私有访问、D1/R2 权限、环境隔离、云与 CI 秘密、备份、恢复验证、监控、令牌轮换、保留/删除和依赖升级。需要结合 Cloudflare 限额与成本，应用额度不是账单硬上限。

D1 回滚可能恢复旧的撤销前凭据或会话。应在回滚集合之外保存撤销记录，重新开放流量前重放并清空恢复的全部会话；隔离且一致的 D1+R2 恢复见[运维](operations.md)。上游实现漏洞按 [SECURITY.zh-CN.md](../../SECURITY.zh-CN.md) 报告，实例配置泄露向该实例运营者报告。
