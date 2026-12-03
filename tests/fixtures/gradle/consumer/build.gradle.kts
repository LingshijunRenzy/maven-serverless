import org.gradle.authentication.http.BasicAuthentication
import org.gradle.api.tasks.compile.JavaCompile

plugins {
    java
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

java {
    toolchain {
        languageVersion.set(JavaLanguageVersion.of(21))
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.release.set(21)
    options.encoding = "UTF-8"
}

val sourcesArtifact = configurations.create("sourcesArtifact") {
    isCanBeConsumed = false
    isCanBeResolved = true
}
val javadocArtifact = configurations.create("javadocArtifact") {
    isCanBeConsumed = false
    isCanBeResolved = true
}
val aarArtifact = configurations.create("aarArtifact") {
    isCanBeConsumed = false
    isCanBeResolved = true
}
val linuxClassifierArtifact = configurations.create("linuxClassifierArtifact") {
    isCanBeConsumed = false
    isCanBeResolved = true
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

dependencies {
    implementation("$integrationGroup:$integrationArtifact:$integrationVersion")
    sourcesArtifact("$integrationGroup:$integrationArtifact:$integrationVersion:sources@jar")
    javadocArtifact("$integrationGroup:$integrationArtifact:$integrationVersion:javadoc@jar")
    aarArtifact("$integrationGroup:$integrationArtifact-aar:$integrationVersion@aar")
    linuxClassifierArtifact(
        "$integrationGroup:$integrationArtifact:$integrationVersion:linux-x86_64@jar",
    )
}

val resolvedDirectory = layout.buildDirectory.dir("resolved")

val copyResolved = tasks.register<Copy>("copyResolved") {
    from(configurations.runtimeClasspath)
    into(resolvedDirectory)
}

val copySources = tasks.register<Copy>("copySources") {
    from(sourcesArtifact)
    into(resolvedDirectory.map { it.dir("sources") })
}

val copyJavadoc = tasks.register<Copy>("copyJavadoc") {
    from(javadocArtifact)
    into(resolvedDirectory.map { it.dir("javadoc") })
}

val copyAar = tasks.register<Copy>("copyAar") {
    from(aarArtifact)
    into(resolvedDirectory.map { it.dir("aar") })
}

val copyLinuxClassifier = tasks.register<Copy>("copyLinuxClassifier") {
    from(linuxClassifierArtifact)
    into(resolvedDirectory.map { it.dir("classifier") })
}

val resolveAll = tasks.register("resolveAll") {
    dependsOn(
        tasks.named("compileJava"),
        copyResolved,
        copySources,
        copyJavadoc,
        copyAar,
        copyLinuxClassifier,
    )
}
