import { canonicalPathSegments, parentCanonicalPath, parseDecodedLogicalPath } from "./path";
import type { CanonicalPath, VersionPolicy } from "./types";

export const MAVEN_METADATA_BASENAME = "maven-metadata.xml";

export const MAVEN_CHECKSUM_ALGORITHMS = ["md5", "sha1", "sha256", "sha512"] as const;
export type MavenChecksumAlgorithm = (typeof MAVEN_CHECKSUM_ALGORITHMS)[number];

export type MavenPathWriteMode =
  | "immutable"
  | "metadata-replace"
  | "metadata-signature-replace"
  | "checksum-verify";

export type MavenMetadataRole = "none" | "exact" | "signature-attachment";

export interface MavenCoordinates {
  readonly groupId: string;
  readonly artifactId: string;
  readonly baseVersion: string;
  readonly isSnapshot: boolean;
}

export interface MavenVersionPolicyInput {
  readonly applies: boolean;
  readonly baseVersion: string | null;
  readonly isSnapshot: boolean | null;
}

export interface MavenPathPolicyInputs {
  readonly writeMode: MavenPathWriteMode;
  readonly authorizationPath: CanonicalPath;
  readonly checksumAlgorithm: MavenChecksumAlgorithm | null;
  readonly metadataRole: MavenMetadataRole;
  readonly version: MavenVersionPolicyInput;
}

interface MavenPathClassificationBase {
  readonly path: CanonicalPath;
  readonly name: string;
  readonly parentPath: CanonicalPath;
  readonly extension: string;
  readonly coordinates: MavenCoordinates | null;
  readonly policy: MavenPathPolicyInputs;
}

export interface MavenArtifactClassification extends MavenPathClassificationBase {
  readonly kind: "artifact";
  readonly signature: boolean;
}

export interface MavenMetadataClassification extends MavenPathClassificationBase {
  readonly kind: "metadata";
}

export interface MavenMetadataSignatureClassification extends MavenPathClassificationBase {
  readonly kind: "metadata-signature";
  readonly metadataPath: CanonicalPath;
}

export type MavenStoredPathClassification =
  | MavenArtifactClassification
  | MavenMetadataClassification
  | MavenMetadataSignatureClassification;

export interface MavenChecksumClassification extends Omit<MavenPathClassificationBase, "policy"> {
  readonly kind: "checksum";
  readonly algorithm: MavenChecksumAlgorithm;
  readonly parent: MavenStoredPathClassification;
  readonly policy: MavenPathPolicyInputs;
}

export type MavenInvalidReason =
  | "checksum-of-checksum"
  | "invalid-artifact-layout"
  | "invalid-checksum-parent"
  | "not-a-file"
  | "missing-checksum-parent"
  | "metadata-signature-without-metadata";

export interface MavenInvalidClassification {
  readonly kind: "invalid";
  readonly reason: MavenInvalidReason;
  readonly path: CanonicalPath;
  readonly name: string;
  readonly parentPath: CanonicalPath;
  readonly extension: string;
  readonly coordinates: null;
}

export type MavenPathClassification =
  | MavenStoredPathClassification
  | MavenChecksumClassification
  | MavenInvalidClassification;

export type MavenVersionPolicyReason =
  | "mixed-policy"
  | "release-policy"
  | "snapshot-policy"
  | "release-policy-rejects-snapshot"
  | "snapshot-policy-rejects-release"
  | "metadata-is-snapshot-agnostic"
  | "invalid-classification";

export interface MavenVersionPolicyDecision {
  readonly policy: VersionPolicy;
  readonly applies: boolean;
  readonly allowed: boolean;
  readonly reason: MavenVersionPolicyReason;
  readonly baseVersion: string | null;
  readonly isSnapshot: boolean | null;
}

const checksumSuffixPattern = /\.(md5|sha1|sha256|sha512)$/;

function checksumAlgorithm(name: string): MavenChecksumAlgorithm | null {
  return (checksumSuffixPattern.exec(name)?.[1] as MavenChecksumAlgorithm | undefined) ?? null;
}

function extensionOf(name: string): string {
  const dotIndex = name.lastIndexOf(".");
  return dotIndex > 0 && dotIndex < name.length - 1 ? name.slice(dotIndex + 1) : "";
}

function coordinatesFromArtifactPath(segments: readonly string[]): MavenCoordinates | null {
  if (segments.length < 4) {
    return null;
  }

  const baseVersion = segments.at(-2);
  const artifactId = segments.at(-3);
  const groupId = segments.slice(0, -3).join(".");
  if (baseVersion === undefined || artifactId === undefined || groupId === "") {
    return null;
  }

  return Object.freeze({
    groupId,
    artifactId,
    baseVersion,
    isSnapshot: isSnapshotBaseVersion(baseVersion),
  });
}

function versionInput(coordinates: MavenCoordinates | null): MavenVersionPolicyInput {
  return Object.freeze({
    applies: coordinates !== null,
    baseVersion: coordinates?.baseVersion ?? null,
    isSnapshot: coordinates?.isSnapshot ?? null,
  });
}

function pathPolicy(
  path: CanonicalPath,
  writeMode: MavenPathWriteMode,
  metadataRole: MavenMetadataRole,
  coordinates: MavenCoordinates | null,
  checksumAlgorithmValue: MavenChecksumAlgorithm | null = null,
  authorizationPath: CanonicalPath = path,
): MavenPathPolicyInputs {
  return Object.freeze({
    writeMode,
    authorizationPath,
    checksumAlgorithm: checksumAlgorithmValue,
    metadataRole,
    version: versionInput(coordinates),
  });
}

export function isSnapshotBaseVersion(baseVersion: string): boolean {
  return baseVersion.endsWith("-SNAPSHOT");
}

export function checkMavenVersionPolicy(
  classification: MavenPathClassification,
  policy: VersionPolicy,
): MavenVersionPolicyDecision {
  const subject = classification.kind === "checksum" ? classification.parent : classification;

  if (subject.kind === "invalid") {
    return Object.freeze({
      policy,
      applies: false,
      allowed: false,
      reason: "invalid-classification",
      baseVersion: null,
      isSnapshot: null,
    });
  }

  if (subject.kind === "metadata" || subject.kind === "metadata-signature") {
    return Object.freeze({
      policy,
      applies: false,
      allowed: true,
      reason: "metadata-is-snapshot-agnostic",
      baseVersion: null,
      isSnapshot: null,
    });
  }

  const coordinates = subject.coordinates;
  if (coordinates === null) {
    return Object.freeze({
      policy,
      applies: false,
      allowed: false,
      reason: "invalid-classification",
      baseVersion: null,
      isSnapshot: null,
    });
  }

  if (policy === "mixed") {
    return Object.freeze({
      policy,
      applies: true,
      allowed: true,
      reason: "mixed-policy",
      baseVersion: coordinates.baseVersion,
      isSnapshot: coordinates.isSnapshot,
    });
  }

  if (policy === "snapshot") {
    return Object.freeze({
      policy,
      applies: true,
      allowed: coordinates.isSnapshot,
      reason: coordinates.isSnapshot ? "snapshot-policy" : "snapshot-policy-rejects-release",
      baseVersion: coordinates.baseVersion,
      isSnapshot: coordinates.isSnapshot,
    });
  }

  return Object.freeze({
    policy,
    applies: true,
    allowed: !coordinates.isSnapshot,
    reason: coordinates.isSnapshot ? "release-policy-rejects-snapshot" : "release-policy",
    baseVersion: coordinates.baseVersion,
    isSnapshot: coordinates.isSnapshot,
  });
}

export function classifyMavenPath(path: CanonicalPath): MavenPathClassification {
  const segments = canonicalPathSegments(path);
  const name = segments.at(-1);
  if (name === undefined) {
    return Object.freeze({
      kind: "invalid",
      reason: "not-a-file",
      path,
      name: "",
      parentPath: path,
      extension: "",
      coordinates: null,
    });
  }

  const parentPath = parentCanonicalPath(path);
  const algorithm = checksumAlgorithm(name);
  if (algorithm !== null) {
    const checksumParentText = path.slice(0, -(algorithm.length + 1));
    if (checksumParentText === "") {
      return Object.freeze({
        kind: "invalid",
        reason: "missing-checksum-parent",
        path,
        name,
        parentPath: path,
        extension: extensionOf(name),
        coordinates: null,
      });
    }

    const checksumParent = parseDecodedLogicalPath(checksumParentText);
    const parent = classifyMavenPath(checksumParent);
    if (
      parent.kind === "artifact" ||
      parent.kind === "metadata" ||
      parent.kind === "metadata-signature"
    ) {
      return Object.freeze({
        kind: "checksum",
        path,
        name,
        parentPath: checksumParent,
        extension: extensionOf(name),
        coordinates: parent.coordinates,
        algorithm,
        parent,
        policy: pathPolicy(
          path,
          "checksum-verify",
          parent.policy.metadataRole,
          parent.coordinates,
          algorithm,
          checksumParent,
        ),
      });
    }

    return Object.freeze({
      kind: "invalid",
      reason:
        parent.kind === "invalid" && parent.reason === "invalid-artifact-layout"
          ? "invalid-checksum-parent"
          : "checksum-of-checksum",
      path,
      name,
      parentPath: checksumParent,
      extension: extensionOf(name),
      coordinates: null,
    });
  }

  if (name.endsWith(".asc") && name.slice(0, -4) === MAVEN_METADATA_BASENAME) {
    const metadataPathText = path.slice(0, -4);
    if (metadataPathText === "") {
      return Object.freeze({
        kind: "invalid",
        reason: "metadata-signature-without-metadata",
        path,
        name,
        parentPath,
        extension: extensionOf(name),
        coordinates: null,
      });
    }

    const metadataPath = parseDecodedLogicalPath(metadataPathText);
    return Object.freeze({
      kind: "metadata-signature",
      path,
      name,
      parentPath,
      extension: extensionOf(name),
      coordinates: null,
      metadataPath,
      policy: pathPolicy(path, "metadata-signature-replace", "signature-attachment", null),
    });
  }

  if (name === MAVEN_METADATA_BASENAME) {
    return Object.freeze({
      kind: "metadata",
      path,
      name,
      parentPath,
      extension: extensionOf(name),
      coordinates: null,
      policy: pathPolicy(path, "metadata-replace", "exact", null),
    });
  }

  const coordinates = coordinatesFromArtifactPath(segments);
  if (coordinates === null) {
    return Object.freeze({
      kind: "invalid",
      reason: "invalid-artifact-layout",
      path,
      name,
      parentPath,
      extension: extensionOf(name),
      coordinates: null,
    });
  }
  return Object.freeze({
    kind: "artifact",
    path,
    name,
    parentPath,
    extension: extensionOf(name),
    coordinates,
    signature: name.endsWith(".asc"),
    policy: pathPolicy(path, "immutable", "none", coordinates),
  });
}
