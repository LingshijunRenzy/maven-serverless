# Third-party notices

[简体中文](THIRD_PARTY_NOTICES.zh-CN.md) · [Credits](docs/en/credits.md)

Maven Serverless's original code is licensed under the [MIT License](LICENSE),
Copyright (c) 2026 Lingshi. Third-party components retain their own licenses
and copyright notices.

Original legal texts are preserved without translation in
[third-party-licenses](third-party-licenses/). [sources.json](third-party-licenses/sources.json)
records their sources, versions, revisions, and SHA-256 checksums.

## Runtime dependencies

Hono provides HTTP routing and server-rendered UI, fast-xml-parser handles Maven
XML metadata, Zod validates application inputs, and Lucide supplies the
framework-independent SVG icons. These are runtime dependencies.

| Component | Version | Public upstream | License and original text |
| --- | --- | --- | --- |
| Hono | 4.13.23 | [honojs/hono](https://github.com/honojs/hono) | MIT · [LICENSE](third-party-licenses/hono/LICENSE) |
| fast-xml-parser | 5.12.1 | [NaturalIntelligence/fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) | MIT · [LICENSE](third-party-licenses/fast-xml-parser/LICENSE) |
| Zod | 4.6.7 | [colinhacks/zod](https://github.com/colinhacks/zod) | MIT · [LICENSE](third-party-licenses/zod/LICENSE) |
| Lucide | 1.87.0 | [lucide-icons/lucide](https://github.com/lucide-icons/lucide) | ISC · [LICENSE](third-party-licenses/lucide/LICENSE) |

Their original copyright notices include:

- Hono: `Copyright (c) 2021 - present, Yusuke Wada and Hono contributors`
- fast-xml-parser: `Copyright (c) 2017 Amit Kumar Gupta`
- Zod: `Copyright (c) 2025 Colin McDonnell`
- Lucide: `Copyright (c) 2026 Lucide Icons and Contributors`

The fast-xml-parser dependency tree includes the following MIT-licensed packages.

| Component | Version | Public upstream | Original text |
| --- | --- | --- | --- |
| @nodable/entities | 3.1.0 | [nodable/val-parsers](https://github.com/nodable/val-parsers) | [LICENSE](third-party-licenses/nodable-entities/LICENSE) |
| fast-xml-builder | 1.3.2 | [NaturalIntelligence/fast-xml-builder](https://github.com/NaturalIntelligence/fast-xml-builder) | [LICENSE](third-party-licenses/fast-xml-builder/LICENSE) |
| is-unsafe | 2.0.3 | [NaturalIntelligence/is-unsafe](https://github.com/NaturalIntelligence/is-unsafe) | [LICENSE](third-party-licenses/is-unsafe/LICENSE) |
| path-expression-matcher | 1.6.2 | [NaturalIntelligence/path-expression-matcher](https://github.com/NaturalIntelligence/path-expression-matcher) | [LICENSE](third-party-licenses/path-expression-matcher/LICENSE) |
| strnum | 2.5.1 | [NaturalIntelligence/strnum](https://github.com/NaturalIntelligence/strnum) | [LICENSE](third-party-licenses/strnum/LICENSE) |
| anynum | 1.0.1 | [NaturalIntelligence/anynum](https://github.com/NaturalIntelligence/anynum) | [LICENSE](third-party-licenses/anynum/LICENSE) |
| xml-naming | 0.3.1 | [NaturalIntelligence/xml-naming](https://github.com/NaturalIntelligence/xml-naming) | [LICENSE](third-party-licenses/xml-naming/LICENSE) |

The @nodable/entities license is retained from upstream revision
[`ac48e7ea591da372be023a481875c747535812b3`](https://github.com/nodable/val-parsers/blob/ac48e7ea591da372be023a481875c747535812b3/LICENSE).

The path-expression-matcher license says only `Copyright (c) 2024`; no holder's name is added.

## Architecture and protocol references

serverless-registry is a reference for registry architecture on Workers and R2;
Reposilite is a reference for Maven repository architecture and protocol behavior.
These two projects are not runtime dependencies and their source trees are not
included in the template distribution. Hono is also a framework usage reference.

| Reference | Public upstream | License and original text |
| --- | --- | --- |
| Hono | [honojs/hono](https://github.com/honojs/hono) | MIT · [LICENSE](third-party-licenses/hono/LICENSE) |
| serverless-registry | [cloudflare/serverless-registry](https://github.com/cloudflare/serverless-registry) | Apache-2.0 · [LICENSE](third-party-licenses/serverless-registry/LICENSE) |
| Reposilite | [dzikoysk/reposilite](https://github.com/dzikoysk/reposilite) | Apache-2.0 · [LICENSE](third-party-licenses/reposilite/LICENSE) |

Source revisions for these license texts:

- Hono: [`717dc17cb80bff270ddc557614fe3c3e1b916a1f`](https://github.com/honojs/hono/blob/717dc17cb80bff270ddc557614fe3c3e1b916a1f/LICENSE)
- serverless-registry: [`a73605d6d5587286eb9cfcb910148f7d1423f218`](https://github.com/cloudflare/serverless-registry/blob/a73605d6d5587286eb9cfcb910148f7d1423f218/LICENSE)
- Reposilite: [`14718d44fed35ea6ac5d7d44b4295583c8521fd9`](https://github.com/dzikoysk/reposilite/blob/14718d44fed35ea6ac5d7d44b4295583c8521fd9/LICENSE)

## Distributed Gradle Wrapper

Upstream: [gradle/gradle](https://github.com/gradle/gradle), version **9.8.2**.
The `auth-probe`, `bom`, `consumer`, and `publisher` fixtures under
`tests/fixtures/gradle/` distribute `gradlew`, `gradlew.bat`, and
`gradle/wrapper/gradle-wrapper.jar` under **Apache-2.0**.
The project's MIT license does not relicense these files.

The Wrapper manifest identifies Gradle, Inc. as the implementation vendor and
states `SPDX-License-Identifier: Apache-2.0`.

Original license, manifest, and copyright texts:

- [Wrapper LICENSE](third-party-licenses/gradle-wrapper/LICENSE)
- [Wrapper manifest](third-party-licenses/gradle-wrapper/MANIFEST.MF)
- [gradlew header](third-party-licenses/gradle-wrapper/gradlew-COPYRIGHT.txt): `Copyright © 2015 the original authors.`
- [gradlew.bat header](third-party-licenses/gradle-wrapper/gradlew.bat-COPYRIGHT.txt): `Copyright 2015 the original author or authors.`
- [GradleWrapperMain header](third-party-licenses/gradle-wrapper/GradleWrapperMain-COPYRIGHT.txt): `Copyright 2007 the original author or authors.`, from upstream release `v9.8.2`.
- [Gradle distribution LICENSE](third-party-licenses/gradle-wrapper/distribution/LICENSE) and [NOTICE](third-party-licenses/gradle-wrapper/distribution/NOTICE)

The fixtures download the [Gradle 9.8.2 binary distribution](https://services.gradle.org/distributions/gradle-9.8.2-bin.zip).
The full distribution is not bundled with the template; its LICENSE and NOTICE
apply to the distribution and its included components, rather than identifying
all those components as contents of the Wrapper JAR.

## Redistribution and affiliation

Keep the licenses and copyright notices applicable to third-party components
when redistributing them, including the Apache-2.0 Gradle Wrapper.

References and dependencies do not imply endorsement, sponsorship, support,
or warranties for Maven Serverless from their maintainers.
