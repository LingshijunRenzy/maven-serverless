import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, relative, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { buildChildEnvironment } from "./local-config.mjs";

export const RECOVERY_MANIFEST_VERSION = 3;
export const RECOVERY_MANIFEST_FORMAT = "maven-serverless-recovery";
export const RECOVERY_OPERATION_POLICY = "terminal-only";

const repositoryRoot = resolve(import.meta.dirname, "..");
const recoveryRunsRoot = resolve(repositoryRoot, ".state/recovery-runs");
const workerEntry = resolve(repositoryRoot, "src/index.tsx");
const wranglerSchema = resolve(repositoryRoot, "node_modules/wrangler/config-schema.json");
const lowerHexSha256 = /^[0-9a-f]{64}$/u;
const safeTableName = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const activeUploadStates = new Set(["reserved", "uploading", "object_ready"]);
const terminalOperationStates = new Set(["published", "retired", "failed", "collected"]);

export class RecoveryValidationError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = "RecoveryValidationError";
    this.code = code;
    this.details = details;
  }
}

function assertExactKeys(value, keys, label) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new RecoveryValidationError("INVALID_MANIFEST", `${label} must be an object`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      `${label} contains missing or unexpected fields`,
    );
  }
}

function assertDigest(value, label) {
  if (typeof value !== "string" || !lowerHexSha256.test(value)) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      `${label} must be a lowercase SHA-256 digest`,
    );
  }
}

function assertSize(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      `${label} must be a safe non-negative integer`,
    );
  }
}

function assertString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw new RecoveryValidationError("INVALID_MANIFEST", `${label} must be a non-empty string`);
  }
}

function normalizedTables(tables) {
  return [...tables].sort((left, right) => left.name.localeCompare(right.name));
}

function normalizedObjects(objects) {
  return [...objects].sort((left, right) => left.key.localeCompare(right.key));
}

function normalizedReferences(references) {
  return [...references].sort((left, right) => {
    const objectOrder = left.objectKey.localeCompare(right.objectKey);
    return objectOrder === 0 ? left.uploadId.localeCompare(right.uploadId) : objectOrder;
  });
}

function canonicalJson(value) {
  return JSON.stringify(value);
}

function sameTableCounts(left, right) {
  const normalize = (tables) =>
    Object.fromEntries(normalizedTables(tables).map((table) => [table.name, table.rowCount]));
  return canonicalJson(normalize(left)) === canonicalJson(normalize(right));
}

export function assertRecoverableOperations(operationSnapshot) {
  if (!Array.isArray(operationSnapshot)) {
    throw new RecoveryValidationError(
      "INVALID_OPERATION_SNAPSHOT",
      "upload_operations snapshot must be an array",
    );
  }
  const activeOperations = [];
  const multipartOperations = [];
  const nonTerminalOperations = [];
  const operationIds = new Set();
  let publishedCount = 0;

  for (const [index, operation] of operationSnapshot.entries()) {
    assertExactKeys(
      operation,
      ["id", "state", "multipartId", "objectKey", "size", "sha256"],
      `operationSnapshot[${index}]`,
    );
    assertString(operation.id, `operationSnapshot[${index}].id`);
    assertString(operation.state, `operationSnapshot[${index}].state`);
    if (operation.multipartId !== null && typeof operation.multipartId !== "string") {
      throw new RecoveryValidationError(
        "INVALID_OPERATION_SNAPSHOT",
        `operationSnapshot[${index}].multipartId must be null or a string`,
      );
    }
    if (operation.objectKey !== null && typeof operation.objectKey !== "string") {
      throw new RecoveryValidationError(
        "INVALID_OPERATION_SNAPSHOT",
        `operationSnapshot[${index}].objectKey must be null or a string`,
      );
    }
    if (operation.size !== null) {
      assertSize(operation.size, `operationSnapshot[${index}].size`);
    }
    if (operation.sha256 !== null) {
      assertDigest(operation.sha256, `operationSnapshot[${index}].sha256`);
    }
    if (
      operation.state === "published" &&
      (operation.objectKey === null || operation.size === null || operation.sha256 === null)
    ) {
      throw new RecoveryValidationError(
        "INVALID_OPERATION_SNAPSHOT",
        "a published operation must contain object key, size, and SHA-256 metadata",
      );
    }
    if (operationIds.has(operation.id)) {
      throw new RecoveryValidationError(
        "INVALID_OPERATION_SNAPSHOT",
        "upload_operations snapshot contains duplicate operation IDs",
      );
    }
    operationIds.add(operation.id);
    if (typeof operation.multipartId === "string" && operation.multipartId.length > 0) {
      multipartOperations.push({ id: operation.id, state: operation.state });
    }
    if (activeUploadStates.has(operation.state)) {
      activeOperations.push({ id: operation.id, state: operation.state });
    }
    if (!terminalOperationStates.has(operation.state)) {
      nonTerminalOperations.push({ id: operation.id, state: operation.state });
    }
    if (operation.state === "published") {
      publishedCount += 1;
    }
  }

  if (multipartOperations.length > 0) {
    throw new RecoveryValidationError(
      "ACTIVE_MULTIPART",
      "source upload_operations snapshot contains multipart IDs that are not portable to another bucket",
      {
        count: multipartOperations.length,
        operations: multipartOperations.slice(0, 20),
      },
    );
  }
  if (activeOperations.length > 0) {
    throw new RecoveryValidationError(
      "ACTIVE_OPERATION",
      "source upload_operations snapshot contains active upload states",
      {
        count: activeOperations.length,
        operations: activeOperations.slice(0, 20),
      },
    );
  }
  if (nonTerminalOperations.length > 0) {
    throw new RecoveryValidationError(
      "NON_TERMINAL_OPERATION",
      "source upload_operations snapshot contains states outside the terminal allowlist",
      {
        count: nonTerminalOperations.length,
        operations: nonTerminalOperations.slice(0, 20),
      },
    );
  }

  return {
    policy: RECOVERY_OPERATION_POLICY,
    totalCount: operationSnapshot.length,
    publishedCount,
    activeCount: 0,
    multipartCount: 0,
  };
}

export function validateManifest(manifest) {
  assertExactKeys(
    manifest,
    ["format", "manifestVersion", "createdAt", "database", "objects", "references"],
    "manifest",
  );
  if (manifest.format !== RECOVERY_MANIFEST_FORMAT) {
    throw new RecoveryValidationError("INVALID_MANIFEST", "manifest format is unsupported");
  }
  if (manifest.manifestVersion !== RECOVERY_MANIFEST_VERSION) {
    throw new RecoveryValidationError("INVALID_MANIFEST", "manifest version is unsupported");
  }
  assertString(manifest.createdAt, "manifest.createdAt");
  if (Number.isNaN(Date.parse(manifest.createdAt))) {
    throw new RecoveryValidationError("INVALID_MANIFEST", "manifest.createdAt is not a date");
  }

  assertExactKeys(
    manifest.database,
    ["exportSha256", "schemaSha256", "operations", "tables"],
    "manifest.database",
  );
  assertDigest(manifest.database.exportSha256, "manifest.database.exportSha256");
  assertDigest(manifest.database.schemaSha256, "manifest.database.schemaSha256");
  assertExactKeys(
    manifest.database.operations,
    ["policy", "totalCount", "publishedCount", "activeCount", "multipartCount"],
    "manifest.database.operations",
  );
  if (manifest.database.operations.policy !== RECOVERY_OPERATION_POLICY) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      "manifest upload_operations policy is unsupported",
    );
  }
  assertSize(manifest.database.operations.totalCount, "manifest.database.operations.totalCount");
  assertSize(
    manifest.database.operations.publishedCount,
    "manifest.database.operations.publishedCount",
  );
  assertSize(manifest.database.operations.activeCount, "manifest.database.operations.activeCount");
  assertSize(
    manifest.database.operations.multipartCount,
    "manifest.database.operations.multipartCount",
  );
  if (
    manifest.database.operations.publishedCount > manifest.database.operations.totalCount ||
    manifest.database.operations.activeCount !== 0 ||
    manifest.database.operations.multipartCount !== 0
  ) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      "recoverable manifests cannot contain active operations or multipart IDs",
    );
  }
  if (!Array.isArray(manifest.database.tables)) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      "manifest.database.tables must be an array",
    );
  }
  const tableNames = new Set();
  for (const [index, table] of manifest.database.tables.entries()) {
    assertExactKeys(table, ["name", "rowCount"], `manifest.database.tables[${index}]`);
    if (typeof table.name !== "string" || !safeTableName.test(table.name)) {
      throw new RecoveryValidationError(
        "INVALID_MANIFEST",
        `manifest.database.tables[${index}].name is invalid`,
      );
    }
    if (tableNames.has(table.name)) {
      throw new RecoveryValidationError(
        "INVALID_MANIFEST",
        "manifest.database.tables has duplicates",
      );
    }
    tableNames.add(table.name);
    assertSize(table.rowCount, `manifest.database.tables[${index}].rowCount`);
  }
  const uploadOperationCount = manifest.database.tables.find(
    (table) => table.name === "upload_operations",
  )?.rowCount;
  if (
    uploadOperationCount === undefined ||
    uploadOperationCount !== manifest.database.operations.totalCount
  ) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      "manifest upload_operations count disagrees with table counts",
    );
  }

  if (!Array.isArray(manifest.objects)) {
    throw new RecoveryValidationError("INVALID_MANIFEST", "manifest.objects must be an array");
  }
  const objectKeys = new Set();
  for (const [index, object] of manifest.objects.entries()) {
    assertExactKeys(object, ["key", "size", "sha256"], `manifest.objects[${index}]`);
    assertString(object.key, `manifest.objects[${index}].key`);
    if (objectKeys.has(object.key)) {
      throw new RecoveryValidationError("INVALID_MANIFEST", "manifest.objects has duplicate keys");
    }
    objectKeys.add(object.key);
    assertSize(object.size, `manifest.objects[${index}].size`);
    assertDigest(object.sha256, `manifest.objects[${index}].sha256`);
  }

  if (!Array.isArray(manifest.references)) {
    throw new RecoveryValidationError("INVALID_MANIFEST", "manifest.references must be an array");
  }
  const uploadIds = new Set();
  const referencedKeys = new Set();
  for (const [index, reference] of manifest.references.entries()) {
    assertExactKeys(
      reference,
      ["uploadId", "objectKey", "size", "sha256"],
      `manifest.references[${index}]`,
    );
    assertString(reference.uploadId, `manifest.references[${index}].uploadId`);
    assertString(reference.objectKey, `manifest.references[${index}].objectKey`);
    if (uploadIds.has(reference.uploadId)) {
      throw new RecoveryValidationError(
        "INVALID_MANIFEST",
        "manifest.references has duplicate uploads",
      );
    }
    uploadIds.add(reference.uploadId);
    if (!objectKeys.has(reference.objectKey)) {
      throw new RecoveryValidationError(
        "INVALID_MANIFEST",
        "manifest reference points to an object absent from the manifest",
      );
    }
    referencedKeys.add(reference.objectKey);
    assertSize(reference.size, `manifest.references[${index}].size`);
    assertDigest(reference.sha256, `manifest.references[${index}].sha256`);
  }
  if (referencedKeys.size !== objectKeys.size) {
    throw new RecoveryValidationError(
      "INVALID_MANIFEST",
      "manifest contains non-referenced R2 objects",
    );
  }

  return {
    tables: normalizedTables(manifest.database.tables),
    objects: normalizedObjects(manifest.objects),
    references: normalizedReferences(manifest.references),
  };
}

export async function validateRecoveryState(input) {
  const validated = validateManifest(input.manifest);
  const operationSummary = assertRecoverableOperations(input.operationSnapshot);
  const actualTables = normalizedTables(input.tableCounts);
  const actualReferences = normalizedReferences(input.references);

  if (
    operationSummary.policy !== input.manifest.database.operations.policy ||
    operationSummary.totalCount !== input.manifest.database.operations.totalCount ||
    operationSummary.publishedCount !== input.manifest.database.operations.publishedCount ||
    operationSummary.activeCount !== input.manifest.database.operations.activeCount ||
    operationSummary.multipartCount !== input.manifest.database.operations.multipartCount
  ) {
    throw new RecoveryValidationError(
      "DATABASE_OPERATIONS_MISMATCH",
      "restored upload_operations snapshot does not match the manifest policy",
    );
  }
  if (!sameTableCounts(validated.tables, actualTables)) {
    throw new RecoveryValidationError(
      "DATABASE_TABLE_COUNTS_MISMATCH",
      "restored D1 table counts do not match the manifest",
    );
  }
  assertDigest(input.schemaSha256, "restored schema digest");
  if (input.schemaSha256 !== input.manifest.database.schemaSha256) {
    throw new RecoveryValidationError(
      "DATABASE_SCHEMA_MISMATCH",
      "restored D1 schema does not match the manifest",
    );
  }
  assertDigest(input.databaseExportSha256, "restored database export digest");
  if (input.databaseExportSha256 !== input.manifest.database.exportSha256) {
    throw new RecoveryValidationError(
      "DATABASE_EXPORT_MISMATCH",
      "restored D1 catalog export does not match the manifest",
    );
  }
  if (canonicalJson(actualReferences) !== canonicalJson(validated.references)) {
    throw new RecoveryValidationError(
      "DATABASE_REFERENCES_MISMATCH",
      "restored files.upload_id/object_key references do not match the manifest",
    );
  }

  const manifestObjects = new Map(validated.objects.map((object) => [object.key, object]));
  const referencesByUploadId = new Map(
    validated.references.map((reference) => [reference.uploadId, reference]),
  );
  const operationsByUploadId = new Map(
    input.operationSnapshot.map((operation) => [operation.id, operation]),
  );
  for (const reference of validated.references) {
    const operation = operationsByUploadId.get(reference.uploadId);
    if (operation === undefined) {
      throw new RecoveryValidationError(
        "PUBLISHED_OPERATION_UNREFERENCED",
        "a files pointer does not have a corresponding upload_operation",
        { uploadId: reference.uploadId },
      );
    }
    if (operation.state !== "published") {
      throw new RecoveryValidationError(
        "REFERENCED_OPERATION_NOT_PUBLISHED",
        "a files pointer references an upload_operation that is not published",
        { uploadId: reference.uploadId, state: operation.state },
      );
    }
  }
  for (const reference of validated.references) {
    const manifestObject = manifestObjects.get(reference.objectKey);
    if (
      manifestObject === undefined ||
      reference.size !== manifestObject.size ||
      reference.sha256 !== manifestObject.sha256
    ) {
      throw new RecoveryValidationError(
        "DATABASE_REFERENCE_INCONSISTENT",
        "a files pointer disagrees with the manifest object metadata",
        { uploadId: reference.uploadId, key: reference.objectKey },
      );
    }
  }
  for (const operation of input.operationSnapshot) {
    if (operation.state !== "published") {
      continue;
    }
    const reference = referencesByUploadId.get(operation.id);
    if (
      reference === undefined ||
      operation.objectKey !== reference.objectKey ||
      operation.size !== reference.size ||
      operation.sha256 !== reference.sha256 ||
      !manifestObjects.has(operation.objectKey)
    ) {
      throw new RecoveryValidationError(
        "PUBLISHED_OPERATION_UNREFERENCED",
        "a published upload_operation is not exactly referenced by files and the manifest",
        { uploadId: operation.id },
      );
    }
  }

  const inspected = new Map();
  let totalBytes = 0;
  for (const object of validated.objects) {
    const actual = await input.inspectObject(object.key);
    inspected.set(object.key, actual);
    if (actual === null) {
      throw new RecoveryValidationError("R2_OBJECT_MISSING", "a referenced R2 object is missing", {
        key: object.key,
      });
    }
    assertSize(actual.size, "restored R2 object size");
    assertDigest(actual.sha256, "restored R2 object digest");
    if (actual.size !== object.size || actual.sha256 !== object.sha256) {
      throw new RecoveryValidationError(
        "R2_OBJECT_INCONSISTENT",
        "a referenced R2 object has an inconsistent size or SHA-256 digest",
        { key: object.key, expectedSize: object.size, actualSize: actual.size },
      );
    }
    totalBytes += object.size;
  }

  for (const reference of validated.references) {
    const actualObject = inspected.get(reference.objectKey);
    if (
      actualObject === null ||
      actualObject === undefined ||
      actualObject.size !== reference.size ||
      actualObject.sha256 !== reference.sha256
    ) {
      throw new RecoveryValidationError(
        "DATABASE_REFERENCE_INCONSISTENT",
        "a files pointer disagrees with its R2 object metadata",
        { uploadId: reference.uploadId, key: reference.objectKey },
      );
    }
  }

  return {
    objectCount: validated.objects.length,
    totalBytes,
    referenceCount: validated.references.length,
  };
}

function sanitize(value, secrets) {
  let output = String(value);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 8) {
      output = output.replaceAll(secret, "[redacted]");
    }
  }
  return output;
}

async function runCaptured(command, args, options) {
  const startedAt = Date.now();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const result = await new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      resolvePromise({ code, signal });
    });
  });
  return {
    ...result,
    stdout: sanitize(stdout, options.secrets),
    stderr: sanitize(stderr, options.secrets),
    durationMs: Date.now() - startedAt,
  };
}

async function sha256File(path) {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { size, sha256: hash.digest("hex") };
}

function sha256Text(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sha256Key(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function writePrivateFile(path, contents) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, contents, { encoding: "utf8", mode: 0o600 });
  await chmod(path, 0o600);
}

async function removeFileIfPresent(path) {
  await rm(path, { force: true });
}

function assertCommand(result, message) {
  if (result.code !== 0) {
    throw new Error(`${message}\n${result.stderr.trim()}`);
  }
  return result;
}

function wrangler(args, context, name, options = {}) {
  const receipt = {
    name,
    command: ["pnpm", "exec", "wrangler", ...args].join(" "),
    exit: null,
    durationMs: 0,
  };
  context.commands.push(receipt);
  return runCaptured("pnpm", ["exec", "wrangler", ...args], {
    cwd: repositoryRoot,
    env: context.environment,
    secrets: context.secrets,
  }).then((result) => {
    receipt.exit = result.code;
    receipt.durationMs = result.durationMs;
    if (options.allowFailure !== true) {
      assertCommand(result, `${name} failed`);
    }
    return result;
  });
}

async function applyMigrations(context) {
  await wrangler(
    [
      "d1",
      "migrations",
      "apply",
      context.databaseName,
      "--local",
      "--config",
      context.configPath,
      "--persist-to",
      context.persistencePath,
    ],
    context,
    "source-migration",
  );
}

async function findD1DatabaseFile(persistencePath) {
  const directory = resolve(persistencePath, "v3/d1/miniflare-D1DatabaseObject");
  const entries = await readdir(directory);
  const candidates = entries.filter(
    (entry) => entry.endsWith(".sqlite") && !entry.startsWith("metadata.sqlite"),
  );
  if (candidates.length !== 1) {
    throw new Error("Expected exactly one local D1 database file");
  }
  return resolve(directory, candidates[0]);
}

async function copyD1Snapshot(context, outputPath) {
  const sourcePath = await findD1DatabaseFile(context.persistencePath);
  await mkdir(dirname(outputPath), { recursive: true, mode: 0o700 });
  await removeFileIfPresent(outputPath);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, outputPath);
  } finally {
    source.close();
  }
  await chmod(outputPath, 0o600);
  return sha256File(outputPath);
}

async function inspectD1(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const schemaRows = database
      .prepare(
        `SELECT type, name, tbl_name AS tableName, sql
         FROM sqlite_schema
         WHERE name NOT LIKE 'sqlite_%'
         ORDER BY type, name`,
      )
      .all()
      .map((row) => ({ ...row }));
    const schemaSha256 = sha256Text(canonicalJson(schemaRows));
    const tableNames = schemaRows
      .filter((row) => row.type === "table")
      .map((row) => row.name)
      .sort();
    const tableCounts = tableNames.map((table) => {
      if (!safeTableName.test(table)) {
        throw new Error("Unsafe D1 table name in schema");
      }
      const row = database.prepare(`SELECT COUNT(*) AS rowCount FROM "${table}"`).get();
      return { name: table, rowCount: Number(row?.rowCount) };
    });
    const referencesRaw = database
      .prepare(
        `SELECT upload_id AS uploadId, object_key AS objectKey, size, sha256
         FROM files
         ORDER BY repository_id, path`,
      )
      .all();
    const references = referencesRaw.map((reference) => ({
      uploadId: String(reference.uploadId),
      objectKey: String(reference.objectKey),
      size: Number(reference.size),
      sha256: String(reference.sha256),
    }));
    const operationSnapshot = database
      .prepare(
        `SELECT id, state, multipart_id AS multipartId, object_key AS objectKey,
                stored_size AS size, stored_sha256 AS sha256
         FROM upload_operations
         ORDER BY id`,
      )
      .all()
      .map((operation) => ({
        id: String(operation.id),
        state: String(operation.state),
        multipartId:
          operation.multipartId === null || operation.multipartId === undefined
            ? null
            : String(operation.multipartId),
        objectKey:
          operation.objectKey === null || operation.objectKey === undefined
            ? null
            : String(operation.objectKey),
        size:
          operation.size === null || operation.size === undefined ? null : Number(operation.size),
        sha256:
          operation.sha256 === null || operation.sha256 === undefined
            ? null
            : String(operation.sha256),
      }));
    return {
      schemaSha256,
      tableCounts: tableCounts.map((table) => ({
        name: String(table.name),
        rowCount: Number(table.rowCount),
      })),
      references,
      operationSnapshot,
    };
  } finally {
    database.close();
  }
}

async function initializeD1(context) {
  await wrangler(
    [
      "d1",
      "execute",
      context.databaseName,
      "--local",
      "--config",
      context.configPath,
      "--persist-to",
      context.persistencePath,
      "--command",
      "SELECT 1",
    ],
    context,
    "restore-database-initialize",
  );
}

async function restoreD1Snapshot(context, snapshotPath) {
  await initializeD1(context);
  const destinationPath = await findD1DatabaseFile(context.persistencePath);
  await removeFileIfPresent(`${destinationPath}-wal`);
  await removeFileIfPresent(`${destinationPath}-shm`);
  await copyFile(snapshotPath, destinationPath);
}

async function inspectObject(context, key, temporaryPath) {
  await removeFileIfPresent(temporaryPath);
  const result = await wrangler(
    [
      "r2",
      "object",
      "get",
      `${context.bucketName}/${key}`,
      "--local",
      "--config",
      context.configPath,
      "--persist-to",
      context.persistencePath,
      "--file",
      temporaryPath,
    ],
    context,
    `object-get-${sha256Key(key).slice(0, 12)}`,
    { allowFailure: true },
  );
  if (result.code !== 0) {
    if (/(?:not found|does not exist|no such object|404)/iu.test(result.stderr)) {
      return null;
    }
    throw new Error(`R2 object read failed\n${result.stderr.trim()}`);
  }
  return sha256File(temporaryPath);
}

async function copyObject(context, key, destinationPath) {
  await mkdir(dirname(destinationPath), { recursive: true, mode: 0o700 });
  await removeFileIfPresent(destinationPath);
  await wrangler(
    [
      "r2",
      "object",
      "get",
      `${context.bucketName}/${key}`,
      "--local",
      "--config",
      context.configPath,
      "--persist-to",
      context.persistencePath,
      "--file",
      destinationPath,
    ],
    context,
    `object-backup-${sha256Key(key).slice(0, 12)}`,
  );
  await chmod(destinationPath, 0o600);
  return sha256File(destinationPath);
}

async function putObject(context, key, sourcePath) {
  await wrangler(
    [
      "r2",
      "object",
      "put",
      `${context.bucketName}/${key}`,
      "--local",
      "--config",
      context.configPath,
      "--persist-to",
      context.persistencePath,
      "--file",
      sourcePath,
    ],
    context,
    `object-restore-${sha256Key(key).slice(0, 12)}`,
  );
}

function objectBackupPath(backupDirectory, key) {
  return resolve(backupDirectory, "objects", `${sha256Key(key)}.bin`);
}

export async function createRecoveryBackup(options) {
  const context = {
    configPath: resolve(options.configPath),
    persistencePath: resolve(options.persistencePath),
    databaseName: options.databaseName,
    bucketName: options.bucketName,
    environment: buildChildEnvironment(options.environment ?? process.env),
    secrets: options.secrets ?? [],
    commands: options.commands ?? [],
  };
  const backupDirectory = resolve(options.backupDirectory);
  await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
  await chmod(backupDirectory, 0o700);

  const databasePath = resolve(backupDirectory, "database.sqlite");
  const exported = await copyD1Snapshot(context, databasePath);
  const inspected = await inspectD1(databasePath);
  const operationPolicy = assertRecoverableOperations(inspected.operationSnapshot);
  const objects = [];
  const tempDirectory = resolve(backupDirectory, "temp");
  await mkdir(tempDirectory, { recursive: true, mode: 0o700 });

  for (const reference of inspected.references) {
    const backupPath = objectBackupPath(backupDirectory, reference.objectKey);
    const copied = await copyObject(context, reference.objectKey, backupPath);
    if (copied.size !== reference.size || copied.sha256 !== reference.sha256) {
      throw new RecoveryValidationError(
        "SOURCE_REFERENCE_INCONSISTENT",
        "source files pointer disagrees with its R2 object",
        { uploadId: reference.uploadId, key: reference.objectKey },
      );
    }
    objects.push({
      key: reference.objectKey,
      size: copied.size,
      sha256: copied.sha256,
    });
  }
  await rm(tempDirectory, { recursive: true, force: true });

  const manifest = {
    format: RECOVERY_MANIFEST_FORMAT,
    manifestVersion: RECOVERY_MANIFEST_VERSION,
    createdAt: new Date().toISOString(),
    database: {
      exportSha256: exported.sha256,
      schemaSha256: inspected.schemaSha256,
      operations: operationPolicy,
      tables: normalizedTables(inspected.tableCounts),
    },
    objects: normalizedObjects(objects),
    references: normalizedReferences(inspected.references),
  };
  validateManifest(manifest);

  const actualObjects = new Map(objects.map((object) => [object.key, object]));
  await validateRecoveryState({
    manifest,
    ...inspected,
    databaseExportSha256: exported.sha256,
    inspectObject: async (key) => actualObjects.get(key) ?? null,
  });

  const manifestPath = resolve(backupDirectory, "manifest.json");
  const temporaryManifestPath = `${manifestPath}.tmp`;
  await writePrivateFile(temporaryManifestPath, stableJson(manifest));
  await rename(temporaryManifestPath, manifestPath);
  await chmod(manifestPath, 0o600);

  return {
    manifest,
    manifestPath,
    manifestSha256: sha256Text(stableJson(manifest)),
    backupDirectory,
  };
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function directoryHasEntries(path) {
  try {
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

async function readManifest(path) {
  const manifest = JSON.parse(await readFile(path, "utf8"));
  validateManifest(manifest);
  return manifest;
}

async function validateRestoredDestination(options) {
  const context = {
    configPath: resolve(options.configPath),
    persistencePath: resolve(options.persistencePath),
    databaseName: options.databaseName,
    bucketName: options.bucketName,
    environment: buildChildEnvironment(options.environment ?? process.env),
    secrets: options.secrets ?? [],
    commands: options.commands ?? [],
  };
  const manifest = options.manifest ?? (await readManifest(options.manifestPath));
  const validationDirectory = resolve(options.validationDirectory);
  await mkdir(validationDirectory, { recursive: true, mode: 0o700 });
  const temporaryObjectPath = resolve(validationDirectory, "object.bin");
  try {
    const databasePath = await findD1DatabaseFile(context.persistencePath);
    const exported = await sha256File(databasePath);
    const inspected = await inspectD1(databasePath);
    const objectMetadata = new Map();
    return await validateRecoveryState({
      manifest,
      ...inspected,
      databaseExportSha256: exported.sha256,
      inspectObject: async (key) => {
        if (!objectMetadata.has(key)) {
          objectMetadata.set(key, await inspectObject(context, key, temporaryObjectPath));
        }
        return objectMetadata.get(key);
      },
    });
  } finally {
    await rm(validationDirectory, { recursive: true, force: true });
  }
}

export async function restoreRecoverySet(options) {
  const backupDirectory = resolve(options.backupDirectory);
  const manifest =
    options.manifest ??
    (await readManifest(resolve(options.manifestPath ?? backupDirectory, "manifest.json")));
  const context = {
    configPath: resolve(options.configPath),
    persistencePath: resolve(options.persistencePath),
    databaseName: options.databaseName,
    bucketName: options.bucketName,
    environment: buildChildEnvironment(options.environment ?? process.env),
    secrets: options.secrets ?? [],
    commands: options.commands ?? [],
  };
  const validationDirectory = resolve(backupDirectory, "validation");

  if (await directoryHasEntries(context.persistencePath)) {
    const result = await validateRestoredDestination({
      ...options,
      ...context,
      backupDirectory,
      manifest,
      validationDirectory,
    });
    return { reused: true, ...result };
  }

  const databaseBackupPath = resolve(backupDirectory, "database.sqlite");
  const databaseBackupDigest = await sha256File(databaseBackupPath);
  if (databaseBackupDigest.sha256 !== manifest.database.exportSha256) {
    throw new RecoveryValidationError(
      "BACKUP_DATABASE_CORRUPT",
      "backup database export does not match the manifest",
    );
  }

  for (const object of manifest.objects) {
    const backupPath = objectBackupPath(backupDirectory, object.key);
    const backupDigest = await sha256File(backupPath);
    if (backupDigest.size !== object.size || backupDigest.sha256 !== object.sha256) {
      throw new RecoveryValidationError(
        "BACKUP_OBJECT_CORRUPT",
        "backup R2 object does not match the manifest",
        { key: object.key },
      );
    }
  }

  if (await pathExists(context.persistencePath)) {
    throw new RecoveryValidationError(
      "DESTINATION_NOT_EMPTY",
      "destination persistence already exists but is not a complete recovery set",
    );
  }

  await restoreD1Snapshot(context, databaseBackupPath);

  const skips = new Set(options.skipObjectKeys ?? []);
  const overrides = options.objectOverrides ?? new Map();
  for (const object of manifest.objects) {
    if (skips.has(object.key)) {
      continue;
    }
    const override = overrides.get(object.key);
    let sourcePath = objectBackupPath(backupDirectory, object.key);
    let temporaryOverride = false;
    if (override !== undefined) {
      sourcePath = resolve(validationDirectory, "override.bin");
      await writePrivateFile(sourcePath, override);
      temporaryOverride = true;
    }
    await putObject(context, object.key, sourcePath);
    if (temporaryOverride) {
      await removeFileIfPresent(sourcePath);
    }
  }

  const result = await validateRestoredDestination({
    ...options,
    ...context,
    backupDirectory,
    manifest,
    validationDirectory,
  });
  return { reused: false, ...result };
}

async function freePort() {
  const server = createServer();
  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  await new Promise((resolvePromise, reject) => {
    server.close((error) => (error === undefined ? resolvePromise() : reject(error)));
  });
  if (address === null || typeof address !== "object") {
    throw new Error("Could not allocate a loopback port");
  }
  return address.port;
}

function generatedConfig({ origin, databaseName, databaseId, bucketName }) {
  return {
    $schema: wranglerSchema,
    name: `maven-serverless-recovery-${databaseId.slice(0, 8)}`,
    main: workerEntry,
    compatibility_date: "2026-12-01",
    r2_buckets: [{ binding: "R2_ARTIFACTS", bucket_name: bucketName }],
    d1_databases: [
      {
        binding: "DB",
        database_name: databaseName,
        database_id: databaseId,
        migrations_dir: resolve(repositoryRoot, "migrations"),
      },
    ],
    vars: {
      RUNTIME_CONFIG_VERSION: "1",
      ENVIRONMENT: "local",
      APP_ORIGIN: origin,
      MAX_ARTIFACT_BYTES: "67108864",
      MAX_METADATA_BYTES: "1048576",
      SESSION_TTL_SECONDS: "28800",
      MAX_ACTIVE_SESSIONS_PER_TOKEN: "5",
      MAX_NEW_SESSIONS_PER_TOKEN_WINDOW: "10",
      SESSION_CREATE_WINDOW_SECONDS: "600",
      MAX_REQUEST_BODIES_PER_ISOLATE: "8",
      MAX_METADATA_PREPROCESSING_PER_ISOLATE: "2",
      REQUEST_BODY_READ_DEADLINE_MS: "15000",
      UPLOAD_BYTES_PER_REPOSITORY_WINDOW: "1073741824",
      UPLOAD_BYTES_PER_TOKEN_WINDOW: "536870912",
      UPLOAD_WRITES_PER_REPOSITORY_WINDOW: "200",
      UPLOAD_WRITES_PER_TOKEN_WINDOW: "200",
      UPLOAD_BUDGET_WINDOW_SECONDS: "3600",
      GC_SCHEDULE_SECONDS: "300",
      GC_BATCH_LIMIT: "40",
      GC_CONCURRENCY: "4",
      GC_BACKLOG_LIMIT: "1000",
      CLEANUP_BATCH_LIMIT: "50",
    },
  };
}

async function createBindingConfig(root, port, environment, commands) {
  const random = randomBytes(8).toString("hex");
  const configDirectory = resolve(root, `${random}-config`);
  const configPath = resolve(configDirectory, "wrangler.jsonc");
  const persistencePath = resolve(root, `${random}-bindings`);
  const databaseName = `maven-recovery-${random}`;
  const bucketName = `maven-recovery-${random}`;
  const databaseId = randomUUID();
  const origin = `http://127.0.0.1:${port}`;
  await mkdir(configDirectory, { recursive: true, mode: 0o700 });
  await writePrivateFile(
    configPath,
    stableJson(generatedConfig({ origin, databaseName, databaseId, bucketName })),
  );
  return {
    configPath,
    persistencePath,
    databaseName,
    bucketName,
    origin,
    commands,
    environment,
    secrets: [],
  };
}

async function waitForExit(child, timeoutMs) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return await new Promise((resolvePromise) => {
    const timeout = setTimeout(() => resolvePromise(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolvePromise(true);
    });
  });
}

async function terminateGroup(child) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform !== "win32" && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  } else {
    child.kill("SIGTERM");
  }
  if (!(await waitForExit(child, 4_000))) {
    if (process.platform !== "win32" && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    } else {
      child.kill("SIGKILL");
    }
    await waitForExit(child, 2_000);
  }
}

async function waitForHealthy(worker, origin, logPath) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (worker.exitCode !== null || worker.signalCode !== null) {
      break;
    }
    try {
      const response = await fetch(`${origin}/healthz`, {
        signal: AbortSignal.timeout(1_000),
      });
      if (response.ok) {
        return;
      }
    } catch {
      // The runtime can refuse loopback connections while it starts.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  let logTail = "";
  try {
    logTail = (await readFile(logPath, "utf8")).split(/\r?\n/u).slice(-30).join("\n");
  } catch {
    // The log might not have been created yet.
  }
  throw new Error(`isolated recovery Worker did not become healthy\n${logTail}`);
}

function basicAuthorization(token) {
  return `Basic ${Buffer.from(`${token.tokenId}:${token.secret}`, "utf8").toString("base64")}`;
}

async function createIsolatedSource(runRoot, commands) {
  const port = await freePort();
  const inspectorPort = await freePort();
  const sourceRoot = resolve(runRoot, "source");
  await mkdir(sourceRoot, { recursive: true, mode: 0o700 });
  const environment = buildChildEnvironment();
  const source = await createBindingConfig(sourceRoot, port, environment, commands);
  const bootstrapSecret = randomBytes(32).toString("base64url");
  source.secrets.push(bootstrapSecret);
  const developmentVarsPath = resolve(dirname(source.configPath), ".dev.vars");
  await writePrivateFile(developmentVarsPath, `BOOTSTRAP_SECRET=${bootstrapSecret}\n`);

  await applyMigrations(source);

  const logPath = resolve(runRoot, "logs/source-worker.log");
  await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
  const log = await open(logPath, "w", 0o600);
  const worker = spawn(
    "pnpm",
    [
      "exec",
      "wrangler",
      "dev",
      "--config",
      source.configPath,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      String(inspectorPort),
      "--persist-to",
      source.persistencePath,
      "--env-file",
      developmentVarsPath,
      "--log-level",
      "info",
      "--show-interactive-dev-session=false",
    ],
    {
      cwd: repositoryRoot,
      env: environment,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  worker.stdout.pipe(log);
  worker.stderr.pipe(log);

  try {
    await waitForHealthy(worker, source.origin, logPath);
    const bootstrap = await fetch(`${source.origin}/api/v1/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: bootstrapSecret }),
    });
    if (bootstrap.status !== 201) {
      throw new Error(`bootstrap failed with HTTP ${bootstrap.status}`);
    }
    const bootstrapBody = await bootstrap.json();
    const token = bootstrapBody?.token;
    if (
      typeof token?.tokenId !== "string" ||
      typeof token?.secret !== "string" ||
      token.role !== "admin"
    ) {
      throw new Error("bootstrap did not return an administrator token");
    }
    source.secrets.push(token.secret);
    const artifacts = [
      {
        path: "com/recovery/demo/1.0.0/demo-1.0.0.jar",
        bytes: Buffer.from("recovery fixture immutable artifact\n", "utf8"),
      },
      {
        path: "com/recovery/demo/1.0.0/demo-1.0.0.pom",
        bytes: Buffer.from(
          "<project><modelVersion>4.0.0</modelVersion><groupId>com.recovery</groupId><artifactId>demo</artifactId><version>1.0.0</version></project>\n",
          "utf8",
        ),
      },
    ];
    for (const [index, artifact] of artifacts.entries()) {
      const response = await fetch(`${source.origin}/maven/releases/${artifact.path}`, {
        method: "PUT",
        headers: {
          Authorization: basicAuthorization(token),
          "Content-Type": index === 0 ? "application/java-archive" : "application/xml",
        },
        body: artifact.bytes,
      });
      if (response.status !== 201) {
        throw new Error(`fixture upload ${index + 1} failed with HTTP ${response.status}`);
      }
    }
    return { source, logPath, worker, log };
  } catch (error) {
    worker.stdout.unpipe(log);
    worker.stderr.unpipe(log);
    await terminateGroup(worker);
    await log.close().catch(() => undefined);
    throw error;
  }
}

async function stopIsolatedSource(sourceSetup) {
  sourceSetup.worker.stdout.unpipe(sourceSetup.log);
  sourceSetup.worker.stderr.unpipe(sourceSetup.log);
  await terminateGroup(sourceSetup.worker);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  await sourceSetup.log.close();
}

async function verifySourceUnchanged(source, manifest, runRoot) {
  const checkDirectory = resolve(runRoot, "source-check");
  await mkdir(checkDirectory, { recursive: true, mode: 0o700 });
  try {
    const exportedPath = resolve(checkDirectory, "database.sqlite");
    const temporaryObjectPath = resolve(checkDirectory, "object.bin");
    const exported = await copyD1Snapshot(source, exportedPath);
    const inspected = await inspectD1(exportedPath);
    return await validateRecoveryState({
      manifest,
      ...inspected,
      databaseExportSha256: exported.sha256,
      inspectObject: (key) => inspectObject(source, key, temporaryObjectPath),
    });
  } finally {
    await rm(checkDirectory, { recursive: true, force: true });
  }
}

async function missingObjectScenario(options) {
  try {
    await restoreRecoverySet(options);
  } catch (error) {
    if (error instanceof RecoveryValidationError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("missing-object restore unexpectedly succeeded");
}

async function inconsistentObjectScenario(options, key) {
  try {
    await restoreRecoverySet({
      ...options,
      objectOverrides: new Map([[key, Buffer.from("inconsistent recovery object", "utf8")]]),
    });
  } catch (error) {
    if (error instanceof RecoveryValidationError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("inconsistent-object restore unexpectedly succeeded");
}

export async function runRecoverySelfTest() {
  const runId = `${new Date().toISOString().replaceAll(/[:.]/gu, "-")}-${randomBytes(4).toString("hex")}`;
  const runRoot = resolve(recoveryRunsRoot, runId);
  const backupDirectory = resolve(runRoot, "backup");
  const reportsDirectory = resolve(runRoot, "reports");
  const commands = [];
  await mkdir(runRoot, { recursive: true, mode: 0o700 });
  await mkdir(reportsDirectory, { recursive: true, mode: 0o700 });

  const sourceSetup = await createIsolatedSource(runRoot, commands);
  let receipt;
  try {
    await stopIsolatedSource(sourceSetup);
    const backup = await createRecoveryBackup({
      configPath: sourceSetup.source.configPath,
      persistencePath: sourceSetup.source.persistencePath,
      databaseName: sourceSetup.source.databaseName,
      bucketName: sourceSetup.source.bucketName,
      backupDirectory,
      environment: sourceSetup.source.environment,
      secrets: sourceSetup.source.secrets,
      commands,
    });

    const port = await freePort();
    const complete = await createBindingConfig(
      runRoot,
      port,
      sourceSetup.source.environment,
      commands,
    );
    const completeRestore = await restoreRecoverySet({
      backupDirectory,
      manifest: backup.manifest,
      ...complete,
    });
    const repeatedRestore = await restoreRecoverySet({
      backupDirectory,
      manifest: backup.manifest,
      ...complete,
    });

    const missingPort = await freePort();
    const missing = await createBindingConfig(
      runRoot,
      missingPort,
      sourceSetup.source.environment,
      commands,
    );
    const missingCode = await missingObjectScenario({
      backupDirectory,
      manifest: backup.manifest,
      ...missing,
      skipObjectKeys: [backup.manifest.objects[0].key],
    });

    const inconsistentPort = await freePort();
    const inconsistent = await createBindingConfig(
      runRoot,
      inconsistentPort,
      sourceSetup.source.environment,
      commands,
    );
    const inconsistentCode = await inconsistentObjectScenario(
      {
        backupDirectory,
        manifest: backup.manifest,
        ...inconsistent,
      },
      backup.manifest.objects[0].key,
    );

    const sourceUnchanged = await verifySourceUnchanged(
      sourceSetup.source,
      backup.manifest,
      runRoot,
    );
    receipt = {
      status: "passed",
      manifestVersion: RECOVERY_MANIFEST_VERSION,
      manifestSha256: backup.manifestSha256,
      backup: {
        tableCount: backup.manifest.database.tables.length,
        operationCount: backup.manifest.database.operations.totalCount,
        publishedOperationCount: backup.manifest.database.operations.publishedCount,
        objectCount: backup.manifest.objects.length,
        totalBytes: backup.manifest.objects.reduce((total, object) => total + object.size, 0),
        referenceCount: backup.manifest.references.length,
      },
      completeRestore,
      repeatedValidation: repeatedRestore,
      missingObjectRejected: missingCode,
      inconsistentObjectRejected: inconsistentCode,
      sourceUnchanged,
      commandCount: commands.length,
      commands,
      paths: {
        run: relative(repositoryRoot, runRoot),
        backup: relative(repositoryRoot, backupDirectory),
        receipt: relative(repositoryRoot, resolve(reportsDirectory, "recovery-receipt.json")),
      },
    };
  } catch (error) {
    receipt = {
      status: "failed",
      reason: error instanceof Error ? error.message : "unknown recovery failure",
      commandCount: commands.length,
      commands,
      paths: {
        run: relative(repositoryRoot, runRoot),
        receipt: relative(repositoryRoot, resolve(reportsDirectory, "recovery-receipt.json")),
      },
    };
    throw error;
  } finally {
    const receiptPath = resolve(reportsDirectory, "recovery-receipt.json");
    if (receipt !== undefined) {
      await writePrivateFile(receiptPath, stableJson(receipt));
    }
  }

  return receipt;
}

async function main() {
  const receipt = await runRecoverySelfTest();
  console.log(stableJson(receipt).trimEnd());
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "recovery self-test failed");
    process.exitCode = 1;
  });
}
