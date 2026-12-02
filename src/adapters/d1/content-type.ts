import type { CanonicalPath } from "../../domain/types";

export function contentTypeForPath(path: CanonicalPath): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();

  if (name === "maven-metadata.xml" || name.endsWith(".pom")) {
    return "application/xml";
  }
  if (name.endsWith(".module")) {
    return "application/vnd.gradle.module+json";
  }
  if (name.endsWith(".jar") || name.endsWith(".war") || name.endsWith(".ear")) {
    return "application/java-archive";
  }
  if (name.endsWith(".asc")) {
    return "application/pgp-signature";
  }
  return "application/octet-stream";
}
