import { type X2jOptions, XMLParser, XMLValidator } from "fast-xml-parser";

import { DomainError } from "./errors";

export const MAVEN_METADATA_MAX_BYTES = 1_048_576;

export type MetadataXmlValue = string | MetadataXmlObject | readonly MetadataXmlValue[];

export interface MetadataXmlObject {
  readonly [key: string]: MetadataXmlValue;
}

export const MAVEN_METADATA_PARSER_OPTIONS = Object.freeze({
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: false,
  maxNestedTags: 64,
  ignoreAttributes: false,
  ignoreDeclaration: true,
  trimValues: false,
} satisfies X2jOptions);

const metadataParser = new XMLParser(MAVEN_METADATA_PARSER_OPTIONS);
const metadataDecoder = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: false,
});
const xmlDeclarationPattern = /<!\s*(?:DOCTYPE|ENTITY)(?:\s|\[|>)/i;
const xmlEncodingPattern = /^\s*<\?xml\b[^?]*\bencoding\s*=\s*(['"])([^'"]+)\1/i;

export class MavenMetadataDocument {
  readonly view: MetadataXmlObject;
  readonly rawByteLength: number;
  readonly #rawBytes: Uint8Array;

  constructor(rawBytes: Uint8Array, view: MetadataXmlObject) {
    this.#rawBytes = rawBytes.slice();
    this.rawByteLength = rawBytes.byteLength;
    this.view = deepFreeze(view);
    Object.freeze(this);
  }

  get rawBytes(): Uint8Array {
    return this.#rawBytes.slice();
  }
}

function invalidMetadata(): never {
  throw new DomainError("INVALID_METADATA");
}

function isXmlObject(value: unknown): value is MetadataXmlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }

  for (const child of Object.values(value)) {
    deepFreeze(child);
  }

  return Object.freeze(value);
}

function decodeStrictUtf8(bytes: Uint8Array): string {
  try {
    return metadataDecoder.decode(bytes);
  } catch {
    return invalidMetadata();
  }
}

function parseMetadataView(xml: string): MetadataXmlObject {
  if (
    xmlDeclarationPattern.test(xml) ||
    hasUnsupportedEncoding(xml) ||
    XMLValidator.validate(xml) !== true ||
    !validateMetadataDepth(xml, 64)
  ) {
    return invalidMetadata();
  }

  let parsed: unknown;
  try {
    parsed = metadataParser.parse(xml);
  } catch {
    return invalidMetadata();
  }

  if (!isXmlObject(parsed)) {
    return invalidMetadata();
  }

  const rootNames = Object.keys(parsed);
  if (rootNames.length !== 1 || rootNames[0] !== "metadata") {
    return invalidMetadata();
  }

  const rootValue = parsed.metadata;
  if (isXmlObject(rootValue)) {
    return parsed;
  }
  if (typeof rootValue === "string") {
    return { metadata: { "#text": rootValue } };
  }

  return invalidMetadata();
}

function hasUnsupportedEncoding(xml: string): boolean {
  const encoding = xmlEncodingPattern.exec(xml)?.[2];
  return encoding !== undefined && encoding.toLowerCase() !== "utf-8";
}

function validateMetadataDepth(xml: string, maximumDepth: number): boolean {
  let depth = 0;
  let cursor = 0;
  let rootSeen = false;
  let rootClosed = false;

  while (cursor < xml.length) {
    const tagStart = xml.indexOf("<", cursor);
    if (tagStart < 0) {
      if ((!rootSeen || rootClosed) && xml.slice(cursor).trim() !== "") {
        return false;
      }
      break;
    }

    if ((!rootSeen || rootClosed) && xml.slice(cursor, tagStart).trim() !== "") {
      return false;
    }

    if (xml.startsWith("<!--", tagStart)) {
      const commentEnd = xml.indexOf("-->", tagStart + 4);
      if (commentEnd < 0) {
        return false;
      }
      cursor = commentEnd + 3;
      continue;
    }

    if (xml.startsWith("<![CDATA[", tagStart)) {
      const cdataEnd = xml.indexOf("]]>", tagStart + 9);
      if (cdataEnd < 0) {
        return false;
      }
      cursor = cdataEnd + 3;
      continue;
    }

    if (xml.startsWith("<?", tagStart)) {
      const processingInstructionEnd = xml.indexOf("?>", tagStart + 2);
      if (processingInstructionEnd < 0) {
        return false;
      }
      cursor = processingInstructionEnd + 2;
      continue;
    }

    if (rootClosed) {
      return false;
    }

    const closing = xml.startsWith("</", tagStart);
    const tagEnd = findTagEnd(xml, tagStart + (closing ? 2 : 1));
    if (tagEnd < 0) {
      return false;
    }

    if (closing) {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
      if (depth === 0) {
        rootClosed = true;
      }
    } else if (!isSelfClosingTag(xml.slice(tagStart + 1, tagEnd))) {
      if (!rootSeen) {
        rootSeen = true;
      } else if (depth === 0) {
        return false;
      }
      depth += 1;
      if (depth > maximumDepth) {
        return false;
      }
    } else if (!rootSeen) {
      rootSeen = true;
      rootClosed = true;
    }

    cursor = tagEnd + 1;
  }

  return rootSeen && depth === 0;
}

function findTagEnd(xml: string, start: number): number {
  let quote: '"' | "'" | null = null;

  for (let index = start; index < xml.length; index += 1) {
    const character = xml[index];
    if (quote === null && (character === '"' || character === "'")) {
      quote = character;
    } else if (character === quote) {
      quote = null;
    } else if (quote === null && character === ">") {
      return index;
    }
  }

  return -1;
}

function isSelfClosingTag(tagContents: string): boolean {
  return tagContents.trimEnd().endsWith("/");
}

export function parseMavenMetadata(input: Uint8Array | ArrayBuffer): MavenMetadataDocument {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength > MAVEN_METADATA_MAX_BYTES) {
    throw new DomainError("METADATA_TOO_LARGE");
  }

  const rawBytes = bytes.slice();
  const xml = decodeStrictUtf8(rawBytes);
  const view = parseMetadataView(xml);

  return new MavenMetadataDocument(rawBytes, view);
}
