/// <reference types="node" />

import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain/errors";
import {
  MAVEN_METADATA_MAX_BYTES,
  MAVEN_METADATA_PARSER_OPTIONS,
  type MetadataXmlObject,
  parseMavenMetadata,
} from "../../src/domain/metadata";

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(`${process.cwd()}/tests/fixtures/metadata/${name}`));
}

function asObject(value: unknown): MetadataXmlObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected an XML object");
  }
  return value as MetadataXmlObject;
}

function metadataRoot(document: ReturnType<typeof parseMavenMetadata>): MetadataXmlObject {
  return asObject(document.view.metadata);
}

function expectMetadataError(
  run: () => unknown,
  expectedCode: "INVALID_METADATA" | "METADATA_TOO_LARGE",
): DomainError {
  let caught: unknown;

  try {
    run();
  } catch (error: unknown) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(DomainError);
  if (!(caught instanceof DomainError)) {
    throw new Error("Metadata validation should throw DomainError");
  }
  expect(caught.code).toBe(expectedCode);
  return caught;
}

describe("bounded Maven metadata parsing", () => {
  it("parses artifact, group, and version metadata views", () => {
    const artifact = metadataRoot(parseMavenMetadata(fixtureBytes("artifact-metadata.xml")));
    const artifactVersioning = asObject(artifact.versioning);
    const artifactVersions = asObject(artifactVersioning.versions);

    const group = metadataRoot(parseMavenMetadata(fixtureBytes("group-metadata.xml")));
    const plugins = asObject(group.plugins);

    const version = metadataRoot(parseMavenMetadata(fixtureBytes("version-metadata.xml")));
    const versioning = asObject(version.versioning);
    const snapshotVersions = asObject(versioning.snapshotVersions);
    const snapshotVersion = asObject(snapshotVersions.snapshotVersion);

    expect(artifactVersioning.release).toBe("1.0");
    expect(artifactVersions.version).toEqual(["01", "1.0", "20261201"]);
    expect(plugins.plugin).toMatchObject({
      name: "Demo Plugin",
      prefix: "demo",
      artifactId: "demo-plugin",
    });
    expect(snapshotVersion).toMatchObject({
      classifier: "sources",
      extension: "jar",
      value: "1.1-20261201.120000-2",
      updated: "20261201120000",
    });
  });

  it("preserves optional BOM and CRLF bytes while exposing unknown fields and string values", () => {
    const bytes = fixtureBytes("bom-crlf-unknown.xml");
    const document = parseMavenMetadata(bytes);
    const root = metadataRoot(document);
    const versioning = asObject(root.versioning);
    const versions = asObject(versioning.versions);
    const snapshot = asObject(versioning.snapshot);
    const unknown = asObject(root["vendor-extension"]);

    expect(document.rawBytes).toEqual(bytes);
    expect(document.rawByteLength).toBe(bytes.byteLength);
    expect(versions.version).toEqual(["01", "1.0", "20261201", "1e10"]);
    expect(snapshot.buildNumber).toBe("0007");
    expect(versioning.lastUpdated).toBe("20261201120000");
    expect(unknown["@_preserve"]).toBe("yes");
    expect(unknown.preserve).toBe("unknown-value");
  });

  it("returns a fresh raw-byte copy so callers cannot mutate the stored representation", () => {
    const bytes = fixtureBytes("bom-crlf-unknown.xml");
    const original = bytes.slice();
    const document = parseMavenMetadata(bytes);
    const firstCopy = document.rawBytes;

    firstCopy[firstCopy.byteOffset] = 0;
    bytes[0] = 0xff;

    expect(document.rawBytes).toEqual(original);
  });

  it("uses the exact safe fast-xml-parser options without value coercion or entity processing", () => {
    expect(MAVEN_METADATA_MAX_BYTES).toBe(1_048_576);
    expect(MAVEN_METADATA_PARSER_OPTIONS).toMatchObject({
      parseTagValue: false,
      parseAttributeValue: false,
      processEntities: false,
      maxNestedTags: 64,
      ignoreAttributes: false,
      ignoreDeclaration: true,
    });
  });

  it("accepts depth 64 and rejects depth 65", () => {
    const depth64 = depthDocument(64);
    const depth65 = depthDocument(65);

    expect(() => parseMavenMetadata(encode(depth64))).not.toThrow();
    expectMetadataError(() => parseMavenMetadata(encode(depth65)), "INVALID_METADATA");
  });

  it.each([
    "<!DOCTYPE metadata><metadata/>",
    '<!doctype metadata [<!ENTITY x "value">]><metadata>&x;</metadata>',
    '<!ENTITY x "value"><metadata>&x;</metadata>',
    "<metadata><versioning><!ENTITY x 'value'>&x;</versioning></metadata>",
  ])("rejects DOCTYPE or ENTITY declarations before parsing: %s", (xml) => {
    expectMetadataError(() => parseMavenMetadata(encode(xml)), "INVALID_METADATA");
  });

  it.each([
    ["malformed", "<metadata><versioning></metadata>"],
    ["unclosed", "<metadata><versioning>"],
    ["wrong root", "<project><version>1.0</version></project>"],
    ["case-sensitive root", "<Metadata/>"],
    ["multiple roots", "<metadata/><metadata/>"],
    ["trailing text", "<metadata/>not-xml"],
  ])("rejects %s XML", (_name, xml) => {
    expectMetadataError(() => parseMavenMetadata(encode(xml)), "INVALID_METADATA");
  });

  it("rejects invalid UTF-8 and UTF-16 input", () => {
    expectMetadataError(
      () => parseMavenMetadata(Uint8Array.from([0x3c, 0x6d, 0x65, 0xff, 0x2f, 0x3e])),
      "INVALID_METADATA",
    );
    expectMetadataError(
      () =>
        parseMavenMetadata(
          Uint8Array.from([0xff, 0xfe, 0x3c, 0x00, 0x6d, 0x00, 0x65, 0x00, 0x74, 0x00]),
        ),
      "INVALID_METADATA",
    );
  });

  it("accepts UTF-8 declarations and rejects declarations for other encodings", () => {
    expect(() =>
      parseMavenMetadata(encode('<?xml version="1.0" encoding="UTF-8"?><metadata/>')),
    ).not.toThrow();
    expect(() =>
      parseMavenMetadata(encode('<?xml version="1.0" encoding="utf-8"?><metadata/>')),
    ).not.toThrow();

    for (const encoding of ["UTF-16", "ISO-8859-1"]) {
      expectMetadataError(
        () => parseMavenMetadata(encode(`<?xml version="1.0" encoding="${encoding}"?><metadata/>`)),
        "INVALID_METADATA",
      );
    }
  });

  it("rejects input beyond 1 MiB before XML work and accepts the exact boundary", () => {
    const accepted = new Uint8Array(MAVEN_METADATA_MAX_BYTES);
    accepted.fill(0x20);
    const open = encode("<metadata/>");
    accepted.set(open, accepted.length - open.length);

    expect(() => parseMavenMetadata(accepted)).not.toThrow();

    const oversize = new Uint8Array(MAVEN_METADATA_MAX_BYTES + 1);
    oversize.fill(0x20);
    oversize.set(open, oversize.length - open.length);

    expectMetadataError(() => parseMavenMetadata(oversize), "METADATA_TOO_LARGE");
  });
});

function encode(xml: string): Uint8Array {
  return new TextEncoder().encode(xml);
}

function depthDocument(depth: number): string {
  const nestedTags = depth - 1;
  const attributes = nestedTags > 0 ? ` value="${"a".repeat(nestedTags)}"` : "";
  return `<metadata${attributes}>${"<n>".repeat(nestedTags)}${"</n>".repeat(nestedTags)}</metadata>`;
}
