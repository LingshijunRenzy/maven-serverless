import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { credentialsPath, loadLocalConfig, repositoryRoot, runDoctor } from "./local-config.mjs";

const jarFixturePath = resolve(
  repositoryRoot,
  "tests/fixtures/gradle/publisher/gradle/wrapper/gradle-wrapper.jar",
);

function pomXml(groupId, artifactId, version, description) {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>${artifactId}</artifactId>
  <version>${version}</version>
  <packaging>jar</packaging>
  <name>${artifactId}</name>
  <description>${description}</description>
</project>
`,
  );
}

function metadataXml(groupId, artifactId, versions) {
  const versionEntries = versions
    .map((version) => `      <version>${version}</version>`)
    .join("\n");
  const latest = versions.at(-1) ?? "";
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>
<metadata>
  <groupId>${groupId}</groupId>
  <artifactId>${artifactId}</artifactId>
  <versioning>
    <latest>${latest}</latest>
    <release>${latest}</release>
    <versions>
${versionEntries}
    </versions>
    <lastUpdated>20261204120000</lastUpdated>
  </versioning>
</metadata>
`,
  );
}

async function createArtifacts() {
  const jar = await readFile(jarFixturePath);
  return [
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.2.0/storefront-api-1.2.0.jar",
      body: jar,
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.2.0/storefront-api-1.2.0.pom",
      body: pomXml("com.example", "storefront-api", "1.2.0", "Public demo storefront API"),
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.3.0/storefront-api-1.3.0.jar",
      body: jar,
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.3.0/storefront-api-1.3.0.pom",
      body: pomXml("com.example", "storefront-api", "1.3.0", "Public demo storefront API"),
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.3.0/storefront-api-1.3.0-sources.jar",
      body: jar,
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/1.3.0/storefront-api-1.3.0-javadoc.jar",
      body: jar,
    },
    {
      repository: "local-public",
      path: "com/example/storefront-api/maven-metadata.xml",
      body: metadataXml("com.example", "storefront-api", ["1.2.0", "1.3.0"]),
    },
    {
      repository: "local-public",
      path: "com/example/analytics-sdk/0.9.0/analytics-sdk-0.9.0.jar",
      body: jar,
    },
    {
      repository: "local-public",
      path: "com/example/analytics-sdk/0.9.0/analytics-sdk-0.9.0.pom",
      body: pomXml("com.example", "analytics-sdk", "0.9.0", "Public demo analytics SDK"),
    },
    {
      repository: "local-private",
      path: "com/acme/billing-service/2.1.0/billing-service-2.1.0.jar",
      body: jar,
    },
    {
      repository: "local-private",
      path: "com/acme/billing-service/2.1.0/billing-service-2.1.0.pom",
      body: pomXml("com.acme", "billing-service", "2.1.0", "Private demo billing service"),
    },
    {
      repository: "local-private",
      path: "com/acme/billing-service/2.1.0/billing-service-2.1.0-sources.jar",
      body: jar,
    },
    {
      repository: "local-private",
      path: "com/acme/billing-service/maven-metadata.xml",
      body: metadataXml("com.acme", "billing-service", ["2.1.0"]),
    },
    {
      repository: "local-private",
      path: "com/acme/feature-demo/3.0.0-SNAPSHOT/feature-demo-3.0.0-SNAPSHOT.jar",
      body: jar,
    },
    {
      repository: "local-private",
      path: "com/acme/feature-demo/3.0.0-SNAPSHOT/feature-demo-3.0.0-SNAPSHOT.pom",
      body: pomXml("com.acme", "feature-demo", "3.0.0-SNAPSHOT", "Private demo snapshot"),
    },
  ];
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readCredentials() {
  const credentials = JSON.parse(await readFile(credentialsPath, "utf8"));
  const admin = credentials?.tokens?.admin;
  if (
    typeof admin?.tokenId !== "string" ||
    !/^t_[A-Za-z0-9_-]{16}$/u.test(admin.tokenId) ||
    typeof admin?.secret !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/u.test(admin.secret)
  ) {
    throw new Error("local fixture admin credentials are missing or invalid");
  }
  return admin;
}

async function uploadArtifact(origin, admin, artifact) {
  const authorization = `Basic ${Buffer.from(`${admin.tokenId}:${admin.secret}`).toString("base64")}`;
  const artifactUrl = `${origin}/maven/${artifact.repository}/${artifact.path}`;
  const existing = await fetch(artifactUrl, {
    cache: "no-store",
    headers: { Authorization: authorization },
  });
  if (existing.status === 200) {
    const existingBytes = Buffer.from(await existing.arrayBuffer());
    if (sha256(existingBytes) === sha256(artifact.body)) {
      return "unchanged";
    }
    throw new Error(`artifact already exists with different content: ${artifact.path}`);
  }
  if (existing.status !== 404) {
    throw new Error(`artifact lookup failed with HTTP ${existing.status}: ${artifact.path}`);
  }

  const response = await fetch(artifactUrl, {
    method: "PUT",
    cache: "no-store",
    redirect: "error",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/octet-stream",
    },
    body: artifact.body,
  });
  if (response.status !== 201 && response.status !== 204) {
    throw new Error(`artifact upload failed with HTTP ${response.status}: ${artifact.path}`);
  }
  return "uploaded";
}

try {
  const config = loadLocalConfig();
  runDoctor("runtime");
  const admin = await readCredentials();
  const artifacts = await createArtifacts();
  const statuses = { uploaded: 0, unchanged: 0 };
  for (const artifact of artifacts) {
    const status = await uploadArtifact(config.vars.APP_ORIGIN, admin, artifact);
    statuses[status] += 1;
  }
  console.log(
    JSON.stringify({
      status: "seeded",
      origin: config.vars.APP_ORIGIN,
      repositories: [...new Set(artifacts.map((artifact) => artifact.repository))],
      artifacts: artifacts.length,
      uploaded: statuses.uploaded,
      unchanged: statuses.unchanged,
      credentials: "[redacted]",
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "local artifact seeding failed");
  process.exitCode = 1;
}
