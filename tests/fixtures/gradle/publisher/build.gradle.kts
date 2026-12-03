import org.gradle.authentication.http.BasicAuthentication
import org.gradle.api.tasks.bundling.Jar
import org.gradle.api.tasks.bundling.Zip
import org.gradle.api.tasks.compile.JavaCompile

plugins {
    `java-library`
    `maven-publish`
    signing
}

fun required(name: String): String =
    providers.environmentVariable(name).orNull
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: error("$name must be set")

val integrationGroup = required("MAVEN_IT_GROUP")
val integrationVersion = required("MAVEN_IT_VERSION")
val integrationArtifact = required("MAVEN_IT_ARTIFACT")
val integrationLabel = required("MAVEN_IT_LABEL")
val releaseRepositoryUrl = required("MAVEN_IT_RELEASE_URL")
val snapshotRepositoryUrl = required("MAVEN_IT_SNAPSHOT_URL")
val repositoryUri = uri(
    if (integrationVersion.endsWith("-SNAPSHOT")) snapshotRepositoryUrl else releaseRepositoryUrl,
)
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

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
    withSourcesJar()
    withJavadocJar()
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(21)
    options.encoding = "UTF-8"
}

tasks.withType<Jar>().configureEach {
    archiveBaseName.set(integrationArtifact)
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
}

tasks.processResources {
    filesMatching("build.properties") {
        expand(mapOf("label" to integrationLabel))
    }
}

val customPayloadDirectory = layout.buildDirectory.dir("custom-payloads")
val generateAar = tasks.register<Zip>("generateAar") {
    dependsOn(tasks.named("jar"))
    destinationDirectory.set(customPayloadDirectory)
    archiveFileName.set("fixture-library.aar")
    from(layout.projectDirectory.dir("src/aar"))
    from(tasks.named("jar")) {
        rename { "classes.jar" }
    }
    isPreserveFileTimestamps = false
    isReproducibleFileOrder = true
}
val aarPayload = generateAar.flatMap { it.archiveFile }
val linuxClassifierJar = tasks.register<Jar>("linuxClassifierJar") {
    archiveClassifier.set("linux-x86_64")
    from(layout.projectDirectory.file("src/classifier/linux-x86_64.txt"))
}

publishing {
    publications {
        create<MavenPublication>("mavenJava") {
            artifactId = integrationArtifact
            from(components["java"])
            artifact(linuxClassifierJar) {
                classifier = "linux-x86_64"
                extension = "jar"
            }
        }

        create<MavenPublication>("aarPayload") {
            artifactId = "$integrationArtifact-aar"
            artifact(aarPayload) {
                extension = "aar"
            }
            pom.packaging = "aar"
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

signing {
    if (providers.environmentVariable("MAVEN_IT_SIGNING").orNull != "false") {
        useInMemoryPgpKeys(
            required("MAVEN_IT_PGP_KEY_ID"),
            required("MAVEN_IT_PGP_PRIVATE_KEY"),
            required("MAVEN_IT_PGP_PASSPHRASE"),
        )
        sign(publishing.publications["mavenJava"])
    }
}
