import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_JS_LIMIT = 60 * 1024;
const CLIENT_CSS_LIMIT = 25 * 1024;
const MANIFEST_PATH = ".vite/manifest.json";
const WORKER_BUNDLE_PATH = "index.js";
const ASSET_TEXT_EXTENSIONS = new Set([".html", ".htm", ".js", ".mjs", ".cjs", ".css"]);
const FONT_EXTENSIONS = /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/i;
const FONT_HOSTS =
  /^(?:fonts\.(?:googleapis|gstatic)\.com|(?:use|p)\.typekit\.net|fonts\.bunny\.net|fonts\.cdnfonts\.com|fast\.fonts\.net)$/i;
const CDN_HOSTS = /(?:^|\.)cdn(?:\d+)?\./i;

function parseArguments(args) {
  const options = {
    clientDir: resolve(ROOT, "dist/client"),
    workerDir: resolve(ROOT, "dist/worker"),
  };

  for (let index = 0; index < args.length; index += 1) {
    const option = args[index];
    const value = args[index + 1];
    if ((option !== "--client-dir" && option !== "--worker-dir") || value === undefined) {
      throw new Error("invalid arguments");
    }
    if (option === "--client-dir") options.clientDir = resolve(value);
    else options.workerDir = resolve(value);
    index += 1;
  }

  return options;
}

function createReceipt() {
  return {
    schemaVersion: 1,
    status: "fail",
    client: {
      manifest: MANIFEST_PATH,
      entryCount: 0,
      assetReferenceCount: 0,
      js: { uncompressedBytes: 0, gzipBytes: 0, limitGzipBytes: CLIENT_JS_LIMIT },
      css: { uncompressedBytes: 0, gzipBytes: 0, limitGzipBytes: CLIENT_CSS_LIMIT },
    },
    worker: {
      bundle: WORKER_BUNDLE_PATH,
      uncompressedBytes: null,
      gzipBytes: null,
    },
    findings: [],
  };
}

function relativePath(root, target) {
  const value = relative(root, target).split(sep).join("/");
  return value || ".";
}

function addFinding(receipt, code, target, line, rule) {
  const finding = { code };
  if (target !== undefined) finding.path = target;
  if (line !== undefined) finding.line = line;
  if (rule !== undefined) finding.rule = rule;
  const identity = JSON.stringify(finding);
  if (!receipt.findings.some((existing) => JSON.stringify(existing) === identity)) {
    receipt.findings.push(finding);
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRegularFile(path) {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function safePath(root, reference, fromFile = "", decodeUrl = false) {
  if (typeof reference !== "string") return null;
  const rootRelative = decodeUrl && reference.startsWith("/") && !reference.startsWith("//");
  if (
    typeof reference !== "string" ||
    reference.length === 0 ||
    reference.includes("\0") ||
    reference.includes("\\") ||
    (isAbsolute(reference) && !rootRelative) ||
    (win32.isAbsolute(reference) && !rootRelative)
  ) {
    return null;
  }

  let path = reference;
  if (decodeUrl) {
    path = path.replaceAll("&amp;", "&").split(/[?#]/, 1)[0];
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  if (!path || path.includes("\0") || path.includes("\\")) return null;

  const rootPath = resolve(root);
  const basePath = path.startsWith("/")
    ? rootPath
    : resolve(rootPath, fromFile ? dirname(fromFile) : "");
  const absolutePath = resolve(basePath, path.replace(/^\/+/, ""));
  const localPath = relative(rootPath, absolutePath);
  if (localPath === ".." || localPath.startsWith(`..${sep}`) || isAbsolute(localPath)) return null;

  return { absolutePath, localPath: localPath.split(sep).join("/") };
}

function externalUrl(value) {
  const normalized = value.trim().replaceAll("&amp;", "&");
  return /^(?:https?:)?\/\//i.test(normalized) || /^[a-z][a-z0-9+.-]*:/i.test(normalized);
}

function checkLocalReference(receipt, root, sourcePath, reference, referenceTargets) {
  const value = reference.trim().replaceAll("&amp;", "&");
  if (!value || value.startsWith("#") || externalUrl(value)) return;
  const target = safePath(root, value, sourcePath, true);
  if (target === null) {
    addFinding(receipt, "ASSET_REFERENCE_UNSAFE", sourcePath);
    return;
  }

  referenceTargets.add(target.localPath);
  if (!isRegularFile(target.absolutePath)) {
    addFinding(receipt, "ASSET_MISSING", target.localPath);
  }
}

function lineAt(text, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (text.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function parseAttributes(source) {
  const attributes = new Map();
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of source.matchAll(pattern)) {
    const name = match[1]?.toLowerCase();
    if (!name) continue;
    attributes.set(name, match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function parseHost(value) {
  try {
    const normalized = value.trim().replaceAll("&amp;", "&");
    const url = new URL(normalized.startsWith("//") ? `https:${normalized}` : normalized);
    return url.hostname;
  } catch {
    return "";
  }
}

function reportExternal(receipt, code, sourcePath, line) {
  addFinding(receipt, code, sourcePath, line);
}

function scanCredentials(receipt, content, sourcePath) {
  const patterns = [
    {
      rule: "private-key-block",
      pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
    },
    { rule: "aws-access-key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
    {
      rule: "github-token",
      pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    },
    { rule: "slack-token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g },
    { rule: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
    { rule: "openai-api-key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
    { rule: "bearer-token", pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}={0,2}\b/gi },
    { rule: "url-credentials", pattern: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/gi },
  ];

  for (const item of patterns) {
    for (const match of content.matchAll(item.pattern)) {
      addFinding(
        receipt,
        "CREDENTIAL_PATTERN",
        sourcePath,
        lineAt(content, match.index ?? 0),
        item.rule,
      );
    }
  }

  const assignment =
    /\b([A-Z][A-Z0-9_-]*(?:API[_-]?KEY|ACCESS[_-]?TOKEN|AUTH[_-]?TOKEN|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|DATABASE[_-]?URL|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?))\b\s*[:=]\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;}\]]+))/gi;
  const placeholders =
    /^(?:\$\{[^}]+\}|%[^%]+%|<[^>]+>|\{\{[^}]+\}\}|(?:your|replace|insert|example|placeholder|redacted|dummy|fake|test|none|null|undefined|change(?:me)?)(?:[ _-].*)?)$/i;
  for (const match of content.matchAll(assignment)) {
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    if (value.length < 8 || placeholders.test(value.trim())) continue;
    if (match[2] === undefined && match[3] === undefined) {
      const environmentName = match[1] === match[1]?.toUpperCase();
      const tokenShape =
        value.length >= 24 &&
        /^[A-Za-z0-9+/_=-]+$/.test(value) &&
        (/\d/.test(value) || /[+/_=-]/.test(value));
      if (!environmentName || !tokenShape) continue;
    }
    addFinding(
      receipt,
      "CREDENTIAL_PATTERN",
      sourcePath,
      lineAt(content, match.index ?? 0),
      "credential-assignment",
    );
  }
}

function scanExternalUrls(receipt, content, sourcePath, extension) {
  const urlPattern = /(?:https?:)?\/\/[^\s"'`<>),;]+/gi;
  for (const match of content.matchAll(urlPattern)) {
    const value = match[0].replace(/[.!]+$/, "");
    const line = lineAt(content, match.index ?? 0);
    const host = parseHost(value);
    const fontFaceStart = content.toLowerCase().lastIndexOf("@font-face", match.index ?? 0);
    const fontFaceEnd = content.lastIndexOf("}", match.index ?? 0);
    const inFontFace = fontFaceStart > fontFaceEnd;

    if (FONT_HOSTS.test(host) || FONT_EXTENSIONS.test(value) || inFontFace) {
      reportExternal(receipt, "THIRD_PARTY_FONT", sourcePath, line);
    } else if (
      [".js", ".mjs", ".cjs"].includes(extension) &&
      (/\.(?:m?js)(?:[?#]|$)/i.test(value) || CDN_HOSTS.test(host))
    ) {
      reportExternal(receipt, "THIRD_PARTY_SCRIPT", sourcePath, line);
    }
  }

  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    const importPattern = /\b(?:import\s*(?:\(\s*)?|from\s*)["']((?:https?:)?\/\/[^"']+)["']/gi;
    for (const match of content.matchAll(importPattern)) {
      reportExternal(receipt, "THIRD_PARTY_SCRIPT", sourcePath, lineAt(content, match.index ?? 0));
    }
  }

  if (extension === ".css") {
    const importPattern = /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))/gi;
    for (const match of content.matchAll(importPattern)) {
      const value = match[1] ?? match[2] ?? match[3] ?? "";
      if (externalUrl(value)) {
        reportExternal(receipt, "THIRD_PARTY_STYLE", sourcePath, lineAt(content, match.index ?? 0));
      }
    }
  }
}

function extractHtmlReferences(receipt, root, sourcePath, content, referenceTargets) {
  const tagPattern =
    /<(script|link|img|source|video|audio|track|input|object|embed|image|use)\b([^>]*)>/gi;
  for (const match of content.matchAll(tagPattern)) {
    const tagName = match[1]?.toLowerCase();
    const attributes = parseAttributes(match[2] ?? "");
    const rel = (attributes.get("rel") ?? "").toLowerCase().split(/\s+/);
    const as = (attributes.get("as") ?? "").toLowerCase();
    const line = lineAt(content, match.index ?? 0);

    if (tagName === "script") {
      const source = attributes.get("src");
      if (source && externalUrl(source))
        reportExternal(receipt, "THIRD_PARTY_SCRIPT", sourcePath, line);
      else if (source) checkLocalReference(receipt, root, sourcePath, source, referenceTargets);
    } else if (tagName === "link") {
      const href = attributes.get("href");
      if (!href) continue;
      if (externalUrl(href)) {
        if (as === "font" || FONT_EXTENSIONS.test(href) || FONT_HOSTS.test(parseHost(href))) {
          reportExternal(receipt, "THIRD_PARTY_FONT", sourcePath, line);
        } else if (rel.includes("stylesheet")) {
          reportExternal(receipt, "THIRD_PARTY_STYLE", sourcePath, line);
        } else if (as === "script" || rel.includes("modulepreload")) {
          reportExternal(receipt, "THIRD_PARTY_SCRIPT", sourcePath, line);
        }
      } else if (
        rel.some((value) =>
          [
            "stylesheet",
            "preload",
            "modulepreload",
            "icon",
            "shortcut",
            "manifest",
            "apple-touch-icon",
            "mask-icon",
          ].includes(value),
        )
      ) {
        checkLocalReference(receipt, root, sourcePath, href, referenceTargets);
      }
    } else {
      const source = attributes.get("src") ?? attributes.get("poster") ?? attributes.get("data");
      if (source) checkLocalReference(receipt, root, sourcePath, source, referenceTargets);
      for (const attribute of ["srcset", "imagesrcset"]) {
        const sourceSet = attributes.get(attribute);
        if (!sourceSet) continue;
        for (const candidate of sourceSet.split(/,\s*/)) {
          const value = candidate.trim().split(/\s+/, 1)[0] ?? "";
          if (value) checkLocalReference(receipt, root, sourcePath, value, referenceTargets);
        }
      }
      const href = attributes.get("href");
      if (href && !href.startsWith("#"))
        checkLocalReference(receipt, root, sourcePath, href, referenceTargets);
    }
  }
}

function extractCssReferences(receipt, root, sourcePath, content, referenceTargets) {
  const patterns = [
    /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi,
    /@import\s+(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s);]+))/gi,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (value) checkLocalReference(receipt, root, sourcePath, value, referenceTargets);
    }
  }
}

function extractJsReferences(receipt, root, sourcePath, content, referenceTargets) {
  const patterns = [
    /\b(?:import\s*(?:\(\s*)?|from\s*)["']([^"']+)["']\s*\)?/g,
    /\bnew\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url/g,
  ];
  for (const pattern of patterns) {
    for (const match of content.matchAll(pattern)) {
      const value = match[1] ?? "";
      if (value.startsWith("./") || value.startsWith("../") || value.startsWith("/")) {
        checkLocalReference(receipt, root, sourcePath, value, referenceTargets);
      }
    }
  }
}

function collectFiles(receipt, root) {
  const files = [];
  if (!isDirectory(root)) return files;

  function visit(directory) {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      addFinding(receipt, "BUILD_DIRECTORY_READ_FAILED", relativePath(root, directory));
      return;
    }
    for (const entry of entries) {
      const absolutePath = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile()) files.push(absolutePath);
    }
  }

  visit(root);
  return files;
}

function addManifestAsset(receipt, clientDir, sourcePath, reference, referenceTargets) {
  const target = safePath(clientDir, reference);
  if (target === null) {
    addFinding(receipt, "ASSET_REFERENCE_UNSAFE", sourcePath);
    return null;
  }
  referenceTargets.add(target.localPath);
  if (!isRegularFile(target.absolutePath)) addFinding(receipt, "ASSET_MISSING", target.localPath);
  return target;
}

function readManifest(receipt, clientDir, referenceTargets) {
  const manifestPath = resolve(clientDir, MANIFEST_PATH);
  if (!isRegularFile(manifestPath)) {
    addFinding(receipt, "MANIFEST_MISSING", MANIFEST_PATH);
    return null;
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
    return null;
  }
  if (!isRecord(manifest) || Object.keys(manifest).length === 0) {
    addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
    return null;
  }

  const entries = new Map();
  for (const [key, value] of Object.entries(manifest)) {
    if (!isRecord(value) || typeof value.file !== "string" || value.file.length === 0) {
      addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
      continue;
    }
    entries.set(key, value);
    addManifestAsset(receipt, clientDir, MANIFEST_PATH, value.file, referenceTargets);
    for (const field of ["css", "assets"]) {
      if (value[field] === undefined) continue;
      if (!Array.isArray(value[field]) || value[field].some((item) => typeof item !== "string")) {
        addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
        continue;
      }
      for (const asset of value[field]) {
        addManifestAsset(receipt, clientDir, MANIFEST_PATH, asset, referenceTargets);
      }
    }
  }

  if (entries.size === 0) addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
  receipt.client.entryCount = [...entries.values()].filter(
    (entry) => entry.isEntry === true,
  ).length;
  if (receipt.client.entryCount === 0) addFinding(receipt, "MANIFEST_NO_ENTRY", MANIFEST_PATH);

  for (const [key, value] of entries) {
    for (const field of ["imports", "dynamicImports"]) {
      if (value[field] === undefined) continue;
      if (!Array.isArray(value[field]) || value[field].some((item) => typeof item !== "string")) {
        addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
        continue;
      }
      for (const imported of value[field]) {
        if (!entries.has(imported)) addFinding(receipt, "MANIFEST_ENTRY_MISSING", imported);
      }
    }
    if (!key) addFinding(receipt, "MANIFEST_INVALID", MANIFEST_PATH);
  }

  return entries;
}

function measureFiles(root, files) {
  let uncompressedBytes = 0;
  let gzipBytes = 0;
  for (const file of files) {
    try {
      const content = readFileSync(resolve(root, file));
      uncompressedBytes += content.byteLength;
      gzipBytes += gzipSync(content, { mtime: 0 }).byteLength;
    } catch {
      // The path is independently reported as missing/read-failed by manifest validation.
    }
  }
  return { uncompressedBytes, gzipBytes };
}

function measureEntrypoints(receipt, clientDir, entries) {
  if (entries === null) return;
  const rootEntries = [...entries.entries()].filter(([, entry]) => entry.isEntry === true);
  const summaries = [];

  for (const [rootKey] of rootEntries) {
    const visited = new Set();
    const jsFiles = new Set();
    const cssFiles = new Set();
    function visit(key) {
      if (visited.has(key)) return;
      visited.add(key);
      const entry = entries.get(key);
      if (entry === undefined) return;
      const target = safePath(clientDir, entry.file);
      if (target !== null && isRegularFile(target.absolutePath)) {
        const extension = extname(target.localPath).toLowerCase();
        if ([".js", ".mjs", ".cjs"].includes(extension)) jsFiles.add(target.localPath);
        if (extension === ".css") cssFiles.add(target.localPath);
      }
      if (Array.isArray(entry.css)) {
        for (const file of entry.css) {
          if (typeof file !== "string") continue;
          const cssTarget = safePath(clientDir, file);
          if (cssTarget !== null && isRegularFile(cssTarget.absolutePath))
            cssFiles.add(cssTarget.localPath);
        }
      }
      if (Array.isArray(entry.imports)) {
        for (const imported of entry.imports) {
          if (typeof imported === "string") visit(imported);
        }
      }
    }
    visit(rootKey);
    summaries.push({
      js: measureFiles(clientDir, jsFiles),
      css: measureFiles(clientDir, cssFiles),
    });
  }

  if (summaries.length === 0) return;
  const largest = (kind) =>
    summaries.reduce(
      (selected, summary) =>
        summary[kind].gzipBytes > selected.gzipBytes ? summary[kind] : selected,
      summaries[0][kind],
    );
  receipt.client.js = { ...largest("js"), limitGzipBytes: CLIENT_JS_LIMIT };
  receipt.client.css = { ...largest("css"), limitGzipBytes: CLIENT_CSS_LIMIT };
  for (const [index, summary] of summaries.entries()) {
    if (summary.js.gzipBytes > CLIENT_JS_LIMIT) {
      addFinding(receipt, "JS_GZIP_BUDGET", rootEntries[index]?.[0]);
    }
    if (summary.css.gzipBytes > CLIENT_CSS_LIMIT) {
      addFinding(receipt, "CSS_GZIP_BUDGET", rootEntries[index]?.[0]);
    }
  }
}

function scanClientFiles(receipt, clientDir, referenceTargets) {
  const files = collectFiles(receipt, clientDir);
  for (const absolutePath of files) {
    const extension = extname(absolutePath).toLowerCase();
    if (!ASSET_TEXT_EXTENSIONS.has(extension)) continue;
    const sourcePath = relativePath(clientDir, absolutePath);
    let content;
    try {
      content = readFileSync(absolutePath, "utf8");
    } catch {
      addFinding(receipt, "ASSET_READ_FAILED", sourcePath);
      continue;
    }
    scanCredentials(receipt, content, sourcePath);
    scanExternalUrls(receipt, content, sourcePath, extension);
    if (extension === ".html" || extension === ".htm") {
      extractHtmlReferences(receipt, clientDir, sourcePath, content, referenceTargets);
    } else if (extension === ".css") {
      extractCssReferences(receipt, clientDir, sourcePath, content, referenceTargets);
    } else {
      extractJsReferences(receipt, clientDir, sourcePath, content, referenceTargets);
    }
  }
  return files.length;
}

function measureWorker(receipt, workerDir) {
  const workerPath = resolve(workerDir, WORKER_BUNDLE_PATH);
  if (!isRegularFile(workerPath)) {
    addFinding(receipt, "WORKER_BUNDLE_MISSING", WORKER_BUNDLE_PATH);
    return;
  }
  try {
    const content = readFileSync(workerPath);
    receipt.worker.uncompressedBytes = content.byteLength;
    receipt.worker.gzipBytes = gzipSync(content, { mtime: 0 }).byteLength;
    scanCredentials(receipt, content.toString("utf8"), WORKER_BUNDLE_PATH);
  } catch {
    addFinding(receipt, "WORKER_BUNDLE_READ_FAILED", WORKER_BUNDLE_PATH);
  }
}

function run() {
  const options = parseArguments(process.argv.slice(2));
  const receipt = createReceipt();
  const referenceTargets = new Set();

  if (!isDirectory(options.clientDir)) addFinding(receipt, "CLIENT_DIR_MISSING");
  else {
    const entries = readManifest(receipt, options.clientDir, referenceTargets);
    measureEntrypoints(receipt, options.clientDir, entries);
    scanClientFiles(receipt, options.clientDir, referenceTargets);
  }
  if (!isDirectory(options.workerDir)) addFinding(receipt, "WORKER_DIR_MISSING");
  else measureWorker(receipt, options.workerDir);

  receipt.client.assetReferenceCount = referenceTargets.size;
  receipt.findings.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  receipt.status = receipt.findings.length === 0 ? "pass" : "fail";
  return receipt;
}

try {
  const receipt = run();
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  if (receipt.status !== "pass") process.exitCode = 1;
} catch {
  process.stdout.write(
    `${JSON.stringify({
      schemaVersion: 1,
      status: "fail",
      findings: [{ code: "CHECKER_ARGUMENT_OR_RUNTIME_ERROR" }],
    })}\n`,
  );
  process.exitCode = 1;
}
