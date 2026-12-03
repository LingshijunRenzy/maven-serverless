import { createHash } from "node:crypto";
import { cp, readFile, stat, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

import {
  assertCondition,
  createDisposableOpenPgpKey,
  createJavaArtifactFixture,
  emptyMavenSettings,
  gradleWrapperToolCachePath,
  MAVEN_DEPENDENCY_PLUGIN,
  MAVEN_DEPLOY_PLUGIN,
  MAVEN_GPG_PLUGIN,
  MavenServerId,
  mavenFileName,
  mavenPath,
  mavenSettings,
  prepareFreshGradleWrapperHome,
  repositoryRoot,
  sha256Bytes,
  sha256File,
  stableJson,
  startClientHarness,
  verifyOpenPgpDetachedSignature,
} from "./test-clients-core.mjs";

const REQUIRED_MAVEN_VERSION = "3.10.0";
const REQUIRED_JAVA_MAJOR = 21;
const REQUIRED_GRADLE_VERSION = "9.8.2";
const REQUIRED_GRADLE_DISTRIBUTION_SHA256 =
  "21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607";
const GRADLE_CONSUMER_PROJECT = resolve(repositoryRoot, "tests/fixtures/gradle/consumer");
const GRADLE_WRAPPER = resolve(GRADLE_CONSUMER_PROJECT, "gradlew");
const GRADLE_WRAPPER_PROPERTIES = resolve(
  GRADLE_CONSUMER_PROJECT,
  "gradle/wrapper/gradle-wrapper.properties",
);
const LOCAL_MAVEN_PREWARM_CACHE = resolve(
  repositoryRoot,
  ".state",
  "tool-cache",
  "maven-3.10.0",
  "m2-prewarm",
);

function parseMavenVersion(output) {
  const match = /^Apache Maven\s+([^\s]+)/mu.exec(output);
  return match?.[1] ?? null;
}

function parseJavaMajor(output) {
  const match = /Java version:\s*([^,\s]+)/u.exec(output) ?? /version\s+"([^"]+)"/u.exec(output);
  if (match?.[1] === undefined) {
    return null;
  }
  const first = Number.parseInt(match[1].split(".")[0] ?? "", 10);
  return Number.isFinite(first) ? first : null;
}

function artifactCoordinates(groupId, artifactId, version, packaging, classifier = null) {
  return [
    groupId,
    artifactId,
    version,
    packaging,
    ...(classifier === null ? [] : [classifier]),
  ].join(":");
}

function cacheArtifactPath(cache, groupPath, artifactId, version, fileName) {
  return resolve(cache, ...groupPath, artifactId, version, fileName);
}

async function pathExists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

function recordsByPath(records, pathname) {
  return records.filter((record) => record.path === pathname);
}

function statuses(records) {
  return records.map((record) => record.status);
}

function successfulPut(records, pathname) {
  return records
    .filter(
      (record) =>
        record.method === "PUT" &&
        record.path === pathname &&
        (record.status === 201 || record.status === 204),
    )
    .at(-1);
}

function successfulVirtualChecksumPut(records, pathname) {
  return records.some(
    (record) =>
      record.method === "PUT" &&
      record.status === 204 &&
      (record.path === `${pathname}.sha1` || record.path === `${pathname}.md5`),
  );
}

function projectPom(groupId, artifactId, version, packaging) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>${artifactId}</artifactId>
  <version>${version}</version>
  <packaging>${packaging}</packaging>
</project>
`;
}

async function runMavenCommand(harness, options) {
  assertCondition(
    options.settings !== undefined,
    "Maven command requires an explicit settings file",
  );
  assertCondition(options.globalSettings !== undefined, "Maven command requires global settings");
  const args = [
    "--batch-mode",
    "--no-transfer-progress",
    "-Dstyle.color=never",
    "-gs",
    options.globalSettings,
    "-s",
    options.settings,
    `-Duser.home=${resolve(harness.root, "maven-user-home")}`,
    "-Dmaven.repository.credentialScope=strict",
    "-f",
    options.pom ?? harness.publisherPom,
    `-Dmaven.repo.local=${options.localRepository}`,
    ...options.goals,
  ];
  return harness.run("mvn", args, {
    name: options.name,
    allowFailure: options.allowFailure,
    env: options.env,
  });
}

function deployArguments(harness, options) {
  return {
    name: options.name,
    settings: options.settings,
    globalSettings: options.globalSettings,
    localRepository: options.localRepository,
    pom: harness.publisherPom,
    env: options.env,
    allowFailure: options.allowFailure,
    goals: [
      `${MAVEN_DEPLOY_PLUGIN}:deploy-file`,
      `-DrepositoryId=${MavenServerId}`,
      `-Durl=${harness.repositoryUrl(options.repository.slug)}`,
      `-Dfile=${options.file}`,
      `-DgroupId=${options.groupId}`,
      `-DartifactId=${options.artifactId}`,
      `-Dversion=${options.version}`,
      `-Dpackaging=${options.packaging}`,
      `-DgeneratePom=${options.generatePom === false ? "false" : "true"}`,
      ...(options.updateReleaseInfo ? ["-DupdateReleaseInfo=true"] : []),
      ...(options.sources ? [`-Dsources=${options.sources}`] : []),
      ...(options.javadoc ? [`-Djavadoc=${options.javadoc}`] : []),
      ...(options.pomFile ? [`-DpomFile=${options.pomFile}`] : []),
      ...(options.extension ? [`-Dextension=${options.extension}`] : []),
      ...(options.classifier ? [`-Dclassifier=${options.classifier}`] : []),
    ],
  };
}

async function consumeArtifact(harness, options) {
  const localRepository = options.localRepository;
  const file = cacheArtifactPath(
    localRepository,
    harness.identity.groupPath,
    options.artifactId,
    options.version,
    options.cacheFile,
  );
  assertCondition(!(await pathExists(file)), `${options.name} cache was not clean for ${file}`);
  const credential = options.credential ?? harness.credentials.publisher;
  const result = await runMavenCommand(harness, {
    name: options.name,
    settings: options.settings,
    globalSettings: options.globalSettings,
    localRepository,
    pom: harness.consumerPom,
    env: {
      MAVEN_IT_TOKEN_ID: credential.tokenId,
      MAVEN_IT_SECRET: credential.secret,
    },
    allowFailure: options.allowFailure,
    goals: [
      `${MAVEN_DEPENDENCY_PLUGIN}:get`,
      `-Dartifact=${artifactCoordinates(
        harness.identity.groupId,
        options.artifactId,
        options.version,
        options.packaging,
        options.classifier,
      )}`,
      "-Dtransitive=false",
      `-DremoteRepositories=${MavenServerId}::default::${harness.repositoryUrl(options.repository.slug)}`,
    ],
  });
  return { result, file };
}

async function assertChecksum(harness, pathname, algorithm, expectedHex, credential, label, check) {
  const response = await harness.withLabel(label, () =>
    harness.request(`/maven/${pathname}.${algorithm}`, {
      credential,
    }),
  );
  assertCondition(
    response.status === 200,
    `Checksum GET ${pathname}.${algorithm} was ${response.status}`,
  );
  const text = Buffer.from(response.body).toString("utf8");
  assertCondition(
    text === `${expectedHex}\n`,
    `${algorithm} sidecar content did not match independent hash`,
  );
  check(response.sha256 !== null, `${algorithm} sidecar endpoint returned no response hash`);
  return response.sha256;
}

async function main() {
  const harness = await startClientHarness({ suite: "maven" });
  const runLocalMavenHome = resolve(harness.root, "maven-user-home");
  let actualMavenVersion;
  let actualJavaMajor;
  try {
    const version = await harness.run("mvn", [`-Duser.home=${runLocalMavenHome}`, "--version"], {
      name: "maven-version",
    });
    actualMavenVersion = parseMavenVersion(`${version.stdout}\n${version.stderr}`);
    actualJavaMajor = parseJavaMajor(`${version.stdout}\n${version.stderr}`);
    assertCondition(
      actualMavenVersion === REQUIRED_MAVEN_VERSION,
      `Expected Maven ${REQUIRED_MAVEN_VERSION}, found ${actualMavenVersion ?? "unknown"}`,
    );
    assertCondition(
      actualJavaMajor === REQUIRED_JAVA_MAJOR,
      `Expected Java ${REQUIRED_JAVA_MAJOR}, found ${actualJavaMajor ?? "unknown"}`,
    );
  } catch (error) {
    await harness.close();
    throw error;
  }
  let assertions = 0;
  const check = (condition, message) => {
    assertions += 1;
    assertCondition(condition, message);
  };
  const fixtureRoot = resolve(harness.fixturesDirectory, "artifacts");
  const emptySettings = await harness.writeText("config/empty-settings.xml", emptyMavenSettings());
  const authenticatedSettingsXml = mavenSettings({
    repositoryOrigin: harness.publicOrigin,
  });
  const authenticatedSettings = await harness.writeText(
    "config/auth-settings.xml",
    authenticatedSettingsXml,
  );
  check(
    authenticatedSettingsXml.includes("SETTINGS/1.3.0") &&
      authenticatedSettingsXml.includes(
        `<repositoryOrigin>${new URL(harness.publicOrigin).origin}</repositoryOrigin>`,
      ),
    "Maven settings do not bind credentials to the current recorder origin",
  );
  const prewarmCache = resolve(harness.cachesDirectory, "prewarm");
  if (await pathExists(LOCAL_MAVEN_PREWARM_CACHE)) {
    await cp(LOCAL_MAVEN_PREWARM_CACHE, prewarmCache, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
  }
  const publisherReleaseCache = resolve(harness.cachesDirectory, "publisher-release");
  const consumerReleaseCache = resolve(harness.cachesDirectory, "consumer-release");
  const publisherSnapshotCache = resolve(harness.cachesDirectory, "publisher-snapshot");
  const consumerSnapshotOneCache = resolve(harness.cachesDirectory, "consumer-snapshot-1");
  const consumerSnapshotTwoCache = resolve(harness.cachesDirectory, "consumer-snapshot-2");
  const consumerClassifiersCache = resolve(harness.cachesDirectory, "consumer-classifiers");
  const consumerCustomClassifierCache = resolve(
    harness.cachesDirectory,
    "consumer-custom-classifier",
  );
  const consumerClassifierMissingCache = resolve(
    harness.cachesDirectory,
    "consumer-classifier-missing",
  );
  const consumerClassifierWrongCache = resolve(
    harness.cachesDirectory,
    "consumer-classifier-wrong",
  );
  const consumerBomCache = resolve(harness.cachesDirectory, "consumer-bom");
  const consumerAarCache = resolve(harness.cachesDirectory, "consumer-aar");
  const failureCache = resolve(harness.cachesDirectory, "failure-isolation");
  const gradleUserHome = resolve(harness.cachesDirectory, "gradle-cross-client-home");
  const gradleBuildDirectory = resolve(harness.cachesDirectory, "gradle-cross-client-build");
  const gradleProjectCacheDirectory = resolve(
    harness.cachesDirectory,
    "gradle-cross-client-project-cache",
  );
  const releaseRepository = harness.repositories.find(
    (repository) => repository.slug === harness.identity.releaseSlug,
  );
  const snapshotRepository = harness.repositories.find(
    (repository) => repository.slug === harness.identity.snapshotSlug,
  );
  assertCondition(releaseRepository !== undefined, "Release repository fixture is missing");
  assertCondition(snapshotRepository !== undefined, "Snapshot repository fixture is missing");

  const summary = {
    status: "running",
    versions: {
      maven: actualMavenVersion,
      java: actualJavaMajor,
      gradle: REQUIRED_GRADLE_VERSION,
      gpgPlugin: "3.2.8",
      deployPlugin: "3.2.0",
      dependencyPlugin: "3.11.0",
    },
    identity: {
      groupId: harness.identity.groupId,
      artifactId: harness.identity.artifactId,
      releaseVersion: harness.identity.releaseVersion,
      snapshotVersion: "2.0-SNAPSHOT",
      releaseRepository: releaseRepository.slug,
      snapshotRepository: snapshotRepository.slug,
    },
    assertions: 0,
    counts: {},
    artifacts: {},
    crossClient: {},
    requests: {},
  };

  try {
    await harness.run(
      "mvn",
      [
        "--batch-mode",
        "--no-transfer-progress",
        "-Dstyle.color=never",
        "-gs",
        emptySettings,
        "-s",
        emptySettings,
        "-f",
        harness.publisherPom,
        `-Duser.home=${runLocalMavenHome}`,
        `-Dmaven.repo.local=${prewarmCache}`,
        "-Dmaven.repository.credentialScope=strict",
        `${MAVEN_DEPLOY_PLUGIN}:help`,
        `${MAVEN_DEPENDENCY_PLUGIN}:help`,
        `${MAVEN_GPG_PLUGIN}:help`,
      ],
      { name: "prewarm-maven-plugins" },
    );
    check(
      !(await pathExists(resolve(prewarmCache, ...harness.identity.groupPath))),
      "Prewarm cache unexpectedly contains this run's random group",
    );
    for (const target of [
      publisherReleaseCache,
      consumerReleaseCache,
      publisherSnapshotCache,
      consumerSnapshotOneCache,
      consumerSnapshotTwoCache,
      consumerClassifiersCache,
      consumerCustomClassifierCache,
      consumerClassifierMissingCache,
      consumerClassifierWrongCache,
      consumerBomCache,
      consumerAarCache,
      failureCache,
    ]) {
      await harness.clonePrewarmedCache(prewarmCache, target);
    }

    const firstFixture = await createJavaArtifactFixture({
      root: resolve(fixtureRoot, "release"),
      groupPath: harness.identity.groupPath,
      value: `release-${harness.identity.random}`,
      secrets: harness.secrets,
    });
    const releaseJarRelative = mavenPath(
      harness.identity.groupPath,
      harness.identity.artifactId,
      harness.identity.releaseVersion,
      mavenFileName(harness.identity.artifactId, harness.identity.releaseVersion, null, "jar"),
    );
    const releasePomRelative = mavenPath(
      harness.identity.groupPath,
      harness.identity.artifactId,
      harness.identity.releaseVersion,
      mavenFileName(harness.identity.artifactId, harness.identity.releaseVersion, null, "pom"),
    );
    const releaseMetadataRelative = [
      ...harness.identity.groupPath,
      harness.identity.artifactId,
      "maven-metadata.xml",
    ].join("/");

    const authenticatedEnv = {
      MAVEN_IT_TOKEN_ID: harness.credentials.publisher.tokenId,
      MAVEN_IT_SECRET: harness.credentials.publisher.secret,
    };

    const cleanProbe = await harness.withLabel("clean-release-probe", () =>
      harness.request(`/maven/${releaseRepository.slug}/${releaseJarRelative}`, {
        method: "HEAD",
        credential: harness.credentials.publisher,
      }),
    );
    check(cleanProbe.status === 404, `Authenticated clean-cache probe was ${cleanProbe.status}`);

    const unauthorizedProbe = await harness.withLabel("private-401-challenge", () =>
      harness.request(`/maven/${releaseRepository.slug}/${releaseJarRelative}`, {
        method: "HEAD",
      }),
    );
    check(
      unauthorizedProbe.status === 401,
      `Private anonymous probe was ${unauthorizedProbe.status}`,
    );
    check(
      unauthorizedProbe.headers.get("www-authenticate")?.startsWith("Basic ") === true,
      "Private 401 did not include a Basic challenge",
    );

    await harness.withLabel("release-publish", async () => {
      await runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "release-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherReleaseCache,
          env: authenticatedEnv,
          repository: releaseRepository,
          file: firstFixture.jarFile,
          groupId: harness.identity.groupId,
          artifactId: harness.identity.artifactId,
          version: harness.identity.releaseVersion,
          packaging: "jar",
          sources: firstFixture.sourcesJar,
          javadoc: firstFixture.javadocJar,
          updateReleaseInfo: true,
        }),
      });
    });
    check(
      statuses(
        recordsByPath(harness.records, `/maven/${releaseRepository.slug}/${releaseJarRelative}`),
      ).includes(201),
      "Release JAR did not receive 201",
    );
    check(
      statuses(
        recordsByPath(harness.records, `/maven/${releaseRepository.slug}/${releasePomRelative}`),
      ).includes(201),
      "Release POM did not receive 201",
    );
    check(
      !harness.recordsFor("release-publish").some((record) => record.status === 401),
      "Strict Maven credential binding did not authenticate the private release publish",
    );

    await harness.withLabel("release-identical-retry", async () => {
      await runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "release-identical-retry",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherReleaseCache,
          env: authenticatedEnv,
          repository: releaseRepository,
          file: firstFixture.jarFile,
          groupId: harness.identity.groupId,
          artifactId: harness.identity.artifactId,
          version: harness.identity.releaseVersion,
          packaging: "jar",
          sources: firstFixture.sourcesJar,
          javadoc: firstFixture.javadocJar,
          updateReleaseInfo: true,
        }),
      });
    });
    check(
      statuses(
        recordsByPath(harness.records, `/maven/${releaseRepository.slug}/${releaseJarRelative}`),
      ).includes(204),
      "Identical release retry did not receive 204",
    );

    const releaseConsumer = await harness.withLabel("release-consume", async () =>
      consumeArtifact(harness, {
        name: "release-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerReleaseCache,
        repository: releaseRepository,
        artifactId: harness.identity.artifactId,
        version: harness.identity.releaseVersion,
        packaging: "jar",
        cacheFile: mavenFileName(
          harness.identity.artifactId,
          harness.identity.releaseVersion,
          null,
          "jar",
        ),
      }),
    );
    check(
      (await sha256File(releaseConsumer.file)) === firstFixture.hashes.jar,
      "Release consumer JAR hash mismatch",
    );
    check(
      recordsByPath(harness.records, `/maven/${releaseRepository.slug}/${releaseJarRelative}`).some(
        (record) => record.label === "release-consume" && record.status === 200,
      ),
      "Release consumer did not fetch the JAR through the Worker recorder",
    );

    const gradleWrapperProperties = await readFile(GRADLE_WRAPPER_PROPERTIES, "utf8");
    check(
      gradleWrapperProperties.includes(
        `distributionUrl=https\\://services.gradle.org/distributions/gradle-${REQUIRED_GRADLE_VERSION}-bin.zip`,
      ),
      "Gradle consumer wrapper version is not pinned",
    );
    check(
      gradleWrapperProperties.includes(
        `distributionSha256Sum=${REQUIRED_GRADLE_DISTRIBUTION_SHA256}`,
      ),
      "Gradle consumer wrapper distribution hash is not pinned",
    );
    check((await stat(GRADLE_WRAPPER)).mode & 0o111, "Gradle consumer wrapper is not executable");
    check(!(await pathExists(gradleUserHome)), "Gradle cross-client user home was not fresh");
    check(
      !(await pathExists(gradleBuildDirectory)),
      "Gradle cross-client build directory was not fresh",
    );
    check(
      !(await pathExists(gradleProjectCacheDirectory)),
      "Gradle cross-client project cache was not fresh",
    );
    check(
      !(await pathExists(
        resolve(
          gradleUserHome,
          "caches/modules-2/files-2.1",
          harness.identity.groupId,
          harness.identity.artifactId,
          harness.identity.releaseVersion,
        ),
      )),
      "Fresh Gradle user home already contains the Maven release coordinate",
    );
    const gradleToolCache = await prepareFreshGradleWrapperHome({
      distributionSha256: REQUIRED_GRADLE_DISTRIBUTION_SHA256,
      toolCachePath: gradleWrapperToolCachePath,
      userHome: gradleUserHome,
      version: REQUIRED_GRADLE_VERSION,
    });
    check(
      gradleToolCache.distributionSha256 === REQUIRED_GRADLE_DISTRIBUTION_SHA256,
      "Gradle wrapper tool cache distribution SHA-256 does not match the pinned value",
    );
    check(
      !(await pathExists(resolve(gradleUserHome, "caches/modules-2"))),
      "Gradle wrapper tool cache copied project coordinates",
    );

    const gradleConsumerResult = await harness.withLabel("maven-to-gradle-consume", () =>
      harness.run(
        GRADLE_WRAPPER,
        [
          "-p",
          GRADLE_CONSUMER_PROJECT,
          "--gradle-user-home",
          gradleUserHome,
          "--project-cache-dir",
          gradleProjectCacheDirectory,
          "--no-daemon",
          "--no-build-cache",
          "--no-configuration-cache",
          "--console=plain",
          "copyResolved",
        ],
        {
          name: "maven-to-gradle-copy-resolved",
          env: {
            GRADLE_USER_HOME: gradleUserHome,
            MAVEN_IT_GROUP: harness.identity.groupId,
            MAVEN_IT_VERSION: harness.identity.releaseVersion,
            MAVEN_IT_ARTIFACT: harness.identity.artifactId,
            MAVEN_IT_REPOSITORY_URL: harness.repositoryUrl(releaseRepository.slug),
            MAVEN_IT_BUILD_DIR: gradleBuildDirectory,
            MAVEN_IT_TOKEN_ID: harness.credentials.publisher.tokenId,
            MAVEN_IT_SECRET: harness.credentials.publisher.secret,
          },
        },
      ),
    );
    check(gradleConsumerResult.code === 0, "Maven-to-Gradle copyResolved command failed");
    check(
      !`${gradleConsumerResult.stdout}${gradleConsumerResult.stderr}`.includes(
        "Fetching distribution.",
      ),
      "Gradle wrapper fetched its distribution instead of using the local tool cache",
    );
    check(
      `${gradleConsumerResult.stdout}${gradleConsumerResult.stderr}`.includes(
        `Welcome to Gradle ${REQUIRED_GRADLE_VERSION}!`,
      ),
      `Gradle wrapper did not run version ${REQUIRED_GRADLE_VERSION}`,
    );
    const gradleDownloadedJar = resolve(
      gradleBuildDirectory,
      "resolved",
      mavenFileName(harness.identity.artifactId, harness.identity.releaseVersion, null, "jar"),
    );
    const gradleDownloadedJarSha256 = await sha256File(gradleDownloadedJar);
    check(
      gradleDownloadedJarSha256 === firstFixture.hashes.jar,
      "Maven-to-Gradle downloaded JAR hash mismatch",
    );
    const gradleWorkerGet = harness
      .recordsFor(
        "maven-to-gradle-consume",
        `/maven/${releaseRepository.slug}/${releaseJarRelative}`,
      )
      .find((record) => record.method === "GET" && record.status === 200);
    check(gradleWorkerGet !== undefined, "Gradle consumer did not GET the release JAR from Worker");
    check(
      gradleWorkerGet?.responseSha256 === firstFixture.hashes.jar,
      "Gradle consumer Worker response hash mismatch",
    );
    check(
      !(await pathExists(resolve(gradleBuildDirectory, "classes/java/main"))),
      "Gradle copyResolved unexpectedly triggered compileJava",
    );

    const releaseMetadataResponse = await harness.withLabel("release-metadata-raw", () =>
      harness.request(`/maven/${releaseRepository.slug}/${releaseMetadataRelative}`, {
        credential: harness.credentials.publisher,
      }),
    );
    check(releaseMetadataResponse.status === 200, "Release metadata GET did not return 200");
    const releaseMetadataGetRecord = harness.recordsFor(
      "release-metadata-raw",
      `/maven/${releaseRepository.slug}/${releaseMetadataRelative}`,
    )[0];
    check(
      releaseMetadataGetRecord?.responseSha256 === releaseMetadataResponse.sha256,
      "Release metadata recorder hash does not match the raw response",
    );
    const releaseMetadataPut = successfulPut(
      harness.records,
      `/maven/${releaseRepository.slug}/${releaseMetadataRelative}`,
    );
    check(releaseMetadataPut !== undefined, "Release metadata was not uploaded by Maven");
    check(
      releaseMetadataPut?.requestSha256 === releaseMetadataResponse.sha256,
      "Release metadata raw PUT and GET hashes differ",
    );
    const releasePomResponse = await harness.withLabel("release-pom-raw", () =>
      harness.request(`/maven/${releaseRepository.slug}/${releasePomRelative}`, {
        credential: harness.credentials.publisher,
      }),
    );
    check(releasePomResponse.status === 200, "Release POM GET did not return 200");
    check(
      successfulVirtualChecksumPut(
        harness.records,
        `/maven/${releaseRepository.slug}/${releaseJarRelative}`,
      ),
      "Maven did not validate a JAR checksum sidecar",
    );
    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${releasePomRelative}`,
      "sha256",
      releasePomResponse.sha256,
      harness.credentials.publisher,
      "release-pom-checksum",
      check,
    );

    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${releaseJarRelative}`,
      "sha1",
      createHash("sha1")
        .update(await readFile(firstFixture.jarFile))
        .digest("hex"),
      harness.credentials.publisher,
      "release-jar-checksum",
      check,
    );

    const signingKey = await createDisposableOpenPgpKey({
      root: harness.root,
      name: "Maven Serverless CP06 Disposable Signer",
      email: `cp06-${harness.identity.random.slice(0, 8)}@example.invalid`,
    });
    harness.secrets.push(signingKey.privateKeyArmored);
    for (const keyPath of [
      signingKey.privateKeyPath,
      signingKey.publicKeyPath,
      signingKey.fingerprintPath,
    ]) {
      check(
        ((await stat(keyPath)).mode & 0o777) === 0o600,
        `Signing key file ${keyPath} is not mode 0600`,
      );
    }
    const signedArtifactId = `signed-${harness.identity.random.slice(0, 8)}`;
    const signedFixture = await createJavaArtifactFixture({
      root: resolve(fixtureRoot, "signed"),
      groupPath: harness.identity.groupPath,
      value: `signed-${harness.identity.random}`,
      secrets: harness.secrets,
    });
    const signedPomFile = await harness.writeText(
      "fixtures/signed/artifact.pom",
      projectPom(
        harness.identity.groupId,
        signedArtifactId,
        harness.identity.releaseVersion,
        "jar",
      ),
    );
    const signedEnvironment = {
      ...authenticatedEnv,
      MAVEN_GPG_KEY: signingKey.privateKeyArmored,
      MAVEN_GPG_KEY_FINGERPRINT: signingKey.fingerprint,
    };
    await harness.withLabel("signed-release-publish", () =>
      runMavenCommand(harness, {
        name: "signed-release-publish",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: publisherReleaseCache,
        env: signedEnvironment,
        goals: [
          `${MAVEN_GPG_PLUGIN}:sign-and-deploy-file`,
          `-DrepositoryId=${MavenServerId}`,
          `-Durl=${harness.repositoryUrl(releaseRepository.slug)}`,
          `-Dfile=${signedFixture.jarFile}`,
          `-DpomFile=${signedPomFile}`,
          "-Dpackaging=jar",
          "-DgeneratePom=false",
          `-Dsources=${signedFixture.sourcesJar}`,
          `-Djavadoc=${signedFixture.javadocJar}`,
          "-Dgpg.signer=bc",
          "-Dgpg.keyEnvName=MAVEN_GPG_KEY",
          "-Dgpg.keyFingerprintEnvName=MAVEN_GPG_KEY_FINGERPRINT",
          "-Dgpg.bestPractices=true",
        ],
      }),
    );
    check(
      !(
        await readFile(resolve(harness.logsDirectory, "signed-release-publish.log"), "utf8")
      ).includes("BEGIN PGP PRIVATE KEY BLOCK"),
      "Maven GPG command output exposed the disposable private key",
    );
    const signedArtifacts = [
      {
        kind: "jar",
        localFile: signedFixture.jarFile,
        relative: mavenPath(
          harness.identity.groupPath,
          signedArtifactId,
          harness.identity.releaseVersion,
          mavenFileName(signedArtifactId, harness.identity.releaseVersion, null, "jar"),
        ),
      },
      {
        kind: "pom",
        localFile: signedPomFile,
        relative: mavenPath(
          harness.identity.groupPath,
          signedArtifactId,
          harness.identity.releaseVersion,
          mavenFileName(signedArtifactId, harness.identity.releaseVersion, null, "pom"),
        ),
      },
      {
        kind: "sources",
        localFile: signedFixture.sourcesJar,
        relative: mavenPath(
          harness.identity.groupPath,
          signedArtifactId,
          harness.identity.releaseVersion,
          mavenFileName(signedArtifactId, harness.identity.releaseVersion, "sources", "jar"),
        ),
      },
      {
        kind: "javadoc",
        localFile: signedFixture.javadocJar,
        relative: mavenPath(
          harness.identity.groupPath,
          signedArtifactId,
          harness.identity.releaseVersion,
          mavenFileName(signedArtifactId, harness.identity.releaseVersion, "javadoc", "jar"),
        ),
      },
    ];
    const signatureEvidence = [];
    for (const artifact of signedArtifacts) {
      const localBytes = await readFile(artifact.localFile);
      const artifactResponse = await harness.withLabel("signed-artifact-download", () =>
        harness.request(`/maven/${releaseRepository.slug}/${artifact.relative}`, {
          credential: harness.credentials.publisher,
        }),
      );
      const artifactSha256 = sha256Bytes(localBytes);
      check(artifactResponse.status === 200, `Signed ${artifact.kind} artifact GET failed`);
      check(
        artifactResponse.sha256 === artifactSha256,
        `Signed ${artifact.kind} artifact response hash mismatch`,
      );
      const signatureRelative = `${artifact.relative}.asc`;
      const signaturePut = harness
        .recordsFor(
          "signed-release-publish",
          `/maven/${releaseRepository.slug}/${signatureRelative}`,
        )
        .find((record) => record.method === "PUT" && record.status === 201);
      check(signaturePut !== undefined, `Maven GPG did not publish the ${artifact.kind} signature`);
      const signatureResponse = await harness.withLabel("signed-signature-download", () =>
        harness.request(`/maven/${releaseRepository.slug}/${signatureRelative}`, {
          credential: harness.credentials.publisher,
        }),
      );
      check(signatureResponse.status === 200, `Signed ${artifact.kind} signature GET failed`);
      const signatureVerification = await verifyOpenPgpDetachedSignature({
        artifactBytes: artifactResponse.body,
        publicKeyArmored: signingKey.publicKeyArmored,
        signatureArmored: Buffer.from(signatureResponse.body).toString("utf8"),
      });
      check(
        signatureVerification.verified,
        `OpenPGP verification failed for the stored ${artifact.kind} signature`,
      );
      check(
        signatureVerification.keyId?.toUpperCase() ===
          signingKey.fingerprint.slice(-16).toUpperCase(),
        `Stored ${artifact.kind} signature was not made by the disposable key`,
      );
      await assertChecksum(
        harness,
        `${releaseRepository.slug}/${signatureRelative}`,
        "sha256",
        signatureResponse.sha256,
        harness.credentials.publisher,
        `signed-${artifact.kind}-signature-checksum`,
        check,
      );
      signatureEvidence.push({
        kind: artifact.kind,
        artifactPath: artifact.relative,
        artifactSha256,
        signaturePath: signatureRelative,
        signatureSha256: signatureResponse.sha256,
        signerFingerprint: signingKey.fingerprint,
        verified: signatureVerification.verified,
      });
    }

    const sourcesConsumer = await harness.withLabel("sources-consume", () =>
      consumeArtifact(harness, {
        name: "sources-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerClassifiersCache,
        repository: releaseRepository,
        artifactId: harness.identity.artifactId,
        version: harness.identity.releaseVersion,
        packaging: "jar",
        classifier: "sources",
        cacheFile: mavenFileName(
          harness.identity.artifactId,
          harness.identity.releaseVersion,
          "sources",
          "jar",
        ),
      }),
    );
    check(
      (await sha256File(sourcesConsumer.file)) === firstFixture.hashes.sources,
      "Sources JAR hash mismatch",
    );
    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${mavenPath(
        harness.identity.groupPath,
        harness.identity.artifactId,
        harness.identity.releaseVersion,
        mavenFileName(
          harness.identity.artifactId,
          harness.identity.releaseVersion,
          "sources",
          "jar",
        ),
      )}`,
      "sha256",
      firstFixture.hashes.sources,
      harness.credentials.publisher,
      "release-sources-checksum",
      check,
    );

    const javadocFile = cacheArtifactPath(
      consumerClassifiersCache,
      harness.identity.groupPath,
      harness.identity.artifactId,
      harness.identity.releaseVersion,
      mavenFileName(harness.identity.artifactId, harness.identity.releaseVersion, "javadoc", "jar"),
    );
    check(!(await pathExists(javadocFile)), "Javadoc consumer cache was not clean");
    const javadocConsumer = await harness.withLabel("javadoc-consume", async () => {
      await runMavenCommand(harness, {
        name: "javadoc-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerClassifiersCache,
        pom: harness.consumerPom,
        env: authenticatedEnv,
        goals: [
          `${MAVEN_DEPENDENCY_PLUGIN}:get`,
          `-Dartifact=${artifactCoordinates(
            harness.identity.groupId,
            harness.identity.artifactId,
            harness.identity.releaseVersion,
            "jar",
            "javadoc",
          )}`,
          "-Dtransitive=false",
          `-DremoteRepositories=${MavenServerId}::default::${harness.repositoryUrl(releaseRepository.slug)}`,
        ],
      });
    });
    void javadocConsumer;
    check(
      (await sha256File(javadocFile)) === firstFixture.hashes.javadoc,
      "Javadoc JAR hash mismatch",
    );
    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${mavenPath(
        harness.identity.groupPath,
        harness.identity.artifactId,
        harness.identity.releaseVersion,
        mavenFileName(
          harness.identity.artifactId,
          harness.identity.releaseVersion,
          "javadoc",
          "jar",
        ),
      )}`,
      "sha256",
      firstFixture.hashes.javadoc,
      harness.credentials.publisher,
      "release-javadoc-checksum",
      check,
    );

    const customClassifierArtifactId = `classifier-${harness.identity.random.slice(0, 8)}`;
    const customClassifier = "linux-x86_64";
    const customClassifierFixture = await createJavaArtifactFixture({
      root: resolve(fixtureRoot, "custom-classifier"),
      groupPath: harness.identity.groupPath,
      value: `custom-classifier-${harness.identity.random}`,
      secrets: harness.secrets,
    });
    const customClassifierRelative = mavenPath(
      harness.identity.groupPath,
      customClassifierArtifactId,
      harness.identity.releaseVersion,
      mavenFileName(
        customClassifierArtifactId,
        harness.identity.releaseVersion,
        customClassifier,
        "jar",
      ),
    );
    await harness.withLabel("custom-classifier-publish", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "custom-classifier-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherReleaseCache,
          env: authenticatedEnv,
          repository: releaseRepository,
          file: customClassifierFixture.jarFile,
          groupId: harness.identity.groupId,
          artifactId: customClassifierArtifactId,
          version: harness.identity.releaseVersion,
          packaging: "jar",
          classifier: customClassifier,
        }),
      }),
    );
    check(
      statuses(
        recordsByPath(
          harness.records,
          `/maven/${releaseRepository.slug}/${customClassifierRelative}`,
        ),
      ).includes(201),
      "Custom classifier JAR did not receive 201",
    );
    const customClassifierConsumer = await harness.withLabel("custom-classifier-consume", () =>
      consumeArtifact(harness, {
        name: "custom-classifier-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerCustomClassifierCache,
        repository: releaseRepository,
        artifactId: customClassifierArtifactId,
        version: harness.identity.releaseVersion,
        packaging: "jar",
        classifier: customClassifier,
        cacheFile: mavenFileName(
          customClassifierArtifactId,
          harness.identity.releaseVersion,
          customClassifier,
          "jar",
        ),
      }),
    );
    const customClassifierSha256 = await sha256File(customClassifierConsumer.file);
    check(
      customClassifierSha256 === customClassifierFixture.hashes.jar,
      "Custom classifier consumer JAR hash mismatch",
    );
    const customClassifierWorkerGet = harness
      .recordsFor(
        "custom-classifier-consume",
        `/maven/${releaseRepository.slug}/${customClassifierRelative}`,
      )
      .find((record) => record.method === "GET" && record.status === 200);
    check(
      customClassifierWorkerGet !== undefined,
      "Custom classifier consumer did not GET the JAR from Worker",
    );
    check(
      customClassifierWorkerGet?.responseSha256 === customClassifierFixture.hashes.jar,
      "Custom classifier Worker response hash mismatch",
    );

    const deleteClassifierResponse = await harness.withLabel("custom-classifier-delete", () =>
      harness.request(`/maven/${releaseRepository.slug}/${customClassifierRelative}`, {
        method: "DELETE",
        credential: harness.credentials.publisher,
      }),
    );
    check(
      deleteClassifierResponse.status === 204,
      `Classifier DELETE returned ${deleteClassifierResponse.status}`,
    );
    const afterDeleteClassifier = await harness.withLabel("custom-classifier-after-delete", () =>
      harness.request(`/maven/${releaseRepository.slug}/${customClassifierRelative}`, {
        credential: harness.credentials.publisher,
      }),
    );
    check(afterDeleteClassifier.status === 404, "Deleted classifier remained visible");

    const missingClassifierFile = mavenFileName(
      customClassifierArtifactId,
      harness.identity.releaseVersion,
      null,
      "jar",
    );
    const missingClassifierRelative = mavenPath(
      harness.identity.groupPath,
      customClassifierArtifactId,
      harness.identity.releaseVersion,
      missingClassifierFile,
    );
    const missingClassifierConsumer = await harness.withLabel("classifier-missing-consume", () =>
      consumeArtifact(harness, {
        name: "classifier-missing-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerClassifierMissingCache,
        repository: releaseRepository,
        artifactId: customClassifierArtifactId,
        version: harness.identity.releaseVersion,
        packaging: "jar",
        cacheFile: missingClassifierFile,
        allowFailure: true,
      }),
    );
    check(
      missingClassifierConsumer.result.code !== 0,
      "Maven consumed a missing unclassified artifact",
    );
    check(
      !(await pathExists(missingClassifierConsumer.file)),
      "Missing classifier negative case created a consumer JAR",
    );
    const missingClassifierWorkerGet = harness
      .recordsFor(
        "classifier-missing-consume",
        `/maven/${releaseRepository.slug}/${missingClassifierRelative}`,
      )
      .find((record) => record.method === "GET");
    const missingClassifierRejected = missingClassifierWorkerGet?.status === 404;
    check(
      missingClassifierRejected,
      "Missing classifier target GET was not recorded as status 404",
    );

    const wrongClassifier = "linux-aarch64";
    const wrongClassifierFile = mavenFileName(
      customClassifierArtifactId,
      harness.identity.releaseVersion,
      wrongClassifier,
      "jar",
    );
    const wrongClassifierRelative = mavenPath(
      harness.identity.groupPath,
      customClassifierArtifactId,
      harness.identity.releaseVersion,
      wrongClassifierFile,
    );
    const wrongClassifierConsumer = await harness.withLabel("classifier-wrong-consume", () =>
      consumeArtifact(harness, {
        name: "classifier-wrong-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerClassifierWrongCache,
        repository: releaseRepository,
        artifactId: customClassifierArtifactId,
        version: harness.identity.releaseVersion,
        packaging: "jar",
        classifier: wrongClassifier,
        cacheFile: wrongClassifierFile,
        allowFailure: true,
      }),
    );
    check(wrongClassifierConsumer.result.code !== 0, "Maven consumed the wrong classifier");
    check(
      !(await pathExists(wrongClassifierConsumer.file)),
      "Wrong classifier negative case created a consumer JAR",
    );
    const wrongClassifierWorkerGet = harness
      .recordsFor(
        "classifier-wrong-consume",
        `/maven/${releaseRepository.slug}/${wrongClassifierRelative}`,
      )
      .find((record) => record.method === "GET");
    const wrongClassifierRejected = wrongClassifierWorkerGet?.status === 404;
    check(wrongClassifierRejected, "Wrong classifier target GET was not recorded as status 404");

    const bomArtifactId = `bom-${harness.identity.random.slice(0, 8)}`;
    const bomFile = resolve(harness.root, "fixtures/bom/bom.pom");
    await harness.writeText(
      "fixtures/bom/bom.pom",
      projectPom(harness.identity.groupId, bomArtifactId, harness.identity.releaseVersion, "pom"),
    );
    await harness.withLabel("bom-publish", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "bom-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherReleaseCache,
          env: authenticatedEnv,
          repository: releaseRepository,
          file: bomFile,
          groupId: harness.identity.groupId,
          artifactId: bomArtifactId,
          version: harness.identity.releaseVersion,
          packaging: "pom",
          generatePom: false,
          pomFile: bomFile,
        }),
      }),
    );
    const bomConsumer = await harness.withLabel("bom-consume", () =>
      consumeArtifact(harness, {
        name: "bom-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerBomCache,
        repository: releaseRepository,
        artifactId: bomArtifactId,
        version: harness.identity.releaseVersion,
        packaging: "pom",
        cacheFile: mavenFileName(bomArtifactId, harness.identity.releaseVersion, null, "pom"),
      }),
    );
    check(
      sha256Bytes(await readFile(bomConsumer.file)) === sha256Bytes(await readFile(bomFile)),
      "BOM POM hash mismatch",
    );
    const bomHash = sha256Bytes(await readFile(bomFile));
    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${mavenPath(
        harness.identity.groupPath,
        bomArtifactId,
        harness.identity.releaseVersion,
        mavenFileName(bomArtifactId, harness.identity.releaseVersion, null, "pom"),
      )}`,
      "sha256",
      bomHash,
      harness.credentials.publisher,
      "release-bom-checksum",
      check,
    );

    const aarArtifactId = `aar-${harness.identity.random.slice(0, 8)}`;
    const aarPomFile = await harness.writeText(
      "fixtures/aar/artifact.pom",
      projectPom(harness.identity.groupId, aarArtifactId, harness.identity.releaseVersion, "aar"),
    );
    check(
      firstFixture.aarEntries.includes("AndroidManifest.xml"),
      "AAR fixture lacks AndroidManifest.xml",
    );
    check(firstFixture.aarEntries.includes("classes.jar"), "AAR fixture lacks classes.jar");
    await harness.withLabel("aar-publish", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "aar-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherReleaseCache,
          env: authenticatedEnv,
          repository: releaseRepository,
          file: firstFixture.aarFile,
          groupId: harness.identity.groupId,
          artifactId: aarArtifactId,
          version: harness.identity.releaseVersion,
          packaging: "aar",
          extension: "aar",
          pomFile: aarPomFile,
        }),
      }),
    );
    const aarPomResponse = await harness.withLabel("aar-pom-download", () =>
      harness.request(
        `/maven/${releaseRepository.slug}/${mavenPath(
          harness.identity.groupPath,
          aarArtifactId,
          harness.identity.releaseVersion,
          mavenFileName(aarArtifactId, harness.identity.releaseVersion, null, "pom"),
        )}`,
        { credential: harness.credentials.publisher },
      ),
    );
    check(aarPomResponse.status === 200, "AAR context POM GET did not return 200");
    check(
      aarPomResponse.sha256 === sha256Bytes(await readFile(aarPomFile)),
      "AAR context POM hash mismatch",
    );
    const aarConsumer = await harness.withLabel("aar-consume", () =>
      consumeArtifact(harness, {
        name: "aar-consume",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerAarCache,
        repository: releaseRepository,
        artifactId: aarArtifactId,
        version: harness.identity.releaseVersion,
        packaging: "aar",
        cacheFile: mavenFileName(aarArtifactId, harness.identity.releaseVersion, null, "aar"),
      }),
    );
    check(
      (await sha256File(aarConsumer.file)) === firstFixture.hashes.aar,
      "AAR consumer hash mismatch",
    );
    await assertChecksum(
      harness,
      `${releaseRepository.slug}/${mavenPath(
        harness.identity.groupPath,
        aarArtifactId,
        harness.identity.releaseVersion,
        mavenFileName(aarArtifactId, harness.identity.releaseVersion, null, "aar"),
      )}`,
      "sha256",
      firstFixture.hashes.aar,
      harness.credentials.publisher,
      "release-aar-checksum",
      check,
    );

    const noAuthResult = await harness.withLabel("maven-private-401", () =>
      runMavenCommand(harness, {
        name: "maven-private-401",
        settings: emptySettings,
        globalSettings: emptySettings,
        localRepository: failureCache,
        pom: harness.consumerPom,
        allowFailure: true,
        goals: [
          `${MAVEN_DEPENDENCY_PLUGIN}:get`,
          `-Dartifact=${artifactCoordinates(
            harness.identity.groupId,
            harness.identity.artifactId,
            harness.identity.releaseVersion,
            "jar",
          )}`,
          "-Dtransitive=false",
          `-DremoteRepositories=${MavenServerId}::default::${harness.repositoryUrl(releaseRepository.slug)}`,
        ],
      }),
    );
    check(noAuthResult.code !== 0, "Maven without credentials unexpectedly succeeded");
    check(
      harness
        .recordsFor("maven-private-401")
        .some((record) => record.status === 401 && record.responseHeaders["www-authenticate"]),
      "Maven private request did not observe a 401 Basic challenge",
    );

    const badSecret = `${harness.credentials.publisher.secret.slice(0, -1)}${
      harness.credentials.publisher.secret.endsWith("A") ? "B" : "A"
    }`;
    const badCredentialResult = await harness.withLabel("maven-bad-credential", () =>
      runMavenCommand(harness, {
        name: "maven-bad-credential",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: failureCache,
        pom: harness.consumerPom,
        allowFailure: true,
        env: {
          MAVEN_IT_TOKEN_ID: harness.credentials.publisher.tokenId,
          MAVEN_IT_SECRET: badSecret,
        },
        goals: [
          `${MAVEN_DEPENDENCY_PLUGIN}:get`,
          `-Dartifact=${artifactCoordinates(
            harness.identity.groupId,
            harness.identity.artifactId,
            harness.identity.releaseVersion,
            "jar",
          )}`,
          "-Dtransitive=false",
          `-DremoteRepositories=${MavenServerId}::default::${harness.repositoryUrl(releaseRepository.slug)}`,
        ],
      }),
    );
    check(badCredentialResult.code !== 0, "Maven with bad credentials unexpectedly succeeded");
    check(
      harness.recordsFor("maven-bad-credential").some((record) => record.status === 401),
      "Bad Maven credentials did not produce a recorded 401",
    );

    const readOnlyEnv = {
      MAVEN_IT_TOKEN_ID: harness.credentials.readOnly.tokenId,
      MAVEN_IT_SECRET: harness.credentials.readOnly.secret,
    };
    const readOnlyVersion = `8.0.${Number.parseInt(harness.identity.random.slice(0, 6), 16)}`;
    const readOnlyResult = await harness.withLabel("maven-read-only-publish", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "maven-read-only-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: failureCache,
          env: readOnlyEnv,
          repository: releaseRepository,
          file: firstFixture.jarFile,
          groupId: harness.identity.groupId,
          artifactId: harness.identity.artifactId,
          version: readOnlyVersion,
          packaging: "jar",
          allowFailure: true,
        }),
      }),
    );
    check(readOnlyResult.code !== 0, "Read-only Maven publish unexpectedly succeeded");
    check(
      harness.recordsFor("maven-read-only-publish").some((record) => record.status === 403),
      "Read-only Maven publish was not rejected with 403",
    );

    const narrowArtifactId = harness.identity.narrowArtifactId;
    const narrowVersion = harness.identity.narrowVersion;
    const narrowEnv = {
      MAVEN_IT_TOKEN_ID: harness.credentials.narrow.tokenId,
      MAVEN_IT_SECRET: harness.credentials.narrow.secret,
    };
    const narrowResult = await harness.withLabel("maven-narrow-scope-publish", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "maven-narrow-scope-publish",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: failureCache,
          env: narrowEnv,
          repository: releaseRepository,
          file: firstFixture.jarFile,
          groupId: harness.identity.groupId,
          artifactId: narrowArtifactId,
          version: narrowVersion,
          packaging: "jar",
          allowFailure: true,
        }),
      }),
    );
    check(narrowResult.code !== 0, "Narrow-scope Maven publish unexpectedly succeeded");
    const narrowFailures = harness
      .recordsFor("maven-narrow-scope-publish")
      .filter((record) => record.status === 403);
    check(
      harness
        .recordsFor("maven-narrow-scope-publish")
        .some(
          (record) =>
            record.method === "PUT" &&
            record.status === 201 &&
            record.path.includes(
              `/${narrowArtifactId}/${narrowVersion}/${narrowArtifactId}-${narrowVersion}`,
            ),
        ),
      "Narrow-scope Maven token could not publish its explicitly granted version files",
    );
    check(
      narrowFailures.some((record) =>
        record.path.endsWith(`/${narrowArtifactId}/maven-metadata.xml`),
      ),
      "Narrow-scope Maven publish did not fail on the uncovered parent metadata",
    );

    const snapshotFixtureOne = await createJavaArtifactFixture({
      root: resolve(fixtureRoot, "snapshot-1"),
      groupPath: harness.identity.groupPath,
      value: `snapshot-one-${harness.identity.random}`,
      secrets: harness.secrets,
    });
    const snapshotVersion = "2.0-SNAPSHOT";
    const snapshotMetadataRelative = mavenPath(
      harness.identity.groupPath,
      harness.identity.artifactId,
      snapshotVersion,
      "maven-metadata.xml",
    );
    const snapshotConsumerFileOne = mavenFileName(
      harness.identity.artifactId,
      snapshotVersion,
      null,
      "jar",
    );

    await harness.withLabel("snapshot-publish-1", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "snapshot-publish-1",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherSnapshotCache,
          env: authenticatedEnv,
          repository: snapshotRepository,
          file: snapshotFixtureOne.jarFile,
          groupId: harness.identity.groupId,
          artifactId: harness.identity.artifactId,
          version: snapshotVersion,
          packaging: "jar",
          sources: snapshotFixtureOne.sourcesJar,
          javadoc: snapshotFixtureOne.javadocJar,
        }),
      }),
    );
    const snapshotConsumerOne = await harness.withLabel("snapshot-consume-1", () =>
      consumeArtifact(harness, {
        name: "snapshot-consume-1",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerSnapshotOneCache,
        repository: snapshotRepository,
        artifactId: harness.identity.artifactId,
        version: snapshotVersion,
        packaging: "jar",
        cacheFile: snapshotConsumerFileOne,
      }),
    );
    check(
      (await sha256File(snapshotConsumerOne.file)) === snapshotFixtureOne.hashes.jar,
      "First SNAPSHOT consumer hash mismatch",
    );

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_100));
    const snapshotFixtureTwo = await createJavaArtifactFixture({
      root: resolve(fixtureRoot, "snapshot-2"),
      groupPath: harness.identity.groupPath,
      value: `snapshot-two-${harness.identity.random}`,
      secrets: harness.secrets,
    });
    check(
      snapshotFixtureOne.hashes.jar !== snapshotFixtureTwo.hashes.jar,
      "The two SNAPSHOT JAR fixtures have identical bytes",
    );
    await harness.withLabel("snapshot-publish-2", () =>
      runMavenCommand(harness, {
        ...deployArguments(harness, {
          name: "snapshot-publish-2",
          settings: authenticatedSettings,
          globalSettings: emptySettings,
          localRepository: publisherSnapshotCache,
          env: authenticatedEnv,
          repository: snapshotRepository,
          file: snapshotFixtureTwo.jarFile,
          groupId: harness.identity.groupId,
          artifactId: harness.identity.artifactId,
          version: snapshotVersion,
          packaging: "jar",
          sources: snapshotFixtureTwo.sourcesJar,
          javadoc: snapshotFixtureTwo.javadocJar,
        }),
      }),
    );
    for (const label of ["snapshot-publish-1", "snapshot-publish-2"]) {
      const snapshotPublishRecords = harness.recordsFor(label);
      check(
        snapshotPublishRecords.some(
          (record) => record.status === 401 && record.responseHeaders["www-authenticate"],
        ),
        `${label} did not receive the expected private Basic challenge`,
      );
      check(
        snapshotPublishRecords.some(
          (record) => record.method === "PUT" && (record.status === 201 || record.status === 204),
        ),
        `${label} did not succeed after the authenticated Basic retry`,
      );
    }
    const snapshotConsumerTwo = await harness.withLabel("snapshot-consume-2", () =>
      consumeArtifact(harness, {
        name: "snapshot-consume-2",
        settings: authenticatedSettings,
        globalSettings: emptySettings,
        localRepository: consumerSnapshotTwoCache,
        repository: snapshotRepository,
        artifactId: harness.identity.artifactId,
        version: snapshotVersion,
        packaging: "jar",
        cacheFile: snapshotConsumerFileOne,
      }),
    );
    check(
      (await sha256File(snapshotConsumerTwo.file)) === snapshotFixtureTwo.hashes.jar,
      "Second fresh SNAPSHOT consumer did not receive the second JAR bytes",
    );

    const snapshotMetadata = await harness.withLabel("snapshot-metadata-raw", () =>
      harness.request(`/maven/${snapshotRepository.slug}/${snapshotMetadataRelative}`, {
        credential: harness.credentials.publisher,
      }),
    );
    check(snapshotMetadata.status === 200, "SNAPSHOT metadata GET did not return 200");
    const snapshotMetadataGetRecord = harness.recordsFor(
      "snapshot-metadata-raw",
      `/maven/${snapshotRepository.slug}/${snapshotMetadataRelative}`,
    )[0];
    check(
      snapshotMetadataGetRecord?.responseSha256 === snapshotMetadata.sha256,
      "SNAPSHOT metadata recorder hash does not match the raw response",
    );
    const metadataText = Buffer.from(snapshotMetadata.body).toString("utf8");
    check(
      /<timestamp>\d{8}\.\d{6}<\/timestamp>/u.test(metadataText),
      "SNAPSHOT metadata lacks timestamp",
    );
    check(
      /<buildNumber>[2-9]\d*<\/buildNumber>/u.test(metadataText),
      "SNAPSHOT metadata buildNumber did not advance",
    );
    check(
      /<extension>jar<\/extension>[\s\S]*?<value>[^<]*\d{8}\.\d{6}-\d+<\/value>/u.test(
        metadataText,
      ),
      "SNAPSHOT metadata lacks a timestamped JAR value",
    );
    check(
      /<classifier>sources<\/classifier>/u.test(metadataText),
      "SNAPSHOT metadata lacks sources classifier",
    );
    check(
      /<classifier>javadoc<\/classifier>/u.test(metadataText),
      "SNAPSHOT metadata lacks javadoc classifier",
    );
    check(
      /<extension>pom<\/extension>/u.test(metadataText),
      "SNAPSHOT metadata lacks POM extension",
    );
    const latestJarMatch =
      /<snapshotVersion>\s*<extension>jar<\/extension>\s*<value>([^<]+)<\/value>[\s\S]*?<\/snapshotVersion>/u.exec(
        metadataText,
      );
    check(
      latestJarMatch?.[1] !== undefined,
      "SNAPSHOT metadata lacks latest unclassified JAR coordinates",
    );
    const timestampedJarFile = `${harness.identity.artifactId}-${latestJarMatch?.[1]}.jar`;
    const timestampedJarRelative = mavenPath(
      harness.identity.groupPath,
      harness.identity.artifactId,
      snapshotVersion,
      timestampedJarFile,
    );
    const timestampedJar = await harness.withLabel("snapshot-latest-jar", () =>
      harness.request(`/maven/${snapshotRepository.slug}/${timestampedJarRelative}`, {
        credential: harness.credentials.publisher,
      }),
    );
    check(timestampedJar.status === 200, "Latest timestamped SNAPSHOT JAR did not return 200");
    check(
      timestampedJar.sha256 === snapshotFixtureTwo.hashes.jar,
      "Latest timestamped JAR hash mismatch",
    );
    const snapshotMetadataPut = successfulPut(
      harness.records,
      `/maven/${snapshotRepository.slug}/${snapshotMetadataRelative}`,
    );
    check(snapshotMetadataPut !== undefined, "SNAPSHOT metadata was not uploaded by Maven");
    check(
      snapshotMetadataPut?.requestSha256 === snapshotMetadata.sha256,
      "SNAPSHOT metadata raw PUT and GET hashes differ",
    );
    await assertChecksum(
      harness,
      `${snapshotRepository.slug}/${snapshotMetadataRelative}`,
      "sha256",
      snapshotMetadata.sha256,
      harness.credentials.publisher,
      "snapshot-metadata-checksum",
      check,
    );

    const mavenCommandRecords = harness.commands.filter((command) =>
      command.command.startsWith("mvn "),
    );
    check(
      mavenCommandRecords.length > 0 &&
        mavenCommandRecords.every((command) =>
          command.command.includes(`-Duser.home=${runLocalMavenHome}`),
        ),
      "At least one Maven command did not use the run-local user.home",
    );
    const requestCounts = Object.fromEntries(
      [...new Set(harness.records.map((record) => record.label))].map((label) => [
        label,
        harness.records.filter((record) => record.label === label).length,
      ]),
    );
    const statusCounts = Object.fromEntries(
      [...new Set(harness.records.map((record) => String(record.status)))]
        .sort()
        .map((status) => [
          status,
          harness.records.filter((record) => String(record.status) === status).length,
        ]),
    );
    summary.status = "passed";
    summary.assertions = assertions;
    const mavenCommands = harness.commands.filter((command) =>
      command.command.startsWith("mvn "),
    ).length;
    const gradleCommands = harness.commands.filter((command) =>
      command.command.includes("tests/fixtures/gradle/consumer/gradlew"),
    ).length;
    summary.counts = {
      clientCases: 6,
      commands: harness.commands.length,
      mavenCommands,
      gradleCommands,
      assertions,
      requests: harness.records.length,
      byScenario: requestCounts,
      byStatus: statusCounts,
    };
    summary.artifacts = {
      releaseJarSha256: firstFixture.hashes.jar,
      releasePomSha256: releasePomResponse.sha256,
      releaseSourcesSha256: firstFixture.hashes.sources,
      releaseJavadocSha256: firstFixture.hashes.javadoc,
      releaseMetadataSha256: releaseMetadataResponse.sha256,
      signedMavenJarSha256: signedFixture.hashes.jar,
      bomSha256: bomHash,
      aarSha256: firstFixture.hashes.aar,
      snapshotOneJarSha256: snapshotFixtureOne.hashes.jar,
      snapshotTwoJarSha256: snapshotFixtureTwo.hashes.jar,
      snapshotMetadataSha256: snapshotMetadata.sha256,
      snapshotMetadataBytes: snapshotMetadata.body.byteLength,
      latestTimestampedJarSha256: timestampedJar.sha256,
      gradleMavenReleaseJarSha256: gradleDownloadedJarSha256,
    };
    summary.signatures = signatureEvidence;
    summary.signing = {
      plugin: "maven-gpg-plugin:3.2.8",
      signer: "bc",
      keyInRunRoot: true,
      keyFileMode: "0600",
      privateKeyPrinted: false,
      signatureCount: signatureEvidence.length,
      signaturesVerified: signatureEvidence.every((signature) => signature.verified),
    };
    summary.aar = {
      artifactId: aarArtifactId,
      entries: firstFixture.aarEntries,
      packaging: "aar",
      publishMode: "deploy-file-context-pom",
      androidRuntimeCompatibilityClaimed: false,
    };
    summary.customClassifier = {
      classifier: customClassifier,
      artifactPath: customClassifierRelative,
      artifactSha256: customClassifierFixture.hashes.jar,
      workerRequest: {
        path: customClassifierWorkerGet?.path,
        status: customClassifierWorkerGet?.status,
        responseSha256: customClassifierWorkerGet?.responseSha256,
      },
      deleteStatus: deleteClassifierResponse.status,
      deleted: deleteClassifierResponse.status === 204 && afterDeleteClassifier.status === 404,
      missingClassifierRejected,
      wrongClassifierRejected,
      missingClassifierResponse: {
        path: missingClassifierWorkerGet?.path,
        status: missingClassifierWorkerGet?.status,
      },
      wrongClassifierResponse: {
        path: wrongClassifierWorkerGet?.path,
        status: wrongClassifierWorkerGet?.status,
      },
    };
    summary.mavenSettings = {
      schemaVersion: "1.3.0",
      settingsPath: relative(harness.root, authenticatedSettings),
      repositoryOrigin: new URL(harness.publicOrigin).origin,
      credentialScope: "strict",
      releaseNoUnauthorizedResponses: !harness
        .recordsFor("release-publish")
        .some((record) => record.status === 401),
      snapshotChallengeObserved: ["snapshot-publish-1", "snapshot-publish-2"].every((label) =>
        harness.recordsFor(label).some((record) => record.status === 401),
      ),
      releaseAndSnapshotPublishSucceeded: true,
    };
    summary.mavenUserHome = {
      path: relative(harness.root, runLocalMavenHome),
      allMavenCommandsRunLocal: true,
      commandCount: mavenCommandRecords.length,
      userHomeOverridden: true,
    };
    summary.crossClient = {
      provider: "maven",
      consumer: "gradle",
      repository: releaseRepository.slug,
      groupId: harness.identity.groupId,
      artifactId: harness.identity.artifactId,
      version: harness.identity.releaseVersion,
      gradleVersion: REQUIRED_GRADLE_VERSION,
      task: "copyResolved",
      gradleUserHome: relative(harness.root, gradleUserHome),
      buildDirectory: relative(harness.root, gradleBuildDirectory),
      projectCacheDirectory: relative(harness.root, gradleProjectCacheDirectory),
      toolCachePath: relative(repositoryRoot, gradleWrapperToolCachePath),
      toolCacheDistributionSha256: gradleToolCache.distributionSha256,
      toolCacheReused: true,
      downloadedJar: relative(harness.root, gradleDownloadedJar),
      downloadedJarSha256: gradleDownloadedJarSha256,
      workerRequest: {
        path: gradleWorkerGet?.path,
        status: gradleWorkerGet?.status,
        responseSha256: gradleWorkerGet?.responseSha256,
      },
      compileJavaTriggered: false,
      freshCaches: {
        gradleUserHome: true,
        buildDirectory: true,
        projectCacheDirectory: true,
      },
      verifiedBy: ["fresh Maven consumer cache", "fresh Gradle consumer cache"],
    };
    summary.requests = {
      byScenario: requestCounts,
      byStatus: statusCounts,
      evidence: "reports/requests.ndjson",
    };
    const reportPath = await harness.writeReport(summary);
    const receiptPath = resolve(harness.reportsDirectory, "receipt.json");
    await writeFile(receiptPath, stableJson({ ...summary, report: reportPath }), {
      encoding: "utf8",
      mode: 0o600,
    });
    console.log(
      JSON.stringify({
        status: "passed",
        runRoot: harness.root,
        report: reportPath,
        assertions,
        requests: harness.records.length,
        statuses: statusCounts,
      }),
    );
  } catch (error) {
    summary.status = "failed";
    summary.assertions = assertions;
    summary.failure = error instanceof Error ? error.message : String(error);
    summary.counts = {
      clientCases: 6,
      mavenCommands: harness.commands.length,
      assertions,
      requests: harness.records.length,
    };
    const failurePath = await harness.writeReport(summary);
    console.error(
      JSON.stringify({
        status: "failed",
        runRoot: harness.root,
        report: failurePath,
        error: summary.failure,
      }),
    );
    throw error;
  } finally {
    await harness.close();
  }
}

main().catch((error) => {
  if (error instanceof Error) {
    console.error(error.message);
  } else {
    console.error(String(error));
  }
  process.exitCode = 1;
});
