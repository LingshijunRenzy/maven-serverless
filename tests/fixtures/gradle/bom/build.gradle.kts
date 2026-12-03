import org.gradle.authentication.http.BasicAuthentication

plugins {
    `java-platform`
    `maven-publish`
}

fun required(name: String): String =
    providers.environmentVariable(name).orNull
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: error("$name must be set")

val integrationGroup = required("MAVEN_IT_GROUP")
val integrationVersion = required("MAVEN_IT_VERSION")
val integrationArtifact = required("MAVEN_IT_ARTIFACT")
val repositoryUri = uri(required("MAVEN_IT_REPOSITORY_URL"))
val repositoryTarget = repositoryUri.toURL()

require(
    repositoryTarget.protocol == "https" ||
        (
            repositoryTarget.protocol == "http" &&
                repositoryTarget.host in listOf("127.0.0.1", "localhost", "[::1]", "::1")
            ),
) {
    "integration repository must be HTTPS or loopback HTTP"
}

group = integrationGroup
version = integrationVersion
layout.buildDirectory.set(file(required("MAVEN_IT_BUILD_DIR")))

dependencies {
    constraints {
        api("$integrationGroup:$integrationArtifact:$integrationVersion")
    }
}

publishing {
    publications {
        create<MavenPublication>("bom") {
            artifactId = "$integrationArtifact-bom"
            from(components["javaPlatform"])
        }
    }
    repositories {
        maven {
            name = "integration"
            url = repositoryUri
            isAllowInsecureProtocol = repositoryTarget.protocol == "http"
            credentials {
                username = required("MAVEN_IT_TOKEN_ID")
                password = required("MAVEN_IT_SECRET")
            }
            authentication {
                create<BasicAuthentication>("basic")
            }
        }
    }
}
