# 第三方许可与来源归属

[English](THIRD_PARTY_NOTICES.md) · [致谢](docs/zh-CN/credits.md)

Maven Serverless 的原创代码采用 [MIT 许可证](LICENSE)，
版权声明为 Copyright (c) 2026 Lingshi。
第三方组件保留各自的许可证与版权声明。

原始法律文本保存在 [third-party-licenses](third-party-licenses/) 中，未作翻译。
[sources.json](third-party-licenses/sources.json)
记录文本来源、版本、提交与 SHA-256 校验值。

## 运行时依赖

Hono 提供 HTTP 路由与服务端界面渲染，fast-xml-parser 处理 Maven XML 元数据，
Zod 校验应用输入，Lucide 提供与框架无关的 SVG 图标。它们均为实际运行时依赖。

| 组件 | 版本 | 公开上游 | 许可证与原文 |
| --- | --- | --- | --- |
| Hono | 4.13.23 | [honojs/hono](https://github.com/honojs/hono) | MIT · [LICENSE](third-party-licenses/hono/LICENSE) |
| fast-xml-parser | 5.12.1 | [NaturalIntelligence/fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) | MIT · [LICENSE](third-party-licenses/fast-xml-parser/LICENSE) |
| Zod | 4.6.7 | [colinhacks/zod](https://github.com/colinhacks/zod) | MIT · [LICENSE](third-party-licenses/zod/LICENSE) |
| Lucide | 1.87.0 | [lucide-icons/lucide](https://github.com/lucide-icons/lucide) | ISC · [LICENSE](third-party-licenses/lucide/LICENSE) |

原始版权声明包括：

- Hono：`Copyright (c) 2021 - present, Yusuke Wada and Hono contributors`
- fast-xml-parser：`Copyright (c) 2017 Amit Kumar Gupta`
- Zod：`Copyright (c) 2025 Colin McDonnell`
- Lucide：`Copyright (c) 2026 Lucide Icons and Contributors`

fast-xml-parser 的依赖树包含以下采用 MIT 许可证的组件。

| 组件 | 版本 | 公开上游 | 原文 |
| --- | --- | --- | --- |
| @nodable/entities | 3.1.0 | [nodable/val-parsers](https://github.com/nodable/val-parsers) | [LICENSE](third-party-licenses/nodable-entities/LICENSE) |
| fast-xml-builder | 1.3.2 | [NaturalIntelligence/fast-xml-builder](https://github.com/NaturalIntelligence/fast-xml-builder) | [LICENSE](third-party-licenses/fast-xml-builder/LICENSE) |
| is-unsafe | 2.0.3 | [NaturalIntelligence/is-unsafe](https://github.com/NaturalIntelligence/is-unsafe) | [LICENSE](third-party-licenses/is-unsafe/LICENSE) |
| path-expression-matcher | 1.6.2 | [NaturalIntelligence/path-expression-matcher](https://github.com/NaturalIntelligence/path-expression-matcher) | [LICENSE](third-party-licenses/path-expression-matcher/LICENSE) |
| strnum | 2.5.1 | [NaturalIntelligence/strnum](https://github.com/NaturalIntelligence/strnum) | [LICENSE](third-party-licenses/strnum/LICENSE) |
| anynum | 1.0.1 | [NaturalIntelligence/anynum](https://github.com/NaturalIntelligence/anynum) | [LICENSE](third-party-licenses/anynum/LICENSE) |
| xml-naming | 0.3.1 | [NaturalIntelligence/xml-naming](https://github.com/NaturalIntelligence/xml-naming) | [LICENSE](third-party-licenses/xml-naming/LICENSE) |

@nodable/entities 的许可证原文取自上游提交
[`ac48e7ea591da372be023a481875c747535812b3`](https://github.com/nodable/val-parsers/blob/ac48e7ea591da372be023a481875c747535812b3/LICENSE)。

path-expression-matcher 的许可证仅写有 `Copyright (c) 2024`，此处不补写版权人姓名。

## 架构与协议参考

serverless-registry 为 Workers 与 R2 仓库实现提供架构参考，
Reposilite 为 Maven 仓库架构与协议行为提供参考。
这两个项目不是运行时依赖，其源码树不随模板分发。
Hono 同时提供框架用法参考。

| 参考项目 | 公开上游 | 许可证与原文 |
| --- | --- | --- |
| Hono | [honojs/hono](https://github.com/honojs/hono) | MIT · [LICENSE](third-party-licenses/hono/LICENSE) |
| serverless-registry | [cloudflare/serverless-registry](https://github.com/cloudflare/serverless-registry) | Apache-2.0 · [LICENSE](third-party-licenses/serverless-registry/LICENSE) |
| Reposilite | [dzikoysk/reposilite](https://github.com/dzikoysk/reposilite) | Apache-2.0 · [LICENSE](third-party-licenses/reposilite/LICENSE) |

许可证原文的来源提交：

- Hono：[`717dc17cb80bff270ddc557614fe3c3e1b916a1f`](https://github.com/honojs/hono/blob/717dc17cb80bff270ddc557614fe3c3e1b916a1f/LICENSE)
- serverless-registry：[`a73605d6d5587286eb9cfcb910148f7d1423f218`](https://github.com/cloudflare/serverless-registry/blob/a73605d6d5587286eb9cfcb910148f7d1423f218/LICENSE)
- Reposilite：[`14718d44fed35ea6ac5d7d44b4295583c8521fd9`](https://github.com/dzikoysk/reposilite/blob/14718d44fed35ea6ac5d7d44b4295583c8521fd9/LICENSE)

## 随模板分发的 Gradle Wrapper

上游为 [gradle/gradle](https://github.com/gradle/gradle)，固定版本为 **9.8.2**。
`tests/fixtures/gradle/` 下的 `auth-probe`、`bom`、`consumer`、`publisher` 四组夹具
分发 `gradlew`、`gradlew.bat` 与 `gradle/wrapper/gradle-wrapper.jar`，
这些文件采用 **Apache-2.0**。
本项目的 MIT 许可证不将这些文件重新许可为 MIT。

Wrapper 清单将 Gradle, Inc. 标为实现供应方，
并声明 `SPDX-License-Identifier: Apache-2.0`。

原始许可证、清单与版权文本：

- [Wrapper LICENSE](third-party-licenses/gradle-wrapper/LICENSE)
- [Wrapper 清单](third-party-licenses/gradle-wrapper/MANIFEST.MF)
- [gradlew 文件头](third-party-licenses/gradle-wrapper/gradlew-COPYRIGHT.txt)：`Copyright © 2015 the original authors.`
- [gradlew.bat 文件头](third-party-licenses/gradle-wrapper/gradlew.bat-COPYRIGHT.txt)：`Copyright 2015 the original author or authors.`
- [GradleWrapperMain 文件头](third-party-licenses/gradle-wrapper/GradleWrapperMain-COPYRIGHT.txt)：`Copyright 2007 the original author or authors.`，取自上游版本 `v9.8.2`。
- [Gradle 分发包 LICENSE](third-party-licenses/gradle-wrapper/distribution/LICENSE) 与 [NOTICE](third-party-licenses/gradle-wrapper/distribution/NOTICE)

夹具运行时下载 [Gradle 9.8.2 二进制分发包](https://services.gradle.org/distributions/gradle-9.8.2-bin.zip)。
完整分发包不随模板分发，其 LICENSE 与 NOTICE
适用于分发包及其包含的组件，
不表示这些组件都内嵌于 Wrapper JAR。

## 再分发与关联声明

再分发第三方组件时，应保留其适用的许可证与版权声明，
包括采用 Apache-2.0 的 Gradle Wrapper。

引用或依赖第三方项目，不表示其维护者为 Maven Serverless
提供背书、赞助、支持或担保。
