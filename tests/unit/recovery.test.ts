import { describe, expect, it } from "vitest";

import {
  assertRecoverableOperations,
  RecoveryValidationError,
  validateManifest,
  validateRecoveryState,
} from "../../scripts/test-recovery.mjs";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function fixture() {
  const manifest = {
    format: "maven-serverless-recovery",
    manifestVersion: 3,
    createdAt: "2026-12-02T00:00:00.000Z",
    database: {
      exportSha256: DIGEST_A,
      schemaSha256: DIGEST_B,
      operations: {
        policy: "terminal-only",
        totalCount: 4,
        publishedCount: 2,
        activeCount: 0,
        multipartCount: 0,
      },
      tables: [
        { name: "files", rowCount: 2 },
        { name: "upload_operations", rowCount: 4 },
      ],
    },
    objects: [
      { key: "repositories/repo-a/objects/upload-a", size: 4, sha256: DIGEST_A },
      { key: "repositories/repo-a/objects/upload-b", size: 7, sha256: DIGEST_B },
    ],
    references: [
      {
        uploadId: "upload-a",
        objectKey: "repositories/repo-a/objects/upload-a",
        size: 4,
        sha256: DIGEST_A,
      },
      {
        uploadId: "upload-b",
        objectKey: "repositories/repo-a/objects/upload-b",
        size: 7,
        sha256: DIGEST_B,
      },
    ],
  } as const;
  const objects = new Map([
    ["repositories/repo-a/objects/upload-a", { size: 4, sha256: DIGEST_A }],
    ["repositories/repo-a/objects/upload-b", { size: 7, sha256: DIGEST_B }],
  ]);

  return {
    manifest,
    references: manifest.references.map((reference) => ({ ...reference })),
    tableCounts: manifest.database.tables.map((table) => ({ ...table })),
    schemaSha256: DIGEST_B,
    databaseExportSha256: DIGEST_A,
    operationSnapshot: [
      {
        id: "upload-a",
        state: "published",
        multipartId: null,
        objectKey: "repositories/repo-a/objects/upload-a",
        size: 4,
        sha256: DIGEST_A,
      },
      {
        id: "upload-b",
        state: "published",
        multipartId: null,
        objectKey: "repositories/repo-a/objects/upload-b",
        size: 7,
        sha256: DIGEST_B,
      },
      {
        id: "upload-failed",
        state: "failed",
        multipartId: null,
        objectKey: null,
        size: null,
        sha256: null,
      },
      {
        id: "upload-collected",
        state: "collected",
        multipartId: null,
        objectKey: null,
        size: null,
        sha256: null,
      },
    ],
    inspectObject: async (key: string) => objects.get(key) ?? null,
  };
}

describe("recovery reference closure", () => {
  it("accepts a complete restore", async () => {
    await expect(validateRecoveryState(fixture())).resolves.toEqual({
      objectCount: 2,
      totalBytes: 11,
      referenceCount: 2,
    });
  });

  it("rejects a missing object", async () => {
    const input = fixture();
    const original = input.inspectObject;
    input.inspectObject = async (key: string) => (key.endsWith("upload-b") ? null : original(key));

    await expect(validateRecoveryState(input)).rejects.toMatchObject({
      code: "R2_OBJECT_MISSING",
    });
  });

  it("rejects an object whose size or digest is inconsistent", async () => {
    const input = fixture();
    const original = input.inspectObject;
    input.inspectObject = async (key: string) =>
      key.endsWith("upload-a") ? { size: 4, sha256: DIGEST_B } : original(key);

    await expect(validateRecoveryState(input)).rejects.toBeInstanceOf(RecoveryValidationError);
    await expect(validateRecoveryState(input)).rejects.toMatchObject({
      code: "R2_OBJECT_INCONSISTENT",
    });
  });

  it("is repeatable without changing the validated state", async () => {
    const input = fixture();
    const before = structuredClone(input.manifest);

    await validateRecoveryState(input);
    await validateRecoveryState(input);

    expect(input.manifest).toEqual(before);
  });

  it("rejects fields that could persist secret material", () => {
    const input = fixture();

    expect(() =>
      validateManifest({
        ...input.manifest,
        tokenSecret: "must-not-be-backed-up",
      }),
    ).toThrowError(RecoveryValidationError);
  });

  it("rejects an active multipart snapshot without touching its source state", async () => {
    const input = fixture();
    const activeSnapshot = Object.freeze([
      Object.freeze({
        id: "upload-active",
        state: "uploading",
        multipartId: "source-bucket-only-multipart",
        objectKey: null,
        size: null,
        sha256: null,
      }),
    ]);
    const before = structuredClone(activeSnapshot);
    let inspectedObject = false;
    const activeInput = {
      ...input,
      operationSnapshot: activeSnapshot,
      inspectObject: async () => {
        inspectedObject = true;
        return null;
      },
    };

    await expect(validateRecoveryState(activeInput)).rejects.toMatchObject({
      code: "ACTIVE_MULTIPART",
    });
    expect(inspectedObject).toBe(false);
    expect(activeSnapshot).toEqual(before);
  });

  it.each(["reserved", "uploading", "object_ready"])(
    "rejects %s without a multipart id",
    (state) => {
      const operationSnapshot = Object.freeze([
        Object.freeze({
          id: "upload-active",
          state,
          multipartId: null,
          objectKey: null,
          size: null,
          sha256: null,
        }),
      ]);
      const before = structuredClone(operationSnapshot);

      expect(() => assertRecoverableOperations(operationSnapshot)).toThrowError(
        expect.objectContaining({ code: "ACTIVE_OPERATION" }),
      );
      expect(operationSnapshot).toEqual(before);
    },
  );

  it("rejects gc_claimed even though it has no portable multipart ID", () => {
    const operationSnapshot = [
      {
        id: "upload-gc",
        state: "gc_claimed",
        multipartId: null,
        objectKey: null,
        size: null,
        sha256: null,
      },
    ];

    expect(() => assertRecoverableOperations(operationSnapshot)).toThrowError(
      expect.objectContaining({ code: "NON_TERMINAL_OPERATION" }),
    );
  });

  it("rejects a published operation without an exact files pointer before R2 inspection", async () => {
    const input = fixture();
    const publishedWithoutFile = Object.freeze({
      id: "upload-published-without-file",
      state: "published",
      multipartId: null,
      objectKey: "repositories/repo-a/objects/upload-a",
      size: 4,
      sha256: DIGEST_A,
    });
    const operationSnapshot = Object.freeze([...input.operationSnapshot, publishedWithoutFile]);
    const before = structuredClone(operationSnapshot);
    let inspectedObject = false;
    const unlinkedInput = {
      ...input,
      manifest: {
        ...input.manifest,
        database: {
          ...input.manifest.database,
          operations: {
            ...input.manifest.database.operations,
            totalCount: 5,
            publishedCount: 3,
          },
          tables: input.manifest.database.tables.map((table) =>
            table.name === "upload_operations" ? { ...table, rowCount: 5 } : table,
          ),
        },
      },
      operationSnapshot,
      tableCounts: input.tableCounts.map((table) =>
        table.name === "upload_operations" ? { ...table, rowCount: 5 } : table,
      ),
      inspectObject: async () => {
        inspectedObject = true;
        return null;
      },
    };

    await expect(validateRecoveryState(unlinkedInput)).rejects.toMatchObject({
      code: "PUBLISHED_OPERATION_UNREFERENCED",
    });
    expect(inspectedObject).toBe(false);
    expect(operationSnapshot).toEqual(before);
  });

  it.each([
    ["upload id", { id: "upload-different" }],
    ["object key", { objectKey: "repositories/repo-a/objects/different" }],
    ["size", { size: 5 }],
    ["SHA-256", { sha256: DIGEST_B }],
  ])("rejects a published operation with a mismatched %s", async (_label, change) => {
    const input = fixture();
    const operationSnapshot = Object.freeze(
      input.operationSnapshot.map((operation, index) =>
        index === 0 ? Object.freeze({ ...operation, ...change }) : operation,
      ),
    );
    const before = structuredClone(operationSnapshot);
    let inspectedObject = false;
    const mismatchedInput = {
      ...input,
      operationSnapshot,
      inspectObject: async () => {
        inspectedObject = true;
        return null;
      },
    };

    await expect(validateRecoveryState(mismatchedInput)).rejects.toMatchObject({
      code: "PUBLISHED_OPERATION_UNREFERENCED",
    });
    expect(inspectedObject).toBe(false);
    expect(operationSnapshot).toEqual(before);
  });

  it("allows an unreferenced retired journal without requiring its object", async () => {
    const input = fixture();
    const retainedReference = input.manifest.references[0];
    const retainedObject = input.manifest.objects[0];
    const operationSnapshot = input.operationSnapshot.map((operation, index) =>
      index === 1 ? { ...operation, state: "retired" } : operation,
    );
    const retainedTableCounts = input.tableCounts.map((table) =>
      table.name === "files" ? { ...table, rowCount: 1 } : table,
    );
    const retiredWithoutPointer = {
      ...input,
      manifest: {
        ...input.manifest,
        database: {
          ...input.manifest.database,
          operations: {
            ...input.manifest.database.operations,
            publishedCount: 1,
          },
          tables: retainedTableCounts,
        },
        objects: [retainedObject],
        references: [retainedReference],
      },
      tableCounts: retainedTableCounts,
      references: [retainedReference],
      operationSnapshot,
      inspectObject: async (key: string) =>
        key === retainedObject.key
          ? { size: retainedObject.size, sha256: retainedObject.sha256 }
          : null,
    };

    await expect(validateRecoveryState(retiredWithoutPointer)).resolves.toEqual({
      objectCount: 1,
      totalBytes: 4,
      referenceCount: 1,
    });
  });

  it.each(["retired", "failed", "collected"] as const)(
    "rejects a files pointer to a %s upload operation before R2 inspection",
    async (state) => {
      const input = fixture();
      const operationSnapshot = Object.freeze(
        input.operationSnapshot.map((operation, index) =>
          index === 0 ? Object.freeze({ ...operation, state }) : operation,
        ),
      );
      const before = structuredClone(operationSnapshot);
      let inspectedObject = false;

      await expect(
        validateRecoveryState({
          ...input,
          manifest: {
            ...input.manifest,
            database: {
              ...input.manifest.database,
              operations: {
                ...input.manifest.database.operations,
                publishedCount: 1,
              },
            },
          },
          operationSnapshot,
          inspectObject: async () => {
            inspectedObject = true;
            return null;
          },
        }),
      ).rejects.toMatchObject({
        code: "REFERENCED_OPERATION_NOT_PUBLISHED",
      });
      expect(inspectedObject).toBe(false);
      expect(operationSnapshot).toEqual(before);
    },
  );

  it("rejects a files pointer to a gc_claimed operation before R2 inspection", async () => {
    const input = fixture();
    const operationSnapshot = Object.freeze(
      input.operationSnapshot.map((operation, index) =>
        index === 0 ? Object.freeze({ ...operation, state: "gc_claimed" }) : operation,
      ),
    );
    const before = structuredClone(operationSnapshot);
    let inspectedObject = false;

    await expect(
      validateRecoveryState({
        ...input,
        operationSnapshot,
        inspectObject: async () => {
          inspectedObject = true;
          return null;
        },
      }),
    ).rejects.toMatchObject({
      code: "NON_TERMINAL_OPERATION",
    });
    expect(inspectedObject).toBe(false);
    expect(operationSnapshot).toEqual(before);
  });
});
