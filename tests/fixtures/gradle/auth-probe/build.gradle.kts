import org.gradle.authentication.http.BasicAuthentication

plugins {
    base
}

fun required(name: String): String =
    providers.environmentVariable(name).orNull
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: error("$name must be set")

val integrationGroup = required("MAVEN_IT_GROUP")
val integrationVersion = required("MAVEN_IT_VERSION")
val integrationArtifact = required("MAVEN_IT_ARTIFACT")
val repositoryUrl = required("MAVEN_IT_REPOSITORY_URL")
val repositoryUri = uri(repositoryUrl)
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

layout.buildDirectory.set(file(required("MAVEN_IT_BUILD_DIR")))

val privateProbe = configurations.create("privateProbe") {
    isCanBeConsumed = false
    isCanBeResolved = true
}
val classifierProbe = configurations.create("classifierProbe") {
    isCanBeConsumed = false
    isCanBeResolved = true
}

repositories {
    maven {
        name = "privateProbe"
        url = repositoryUri
        isAllowInsecureProtocol = repositoryTarget.protocol == "http"
        val suppliedTokenId = providers.environmentVariable("MAVEN_IT_TOKEN_ID").orNull
        val suppliedSecret = providers.environmentVariable("MAVEN_IT_SECRET").orNull
        if (!suppliedTokenId.isNullOrBlank() && !suppliedSecret.isNullOrBlank()) {
            credentials {
                username = suppliedTokenId
                password = suppliedSecret
            }
            authentication {
                create<BasicAuthentication>("basic")
            }
        }
    }
}

dependencies {
    privateProbe("$integrationGroup:$integrationArtifact:$integrationVersion")
    providers.environmentVariable("MAVEN_IT_CLASSIFIER").orNull
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?.let { classifier ->
            classifierProbe(
                "$integrationGroup:$integrationArtifact:$integrationVersion:$classifier@jar",
            )
        }
}

tasks.register("probePrivateRepository") {
    doLast {
        privateProbe.resolve()
    }
}

tasks.register("probeClassifier") {
    doLast {
        required("MAVEN_IT_CLASSIFIER")
        classifierProbe.resolve()
    }
}
