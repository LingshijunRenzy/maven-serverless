export const RECOVERY_MANIFEST_VERSION: 3;
export const RECOVERY_MANIFEST_FORMAT: "maven-serverless-recovery";
export const RECOVERY_OPERATION_POLICY: "terminal-only";

export interface RecoveryManifestObject {
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
}

export interface RecoveryManifestReference {
  readonly uploadId: string;
  readonly objectKey: string;
  readonly size: number;
  readonly sha256: string;
}

export interface RecoveryTableCount {
  readonly name: string;
  readonly rowCount: number;
}

export interface RecoveryOperationSnapshotEntry {
  readonly id: string;
  readonly state: string;
  readonly multipartId: string | null;
  readonly objectKey: string | null;
  readonly size: number | null;
  readonly sha256: string | null;
}

export interface RecoveryManifest {
  readonly format: "maven-serverless-recovery";
  readonly manifestVersion: 3;
  readonly createdAt: string;
  readonly database: {
    readonly exportSha256: string;
    readonly schemaSha256: string;
    readonly operations: {
      readonly policy: "terminal-only";
      readonly totalCount: number;
      readonly publishedCount: number;
      readonly activeCount: 0;
      readonly multipartCount: 0;
    };
    readonly tables: readonly RecoveryTableCount[];
  };
  readonly objects: readonly RecoveryManifestObject[];
  readonly references: readonly RecoveryManifestReference[];
}

export interface InspectedObject {
  readonly size: number;
  readonly sha256: string;
}

export class RecoveryValidationError extends Error {
  readonly code: string;
  readonly details: unknown;
}

export function assertRecoverableOperations(
  operationSnapshot: readonly RecoveryOperationSnapshotEntry[],
): {
  readonly policy: "terminal-only";
  readonly totalCount: number;
  readonly publishedCount: number;
  readonly activeCount: 0;
  readonly multipartCount: 0;
};

export function validateManifest(manifest: unknown): {
  readonly tables: readonly RecoveryTableCount[];
  readonly objects: readonly RecoveryManifestObject[];
  readonly references: readonly RecoveryManifestReference[];
};

export function validateRecoveryState(input: {
  readonly manifest: RecoveryManifest;
  readonly tableCounts: readonly RecoveryTableCount[];
  readonly schemaSha256: string;
  readonly databaseExportSha256: string;
  readonly references: readonly RecoveryManifestReference[];
  readonly operationSnapshot: readonly RecoveryOperationSnapshotEntry[];
  readonly inspectObject: (key: string) => Promise<InspectedObject | null>;
}): Promise<{
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly referenceCount: number;
}>;

export interface RecoveryCommandReceipt {
  readonly name: string;
  readonly command: string;
  exit: number | null;
  durationMs: number;
}

export function createRecoveryBackup(options: {
  readonly configPath: string;
  readonly persistencePath: string;
  readonly databaseName: string;
  readonly bucketName: string;
  readonly backupDirectory: string;
  readonly environment?: Record<string, string | undefined>;
  readonly secrets?: readonly string[];
  readonly commands?: RecoveryCommandReceipt[];
}): Promise<{
  readonly manifest: RecoveryManifest;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly backupDirectory: string;
}>;

export function restoreRecoverySet(options: {
  readonly configPath: string;
  readonly persistencePath: string;
  readonly databaseName: string;
  readonly bucketName: string;
  readonly backupDirectory: string;
  readonly manifestPath?: string;
  readonly manifest?: RecoveryManifest;
  readonly environment?: Record<string, string | undefined>;
  readonly secrets?: readonly string[];
  readonly commands?: RecoveryCommandReceipt[];
  readonly skipObjectKeys?: readonly string[];
  readonly objectOverrides?: ReadonlyMap<string, string | Uint8Array>;
}): Promise<{
  readonly reused: boolean;
  readonly objectCount: number;
  readonly totalBytes: number;
  readonly referenceCount: number;
}>;

export function runRecoverySelfTest(): Promise<Record<string, unknown>>;
