# Maven and Gradle clients

[简体中文](../zh-CN/maven.md) · [API](api.md) · [Configuration](configuration.md)

The repository base URL is `https://<host>/maven/<repository-slug>`. The examples use `repo.example.com`, `releases`, and `snapshots`; replace them with active repositories created by an administrator. Configure release repositories with `versionPolicy=release`, and snapshot repositories with `versionPolicy=snapshot`.

## Credentials and grants

Basic authentication uses **token ID as username and secret as password** (`tokenId:secret`). HTTP clients may alternatively send `Authorization: Bearer tokenId.secret`. The secret alone is not a credential.

Consumers need `read`. Publishers should receive separate `read` and `deploy` grants because Maven and Gradle read metadata while publishing. Neither capability implies the other; `delete` is independent. Scope grants to the repository ID and the smallest usable group path, such as `com/acme`; use the empty prefix only for repository-wide access. An artifact-specific prefix may exclude parent metadata that the client needs.

The browser token form exposes Read and Write. Select both for publishing and reading private artifacts; Write also permits deletion. If a publisher must not delete artifacts, issue the narrower `read` and `deploy` grants through the API.

Inject `MAVEN_TOKEN_ID` and `MAVEN_TOKEN_SECRET` through your shell's secret manager or CI secret environment. Use a consumer token for dependency builds and a publisher token for publishing jobs. Keep secrets, rendered settings files, private Gradle properties, and signing keys out of Git and logs. Do not place credentials in repository URLs or command-line properties.

## Maven settings.xml

Save this in your user Maven settings file (normally `~/.m2/settings.xml`), or in a private file passed through `mvn --settings`. The server IDs must exactly match the IDs in the POM.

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

Add these elements under your existing `<project>`. `distributionManagement` selects publishing destinations; `repositories` selects dependency sources. Keep your project's coordinates, dependencies, and deploy plugin configuration alongside them.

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

The first command runs the project's build; the second publishes it. If the project declares a snapshot version, Maven selects `snapshotRepository`. `updatePolicy=always` checks snapshot metadata frequently; adjust it to your freshness needs.

## Gradle Kotlin DSL

This `build.gradle.kts` example configures consumption and publication. Adapt the coordinates and dependency declarations to your project; run with your project's Gradle Wrapper.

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

Explicit `BasicAuthentication` supports preemptive credentials. Use HTTPS outside loopback development; a local HTTP test requires an explicit `isAllowInsecureProtocol = true` on the local repository only. For changing snapshots, `./gradlew --refresh-dependencies build` can help diagnose stale client caches.

## Publication behavior

- Artifacts use the Maven `group/artifact/version/file` layout, including POMs, JARs, classifiers, AARs, BOM POMs, and signature attachments.
- With `allowRedeploy=false`, a path's existing artifact bytes are immutable: identical SHA-256 content is accepted idempotently, different content returns `409 WRITE_CONFLICT`. This applies to snapshot artifact paths too; timestamped snapshots normally create new paths. Explicit deletion remains possible with a delete grant.
- Exact `maven-metadata.xml` and its `.asc` attachment are replaceable regardless of `allowRedeploy`. Metadata is validated as bounded UTF-8 XML and stored as its **original bytes**, including BOM, line endings, whitespace, and unknown fields. The server does not merge versions or regenerate XML.
- Serialize all CI publishers for the same repository and **groupId:artifactId**, across versions and build systems. Separate PUTs do not form a single publication transaction; unconditional metadata replacement can lose another publisher's updates. Conditional HTTP writes help custom clients, but standard publishing still needs serialization.
- Artifacts are limited to 64 MiB and metadata to 1 MiB, or lower configured limits. Upload quotas and GC backlog admission also apply; see [Configuration](configuration.md).
- `.md5`, `.sha1`, `.sha256`, and `.sha512` are virtual checksum resources derived from committed bytes. PUT verifies a checksum against the current parent and returns `204`; it does not store a sidecar. Signature files are stored but are not cryptographically verified by the server.
- GET and HEAD require `read` on private repositories; public repositories permit anonymous reads through the Worker. Downloads support conditional requests and single byte ranges. All application responses use `Cache-Control: no-store`; local Maven and Gradle caches still follow client rules.

## Common failures

`401` indicates missing, invalid, expired, or revoked credentials. `403` indicates an absent capability or an Origin/CSRF restriction. `404` can mean an inactive repository, an unavailable private repository, or a missing path. `409` indicates a conflicting publication; publish a new release version instead of replacing an existing release. `422` indicates invalid metadata, an invalid Maven layout, a version-policy violation, or a checksum mismatch. For `429`, respect `Retry-After` when present and reduce concurrency; see [API errors](api.md#errors).

Official references: [Maven settings](https://maven.apache.org/settings.html), [Maven POM](https://maven.apache.org/pom.html), [Gradle repository authentication](https://docs.gradle.org/current/userguide/supported_repository_protocols.html), [Gradle Maven Publish](https://docs.gradle.org/current/userguide/publishing_maven.html).
