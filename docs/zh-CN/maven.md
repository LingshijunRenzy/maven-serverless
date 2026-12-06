# Maven 与 Gradle 客户端

[English](../en/maven.md) · [API](api.md) · [配置](configuration.md)

仓库基础地址为 `https://<host>/maven/<repository-slug>`。示例中的 `repo.example.com`、`releases`、`snapshots` 需要替换为管理员创建的有效仓库。发行版仓库使用 `versionPolicy=release`，快照仓库使用 `versionPolicy=snapshot`。

## 凭据与授权

Basic 认证使用**令牌 ID 作为用户名、secret 作为密码**（`tokenId:secret`）；HTTP 客户端也可发送 `Authorization: Bearer tokenId.secret`。单独的 secret 不是完整凭据。

消费依赖需要 `read`；发布令牌建议分别授予 `read` 和 `deploy`，因为 Maven、Gradle 发布时需要读取元数据。两者互不包含，`delete` 也是独立权限。授权绑定仓库 ID 和最小可用组路径，例如 `com/acme`；空前缀表示整个仓库。仅覆盖单个 artifact 的前缀可能无法读取上级元数据。

前端签发表单提供 Read 和 Write；同时勾选可发布并读取私有制品，Write 也包含删除权限。如果发布者不应删除制品，可通过 API 只签发 `read` 和 `deploy` 两项授权。

通过终端的秘密管理工具或 CI secret 环境注入 `MAVEN_TOKEN_ID`、`MAVEN_TOKEN_SECRET`。依赖构建使用消费令牌，发布任务使用发布令牌。秘密、展开凭据后的 settings、私有 Gradle properties、签名私钥不得进入 Git 或日志，也不要将凭据放入 URL 或命令行属性。

## Maven settings.xml

保存到用户 Maven 配置（通常是 `~/.m2/settings.xml`），或保存到私有文件后用 `mvn --settings` 指定。server ID 必须与 POM 中的 ID 完全一致。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<settings xmlns="http://maven.apache.org/SETTINGS/1.2.0"
          xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
          xsi:schemaLocation="http://maven.apache.org/SETTINGS/1.2.0 https://maven.apache.org/xsd/settings-1.2.0.xsd">
  <servers>
    <server>
      <id>private-releases</id>
      <username>${env.MAVEN_TOKEN_ID}</username>
      <password>${env.MAVEN_TOKEN_SECRET}</password>
    </server>
    <server>
      <id>private-snapshots</id>
      <username>${env.MAVEN_TOKEN_ID}</username>
      <password>${env.MAVEN_TOKEN_SECRET}</password>
    </server>
  </servers>
</settings>
```

## Maven pom.xml

将以下元素加入已有 `<project>`。`distributionManagement` 指定发布目的地，`repositories` 指定依赖来源；保留项目原有坐标、依赖和 deploy 插件配置。

```xml
<distributionManagement>
  <repository>
    <id>private-releases</id>
    <url>https://repo.example.com/maven/releases</url>
  </repository>
  <snapshotRepository>
    <id>private-snapshots</id>
    <url>https://repo.example.com/maven/snapshots</url>
  </snapshotRepository>
</distributionManagement>

<repositories>
  <repository>
    <id>private-releases</id>
    <url>https://repo.example.com/maven/releases</url>
    <releases><enabled>true</enabled></releases>
    <snapshots><enabled>false</enabled></snapshots>
  </repository>
  <repository>
    <id>private-snapshots</id>
    <url>https://repo.example.com/maven/snapshots</url>
    <releases><enabled>false</enabled></releases>
    <snapshots><enabled>true</enabled><updatePolicy>always</updatePolicy></snapshots>
  </repository>
</repositories>
```

```sh
mvn --settings ~/.m2/settings.xml verify
mvn --settings ~/.m2/settings.xml deploy
```

第一条执行项目构建，第二条发布。项目版本以 `-SNAPSHOT` 结尾时，Maven 选择 `snapshotRepository`。`updatePolicy=always` 更频繁检查快照元数据，可按实际更新频率调整。

## Gradle Kotlin DSL

以下 `build.gradle.kts` 同时配置消费与发布；按项目调整坐标和依赖，使用项目自己的 Gradle Wrapper 执行。

```kotlin
import org.gradle.authentication.http.BasicAuthentication

plugins {
    `java-library`
    `maven-publish`
}

group = "com.acme"
version = "1.0.0"

val repositoryTokenId = providers.environmentVariable("MAVEN_TOKEN_ID")
val repositoryTokenSecret = providers.environmentVariable("MAVEN_TOKEN_SECRET")

repositories {
    mavenCentral()
    maven {
        name = "privateReleases"
        url = uri("https://repo.example.com/maven/releases")
        credentials {
            username = repositoryTokenId.get()
            password = repositoryTokenSecret.get()
        }
        authentication { create<BasicAuthentication>("basic") }
        mavenContent { releasesOnly() }
    }
    maven {
        name = "privateSnapshots"
        url = uri("https://repo.example.com/maven/snapshots")
        credentials {
            username = repositoryTokenId.get()
            password = repositoryTokenSecret.get()
        }
        authentication { create<BasicAuthentication>("basic") }
        mavenContent { snapshotsOnly() }
    }
}

publishing {
    publications {
        create<MavenPublication>("mavenJava") {
            from(components["java"])
        }
    }
    repositories {
        maven {
            name = "privatePublish"
            url = uri(
                if (version.toString().endsWith("-SNAPSHOT"))
                    "https://repo.example.com/maven/snapshots"
                else
                    "https://repo.example.com/maven/releases"
            )
            credentials {
                username = repositoryTokenId.get()
                password = repositoryTokenSecret.get()
            }
            authentication { create<BasicAuthentication>("basic") }
        }
    }
}
```

```sh
./gradlew build
./gradlew publish
```

显式 `BasicAuthentication` 支持预先发送凭据。回环开发之外使用 HTTPS；本地 HTTP 测试只应在对应本地仓库显式设置 `isAllowInsecureProtocol = true`。排查快照客户端缓存时，可运行 `./gradlew --refresh-dependencies build`。

## 发布行为

- 制品遵循 `group/artifact/version/file` Maven 布局，支持 POM、JAR、classifier、AAR、BOM POM 和签名附件。
- `allowRedeploy=false` 时，已有制品路径的字节不可替换：SHA-256 相同视为幂等成功，不同内容返回 `409 WRITE_CONFLICT`。快照制品路径也遵守该规则；带时间戳的快照通常创建新路径。持有删除权限仍可显式删除。
- 精确的 `maven-metadata.xml` 及其 `.asc` 附件可替换，不受 `allowRedeploy` 限制。元数据经过大小受限的 UTF-8 XML 校验后按**原始字节**保存，包括 BOM、换行、空白和未知字段；服务端不合并版本列表、不重新生成 XML。
- 同一仓库、同一 **groupId:artifactId** 的所有 CI 发布任务必须串行，覆盖不同版本和不同构建工具。多个 PUT 不组成一次整体发布事务，无条件替换元数据可能覆盖另一发布者的更新。自定义客户端可使用条件写，但标准发布仍需要串行。
- 制品上限为 64 MiB，元数据上限为 1 MiB，也可配置得更低。上传额度和 GC 积压限制同样生效，见[配置](configuration.md)。
- `.md5`、`.sha1`、`.sha256`、`.sha512` 是根据已提交字节生成的虚拟校验和资源。PUT 校验当前父文件后返回 `204`，不保存独立 sidecar。签名文件会保存，但服务端不验证其密码学签名。
- 私有仓库的 GET、HEAD 需要 `read`；公开仓库可经 Worker 匿名读取。下载支持条件请求和单个字节区间。应用响应使用 `Cache-Control: no-store`；Maven、Gradle 本地缓存仍按客户端规则工作。

## 常见错误

`401` 表示凭据缺失、无效、到期或被撤销；`403` 表示缺少权限，或触发 Origin/CSRF 限制；`404` 可能是仓库停用、私有仓库不可见或路径不存在。`409` 表示发布冲突，应发布新的发行版本。`422` 表示元数据、Maven 布局、版本策略或校验和不符合要求。遇到 `429` 时遵守响应中存在的 `Retry-After`，并降低并发，见 [API 错误](api.md#错误)。

官方参考：[Maven settings](https://maven.apache.org/settings.html)、[Maven POM](https://maven.apache.org/pom.html)、[Gradle 仓库认证](https://docs.gradle.org/current/userguide/supported_repository_protocols.html)、[Gradle Maven Publish](https://docs.gradle.org/current/userguide/publishing_maven.html)。
