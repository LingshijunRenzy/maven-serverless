import { describe, expect, it } from "vitest";

import {
  checkMavenVersionPolicy,
  classifyMavenPath,
  isSnapshotBaseVersion,
  type MavenArtifactClassification,
  type MavenPathClassification,
} from "../../src/domain/maven-path";
import { parseDecodedLogicalPath, rootCanonicalPath } from "../../src/domain/path";

function canonicalPath(value: string) {
  return parseDecodedLogicalPath(value);
}

function classify(value: string): MavenPathClassification {
  return classifyMavenPath(canonicalPath(value));
}

function expectArtifact(classification: MavenPathClassification): MavenArtifactClassification {
  if (classification.kind !== "artifact") {
    throw new Error(`Expected artifact classification, received ${classification.kind}`);
  }
  return classification;
}

describe("Maven path classification", () => {
  it.each([
    {
      name: "release artifact",
      path: "com/Acme/demo/1.0.0/demo-1.0.0.jar",
      groupId: "com.Acme",
      artifactId: "demo",
      baseVersion: "1.0.0",
      extension: "jar",
      isSnapshot: false,
    },
    {
      name: "timestamped SNAPSHOT",
      path: "com/acme/demo/1.1-SNAPSHOT/demo-1.1-20261201.120000-2.jar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "1.1-SNAPSHOT",
      extension: "jar",
      isSnapshot: true,
    },
    {
      name: "non-unique SNAPSHOT alias",
      path: "com/acme/demo/1.1-SNAPSHOT/demo-1.1-SNAPSHOT.jar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "1.1-SNAPSHOT",
      extension: "jar",
      isSnapshot: true,
    },
    {
      name: "classifier artifact",
      path: "com/acme/demo/2.0/demo-2.0-javadoc.jar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "2.0",
      extension: "jar",
      isSnapshot: false,
    },
    {
      name: "Gradle module metadata artifact",
      path: "com/acme/demo/2.0/demo-2.0.module",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "2.0",
      extension: "module",
      isSnapshot: false,
    },
    {
      name: "AAR artifact",
      path: "com/acme/demo/2.0/demo-2.0.aar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "2.0",
      extension: "aar",
      isSnapshot: false,
    },
    {
      name: "multi-dot extension",
      path: "com/acme/demo/2.0/demo-2.0-distribution.tar.gz",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "2.0",
      extension: "gz",
      isSnapshot: false,
    },
    {
      name: "opaque non-semver version",
      path: "com/acme/demo/PREVIEW-main/demo-PREVIEW-main.jar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "PREVIEW-main",
      extension: "jar",
      isSnapshot: false,
    },
    {
      name: "looks like a timestamped SNAPSHOT filename but has a release version directory",
      path: "com/acme/demo/1.1/demo-1.1-20261201.120000-2.jar",
      groupId: "com.acme",
      artifactId: "demo",
      baseVersion: "1.1",
      extension: "jar",
      isSnapshot: false,
    },
  ])("classifies $name from the repository layout", (testCase) => {
    const classification = expectArtifact(classify(testCase.path));

    expect(classification.path).toBe(testCase.path);
    expect(classification.coordinates).toEqual({
      groupId: testCase.groupId,
      artifactId: testCase.artifactId,
      baseVersion: testCase.baseVersion,
      isSnapshot: testCase.isSnapshot,
    });
    expect(classification.extension).toBe(testCase.extension);
    expect(classification.policy.writeMode).toBe("immutable");
    expect(classification.policy.authorizationPath).toBe(testCase.path);
    expect(classification.policy.version).toEqual({
      applies: true,
      baseVersion: testCase.baseVersion,
      isSnapshot: testCase.isSnapshot,
    });
  });

  it("preserves case and rejects layouts shorter than four segments", () => {
    const release = expectArtifact(classify("Demo/Group/1.0/Release.JAR"));
    const shallow = classify("demo.jar");

    expect(release.coordinates).toEqual({
      groupId: "Demo",
      artifactId: "Group",
      baseVersion: "1.0",
      isSnapshot: false,
    });
    expect(release.name).toBe("Release.JAR");
    expect(release.extension).toBe("JAR");
    expect(release.policy.writeMode).toBe("immutable");
    expect(shallow).toMatchObject({
      kind: "invalid",
      reason: "invalid-artifact-layout",
      path: "demo.jar",
      coordinates: null,
    });
  });

  it.each([
    "com/acme/demo/1.0/demo-1.0.jar.md5",
    "com/acme/demo/1.0/demo-1.0.jar.sha1",
    "com/acme/demo/1.0/demo-1.0.jar.sha256",
    "com/acme/demo/1.0/demo-1.0.jar.sha512",
  ] as const)("maps %s to a checksum of its parent", (path) => {
    const classification = classify(path);
    if (classification.kind !== "checksum") {
      throw new Error(`Expected checksum classification, received ${classification.kind}`);
    }

    expect(classification.parentPath).toBe("com/acme/demo/1.0/demo-1.0.jar");
    expect(classification.parent.kind).toBe("artifact");
    expect(classification.policy.writeMode).toBe("checksum-verify");
    expect(classification.policy.authorizationPath).toBe(classification.parentPath);
    expect(classification.policy.checksumAlgorithm).toBe(classification.algorithm);
  });

  it("never accepts a checksum of a checksum", () => {
    const actual = classify("com/acme/demo/1.0/demo-1.0.jar.sha1.md5");
    const virtual = classify("com/acme/demo/1.0/demo-1.0.jar.sha256.sha512");

    expect(actual).toMatchObject({
      kind: "invalid",
      reason: "checksum-of-checksum",
      path: "com/acme/demo/1.0/demo-1.0.jar.sha1.md5",
    });
    expect(virtual).toMatchObject({
      kind: "invalid",
      reason: "checksum-of-checksum",
      path: "com/acme/demo/1.0/demo-1.0.jar.sha256.sha512",
    });
  });

  it("fails closed for roots and checksum paths without a parent", () => {
    const root = classifyMavenPath(rootCanonicalPath());
    const noParent = classify(".sha1");
    const invalidParent = classify("demo.jar.sha1");

    expect(root).toMatchObject({ kind: "invalid", reason: "not-a-file" });
    expect(noParent).toMatchObject({ kind: "invalid", reason: "missing-checksum-parent" });
    expect(invalidParent).toMatchObject({
      kind: "invalid",
      reason: "invalid-checksum-parent",
      parentPath: "demo.jar",
    });
    expect(checkMavenVersionPolicy(noParent, "mixed")).toMatchObject({
      applies: false,
      allowed: false,
      reason: "invalid-classification",
    });
  });

  it("keeps an ordinary .asc signature independent while allowing its checksum", () => {
    const signature = expectArtifact(classify("com/acme/demo/1.0/demo-1.0.jar.asc"));
    const checksum = classify("com/acme/demo/1.0/demo-1.0.jar.asc.sha1");

    expect(signature.signature).toBe(true);
    expect(signature.policy.writeMode).toBe("immutable");
    expect(signature.policy.metadataRole).toBe("none");
    expect(checksum.kind).toBe("checksum");
    if (checksum.kind !== "checksum") {
      throw new Error("Expected checksum classification");
    }
    expect(checksum.parent).toMatchObject({
      kind: "artifact",
      signature: true,
      policy: { writeMode: "immutable", metadataRole: "none" },
    });
  });

  it("recognizes only the exact maven-metadata.xml basename", () => {
    const exact = classify("com/acme/demo/1.1-SNAPSHOT/maven-metadata.xml");
    const falseArtifact = expectArtifact(classify("com/acme/demo/1.0/not-maven-metadata.xml.jar"));
    const falseBackup = expectArtifact(classify("com/acme/demo/1.0/maven-metadata.xml-backup"));

    expect(exact).toMatchObject({
      kind: "metadata",
      name: "maven-metadata.xml",
      policy: {
        writeMode: "metadata-replace",
        metadataRole: "exact",
      },
    });
    expect(falseArtifact.policy.writeMode).toBe("immutable");
    expect(falseArtifact.policy.metadataRole).toBe("none");
    expect(falseBackup.policy.writeMode).toBe("immutable");
    expect(falseBackup.policy.metadataRole).toBe("none");
  });

  it("classifies an exact metadata signature as a mutable metadata attachment", () => {
    const signature = classify("com/acme/demo/1.0/maven-metadata.xml.asc");
    const checksum = classify("com/acme/demo/1.0/maven-metadata.xml.asc.sha512");

    expect(signature).toMatchObject({
      kind: "metadata-signature",
      metadataPath: "com/acme/demo/1.0/maven-metadata.xml",
      policy: {
        writeMode: "metadata-signature-replace",
        authorizationPath: "com/acme/demo/1.0/maven-metadata.xml.asc",
        metadataRole: "signature-attachment",
      },
    });
    expect(checksum.kind).toBe("checksum");
    if (checksum.kind !== "checksum") {
      throw new Error("Expected checksum classification");
    }
    expect(checksum.parent.kind).toBe("metadata-signature");
    expect(checksum.policy.authorizationPath).toBe("com/acme/demo/1.0/maven-metadata.xml.asc");
  });

  it("does not guess metadata coordinates without parser context", () => {
    const versionMetadata = classify("com/acme/demo/1.0/maven-metadata.xml");
    const artifactMetadata = classify("com/acme/demo/maven-metadata.xml");

    expect(versionMetadata).toMatchObject({
      kind: "metadata",
      coordinates: null,
    });
    expect(artifactMetadata).toMatchObject({
      kind: "metadata",
      coordinates: null,
      policy: {
        version: {
          applies: false,
          baseVersion: null,
          isSnapshot: null,
        },
      },
    });
  });

  it("checks SNAPSHOT policy only from an exact baseVersion suffix", () => {
    expect(isSnapshotBaseVersion("1.0-SNAPSHOT")).toBe(true);
    expect(isSnapshotBaseVersion("-SNAPSHOT")).toBe(true);
    expect(isSnapshotBaseVersion("1.0-snapshot")).toBe(false);
    expect(isSnapshotBaseVersion("1.0-SNAPSHOT-old")).toBe(false);
    expect(isSnapshotBaseVersion("SNAPSHOT")).toBe(false);

    const snapshot = expectArtifact(classify("com/acme/demo/1.0-SNAPSHOT/demo-1.0.jar"));
    const release = expectArtifact(classify("com/acme/demo/1.0/demo-1.0.jar"));

    expect(checkMavenVersionPolicy(snapshot, "release")).toMatchObject({
      allowed: false,
      baseVersion: "1.0-SNAPSHOT",
      isSnapshot: true,
    });
    expect(checkMavenVersionPolicy(snapshot, "snapshot")).toMatchObject({
      allowed: true,
      baseVersion: "1.0-SNAPSHOT",
      isSnapshot: true,
    });
    expect(checkMavenVersionPolicy(snapshot, "mixed")).toMatchObject({
      allowed: true,
      baseVersion: "1.0-SNAPSHOT",
      isSnapshot: true,
    });
    expect(checkMavenVersionPolicy(release, "release")).toMatchObject({
      allowed: true,
      baseVersion: "1.0",
      isSnapshot: false,
    });
    expect(checkMavenVersionPolicy(release, "snapshot")).toMatchObject({
      allowed: false,
      baseVersion: "1.0",
      isSnapshot: false,
    });
  });

  it("only exempts metadata from version policy and rejects shallow artifacts", () => {
    const metadata = classify("com/acme/demo/maven-metadata.xml");
    const shallow = classify("demo.jar");

    expect(checkMavenVersionPolicy(metadata, "release")).toMatchObject({
      applies: false,
      allowed: true,
      reason: "metadata-is-snapshot-agnostic",
    });
    expect(checkMavenVersionPolicy(shallow, "snapshot")).toMatchObject({
      applies: false,
      allowed: false,
      reason: "invalid-classification",
    });
  });
});
