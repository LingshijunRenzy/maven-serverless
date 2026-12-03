import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

import {
  credentialsPath,
  ensureBootstrapSecretFile,
  fixtureDirectory,
  loadLocalConfig,
  runDoctor,
  runLocalD1,
  sqlString,
} from "./local-config.mjs";

const repositories = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    slug: "local-public",
    displayName: "Local Public",
    visibility: "public",
    versionPolicy: "release",
    allowRedeploy: false,
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    slug: "local-private",
    displayName: "Local Private",
    visibility: "private",
    versionPolicy: "mixed",
    allowRedeploy: false,
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    slug: "local-disabled",
    displayName: "Local Disabled",
    visibility: "private",
    versionPolicy: "snapshot",
    allowRedeploy: true,
    status: "disabled",
  },
];

const tokenDefinitions = [
  {
    name: "admin",
    role: "admin",
    grants: [],
  },
  {
    name: "readOnly",
    role: "service",
    grants: [{ repository: "local-private", prefix: "com/acme", capability: "read" }],
  },
  {
    name: "deployOnly",
    role: "service",
    grants: [{ repository: "local-private", prefix: "com/acme", capability: "deploy" }],
  },
  {
    name: "deleteOnly",
    role: "service",
    grants: [{ repository: "local-private", prefix: "com/acme", capability: "delete" }],
  },
];

function hashSecret(tokenId, secret) {
  return createHash("sha256").update(`${tokenId}\0${secret}`, "utf8").digest("hex");
}

function validateCredential(tokenId, secret, secretHash) {
  return (
    /^t_[A-Za-z0-9_-]{16}$/u.test(tokenId) &&
    /^[A-Za-z0-9_-]{43}$/u.test(secret) &&
    /^[0-9a-f]{64}$/u.test(secretHash) &&
    hashSecret(tokenId, secret) === secretHash
  );
}

function createCredentials() {
  return {
    version: 1,
    environment: "local",
    repositories: Object.fromEntries(
      repositories.map((repository) => [
        repository.slug,
        {
          id: repository.id,
          visibility: repository.visibility,
          status: repository.status ?? "active",
        },
      ]),
    ),
    tokens: Object.fromEntries(
      tokenDefinitions.map((definition) => {
        const tokenId = `t_${randomBytes(12).toString("base64url")}`;
        const secret = randomBytes(32).toString("base64url");
        return [
          definition.name,
          {
            tokenId,
            secret,
            secretHash: hashSecret(tokenId, secret),
            role: definition.role,
            grants: definition.grants,
          },
        ];
      }),
    ),
  };
}

function writeCredentials(credentials) {
  mkdirSync(fixtureDirectory, { recursive: true, mode: 0o700 });
  chmodSync(fixtureDirectory, 0o700);
  writeFileSync(credentialsPath, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  chmodSync(credentialsPath, 0o600);
}

function readCredentials() {
  chmodSync(credentialsPath, 0o600);
  const parsed = JSON.parse(readFileSync(credentialsPath, "utf8"));
  if (parsed?.version !== 1 || parsed?.environment !== "local") {
    throw new Error("existing local fixture credentials have an unsupported schema");
  }
  for (const definition of tokenDefinitions) {
    const token = parsed.tokens?.[definition.name];
    if (
      token?.role !== definition.role ||
      !validateCredential(token.tokenId, token.secret, token.secretHash)
    ) {
      throw new Error("existing local fixture credentials are invalid; they were not overwritten");
    }
  }
  return parsed;
}

function credential() {
  if (existsSync(credentialsPath)) {
    return readCredentials();
  }
  const created = createCredentials();
  writeCredentials(created);
  return created;
}

function seedSql(credentials, now) {
  const statements = [];
  for (const repository of repositories) {
    statements.push(`
      INSERT OR IGNORE INTO repositories (
        id, slug, display_name, visibility, version_policy, allow_redeploy,
        status, revision, created_at, updated_at
      ) VALUES (
        ${sqlString(repository.id)}, ${sqlString(repository.slug)},
        ${sqlString(repository.displayName)}, ${sqlString(repository.visibility)},
        ${sqlString(repository.versionPolicy)}, ${repository.allowRedeploy ? 1 : 0},
        ${sqlString(repository.status ?? "active")}, 1, ${now}, ${now}
      );
      INSERT OR IGNORE INTO directories (
        repository_id, path, parent_path, name, created_at
      ) VALUES (${sqlString(repository.id)}, '', NULL, '', ${now});
    `);
  }

  for (const definition of tokenDefinitions) {
    const token = credentials.tokens[definition.name];
    statements.push(`
      INSERT OR IGNORE INTO tokens (
        id, label, secret_hash, role, expires_at, revoked_at, created_at
      ) VALUES (
        ${sqlString(token.tokenId)}, ${sqlString(`Local ${definition.name} fixture`)},
        ${sqlString(token.secretHash)}, ${sqlString(token.role)},
        ${now + 365 * 24 * 60 * 60 * 1000}, NULL, ${now}
      );
    `);
    for (const grant of definition.grants) {
      const repository = repositories.find((candidate) => candidate.slug === grant.repository);
      statements.push(`
        INSERT OR IGNORE INTO grants (
          token_id, repository_id, prefix, capability, created_at
        ) VALUES (
          ${sqlString(token.tokenId)}, ${sqlString(repository.id)},
          ${sqlString(grant.prefix)}, ${sqlString(grant.capability)}, ${now}
        );
      `);
    }
  }
  return statements.join("\n");
}

function verificationSql(credentials) {
  const conditions = [];
  for (const repository of repositories) {
    conditions.push(
      `EXISTS (
        SELECT 1 FROM repositories
        WHERE id = ${sqlString(repository.id)}
          AND slug = ${sqlString(repository.slug)}
      )`,
    );
  }
  for (const definition of tokenDefinitions) {
    const token = credentials.tokens[definition.name];
    conditions.push(
      `EXISTS (
        SELECT 1 FROM tokens
        WHERE id = ${sqlString(token.tokenId)}
          AND secret_hash = ${sqlString(token.secretHash)}
          AND role = ${sqlString(token.role)}
      )`,
    );
    for (const grant of definition.grants) {
      const repository = repositories.find((candidate) => candidate.slug === grant.repository);
      conditions.push(
        `EXISTS (
          SELECT 1 FROM grants
          WHERE token_id = ${sqlString(token.tokenId)}
            AND repository_id = ${sqlString(repository.id)}
            AND prefix = ${sqlString(grant.prefix)}
            AND capability = ${sqlString(grant.capability)}
        )`,
      );
    }
  }
  return `
    SELECT CASE WHEN ${conditions.map((condition) => `(${condition})`).join(" AND ")}
      THEN 1 ELSE 0 END AS valid;
  `;
}

function verifySeedResult(credentials) {
  const output = runLocalD1(verificationSql(credentials), true);
  const start = output.indexOf("[");
  const end = output.lastIndexOf("]");
  if (start === -1 || end < start) {
    throw new Error("could not parse local D1 verification output");
  }
  const parsed = JSON.parse(output.slice(start, end + 1));
  if (parsed?.[0]?.results?.[0]?.valid !== 1) {
    throw new Error("existing local fixture data conflicts with private credentials");
  }
}

try {
  loadLocalConfig();
  runDoctor("runtime");
  ensureBootstrapSecretFile();
  const credentials = credential();
  runLocalD1(seedSql(credentials, Date.now()));
  verifySeedResult(credentials);
  console.log(
    JSON.stringify({
      status: "seeded",
      persistence: ".state/dev",
      credentials: ".state/local-fixtures/credentials.json",
      repositories: repositories.map((repository) => repository.slug),
      tokenIds: Object.values(credentials.tokens).map((token) => token.tokenId),
      secrets: "[redacted; private credentials file mode 0600]",
    }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : "local seeding failed");
  process.exitCode = 1;
}
