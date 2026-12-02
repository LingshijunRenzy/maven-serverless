import type { StoredObject } from "../../domain/publication";
import { classifyMavenPath, type MavenStoredPathClassification } from "../../domain/maven-path";
import type { CanonicalPath } from "../../domain/types";
import { CatalogError, invalidArgument } from "./errors";

export function validateStoredObject(object: StoredObject): void {
  if (
    object.key.length < 1 ||
    object.key.length > 1_024 ||
    !Number.isSafeInteger(object.size) ||
    object.size < 0 ||
    object.r2Etag.length < 1 ||
    object.r2Etag.length > 512 ||
    !isLowerHex(object.digests.md5, 32) ||
    !isLowerHex(object.digests.sha1, 40) ||
    !isLowerHex(object.digests.sha256, 64) ||
    !isLowerHex(object.digests.sha512, 128)
  ) {
    invalidArgument();
  }
}

export function storableClassification(path: CanonicalPath): MavenStoredPathClassification {
  const classification = classifyMavenPath(path);
  if (classification.kind === "checksum") {
    throw new CatalogError("CHECKSUM_IS_VIRTUAL");
  }
  if (classification.kind === "invalid") {
    invalidArgument();
  }
  return classification;
}

function isLowerHex(value: string, length: number): boolean {
  return value.length === length && /^[0-9a-f]+$/.test(value);
}
