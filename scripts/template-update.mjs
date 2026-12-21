import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { formatJsonConfiguration } from "./json-configuration.mjs";

export const TEMPLATE_REPOSITORY = "LingshijunRenzy/maven-serverless";
export const TEMPLATE_STATE_PATH = ".template-sync.json";
const UPSTREAM_REF = "refs/template-sync/upstream";
const MISSING = Symbol("missing JSON value");
const CONFIGURATION_FILES = new Set(["package.json", "wrangler.jsonc", "wrangler.local.jsonc"]);

function git(root, args, allowFailure = false) {
  try {
    return {
      status: 0,
      output: execFileSync("git", args, {
        cwd: root,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        timeout: 60_000,
      }),
    };
  } catch (error) {
    if (allowFailure && Number.isInteger(error.status) && error.status > 0) {
      return { status: error.status, output: error.stdout ?? Buffer.alloc(0) };
    }
    throw new Error(`Git ${args[0]} failed. Check the repository, network, and Git credentials.`, {
      cause: error,
    });
  }
}

function gitText(root, args) {
  return git(root, args).output.toString("utf8").trim();
}

function safePath(path) {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !isAbsolute(path) &&
    !path.includes("\\") &&
    ![...path].some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
    ) &&
    !path.startsWith(".dev.vars") &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..") &&
    ![".git", ".state", ".wrangler", ".dev.vars"].some(
      (reserved) => path === reserved || path.startsWith(`${reserved}/`),
    )
  );
}

function tree(root, revision) {
  const entries = new Map();
  const output = git(root, ["ls-tree", "-r", "-z", revision]).output.toString("utf8");
  for (const entry of output.split("\0")) {
    if (entry === "") continue;
    const match = /^(\d+) (\w+) ([a-f0-9]+)\t(.+)$/u.exec(entry);
    if (match === null) throw new Error("Invalid template Git tree entry");
    const [, mode, kind, oid, path] = match;
    if (!safePath(path)) throw new Error(`Unsafe template path: ${path}`);
    if (path === TEMPLATE_STATE_PATH) continue;
    if (kind !== "blob" || !["100644", "100755"].includes(mode)) {
      throw new Error(`Template symlinks and submodules are not supported: ${path}`);
    }
    entries.set(path, { mode, oid });
  }
  return entries;
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function safeParents(root, path) {
  let directory = root;
  for (const part of path.split("/").slice(0, -1)) {
    directory = join(directory, part);
    const info = await statIfPresent(directory);
    if (info !== null && (!info.isDirectory() || info.isSymbolicLink())) return false;
  }
  return true;
}

async function localFile(root, path) {
  const info = await statIfPresent(join(root, path));
  if (info === null) return null;
  if (!info.isFile() || info.isSymbolicLink()) return { unsafe: true };
  return {
    bytes: await readFile(join(root, path)),
    mode: info.mode & 0o111 ? "100755" : "100644",
  };
}

function equalJson(left, right) {
  if (Object.is(left, right)) return true;
  if (left === MISSING || right === MISSING || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => equalJson(item, right[index]))
    );
  }
  if (typeof left !== "object" || typeof right !== "object") return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && equalJson(left[key], right[key]))
  );
}

function object(value) {
  return value !== MISSING && value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonc(bytes) {
  const input = bytes.toString("utf8").replace(/^\uFEFF/u, "");
  let stripped = "";
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      stripped += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') quoted = false;
    } else if (character === '"') {
      quoted = true;
      stripped += character;
    } else if (character === "/" && input[index + 1] === "/") {
      while (index + 1 < input.length && input[index + 1] !== "\n") index += 1;
    } else if (character === "/" && input[index + 1] === "*") {
      const end = input.indexOf("*/", index + 2);
      if (end === -1) throw new Error("Unterminated JSONC comment");
      stripped += " ";
      index = end + 1;
    } else stripped += character;
  }
  let clean = "";
  quoted = false;
  escaped = false;
  for (let index = 0; index < stripped.length; index += 1) {
    const character = stripped[index];
    if (!quoted && character === ",") {
      let next = index + 1;
      while (/\s/u.test(stripped[next] ?? "")) next += 1;
      if (stripped[next] === "]" || stripped[next] === "}") continue;
    }
    clean += character;
    if (quoted && escaped) escaped = false;
    else if (quoted && character === "\\") escaped = true;
    else if (character === '"') quoted = !quoted;
  }
  return JSON.parse(clean);
}

function protectedSetting(file, path) {
  const last = path.at(-1);
  if (file === "package.json") return path.length === 1 && last === "name";
  if (!/^wrangler(?:\.local)?\.jsonc$/u.test(file)) return false;
  const environmentSetting = path.length === 1 || (path.length === 3 && path[0] === "env");
  if (
    environmentSetting &&
    ["name", "account_id", "routes", "workers_dev", "preview_urls"].includes(last)
  )
    return true;
  if (
    path.at(-2) === "vars" &&
    (last === "APP_ORIGIN" || last === "CORS_ALLOWED_ORIGINS" || last.startsWith("SITE_"))
  )
    return true;
  if (
    path.includes("r2_buckets") &&
    ["bucket_name", "preview_bucket_name", "jurisdiction"].includes(last)
  )
    return true;
  return (
    path.includes("d1_databases") &&
    ["database_name", "database_id", "preview_database_id"].includes(last)
  );
}

function bindingMap(value) {
  if (!Array.isArray(value)) return null;
  const result = Object.create(null);
  for (const entry of value) {
    if (!object(entry) || typeof entry.binding !== "string" || Object.hasOwn(result, entry.binding))
      return null;
    result[entry.binding] = entry;
  }
  return result;
}

function mergeJson(base, current, incoming, path, context) {
  if (protectedSetting(context.file, path) && current !== MISSING) {
    if (!equalJson(current, incoming)) context.preserved.add(`${context.file}:${path.join(".")}`);
    return current;
  }
  if (equalJson(current, base)) return incoming;
  if (equalJson(incoming, base) || equalJson(current, incoming)) return current;
  if (["r2_buckets", "d1_databases"].includes(path.at(-1))) {
    const maps = [base, current, incoming].map(bindingMap);
    if (maps.every((map) => map !== null)) {
      return Object.values(mergeJson(maps[0], maps[1], maps[2], path, context));
    }
  }
  if (object(current) && object(incoming) && (object(base) || base === MISSING)) {
    const before = base === MISSING ? {} : base;
    const result = Object.create(null);
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(current),
      ...Object.keys(incoming),
    ])) {
      const value = mergeJson(
        Object.hasOwn(before, key) ? before[key] : MISSING,
        Object.hasOwn(current, key) ? current[key] : MISSING,
        Object.hasOwn(incoming, key) ? incoming[key] : MISSING,
        [...path, key],
        context,
      );
      if (value !== MISSING) result[key] = value;
    }
    return result;
  }
  context.conflicts.push({
    path: context.file,
    reason: `Both the instance and template changed ${path.join(".") || "this file"}.`,
  });
  return current;
}

function isText(bytes) {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

async function mergeText(root, path, base, current, incoming) {
  const temporary = await mkdtemp(join(tmpdir(), "maven-template-merge-"));
  try {
    const names = ["instance", "base", "template"];
    await Promise.all(
      [current, base, incoming].map((bytes, index) =>
        writeFile(join(temporary, names[index]), bytes),
      ),
    );
    const result = git(
      root,
      [
        "merge-file",
        "-p",
        "--diff3",
        "-L",
        path,
        "-L",
        "base template",
        "-L",
        "new template",
        ...names.map((name) => join(temporary, name)),
      ],
      true,
    );
    if (result.status === 0) return result.output;
    if (result.status < 128) return null;
    throw new Error(`Could not merge template file: ${path}`);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function atomicWrite(root, path, bytes, mode) {
  if (!safePath(path) || !(await safeParents(root, path)))
    throw new Error(`Unsafe update path: ${path}`);
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.template-sync-${randomUUID()}`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function applyPlan(root, plan) {
  if (gitText(root, ["status", "--porcelain", "--untracked-files=all"]) !== "") {
    throw new Error(
      "The checkout changed during preparation. Commit or stash uncommitted work first.",
    );
  }
  for (const change of plan) {
    const current = await localFile(root, change.path);
    if (
      current?.unsafe ||
      (current === null) !== (change.before === null) ||
      (current !== null &&
        (!current.bytes.equals(change.before.bytes) || current.mode !== change.before.mode))
    )
      throw new Error(`The checkout changed during preparation: ${change.path}`);
  }
  const applied = [];
  try {
    for (const change of plan) {
      if (!(await safeParents(root, change.path)))
        throw new Error(`Unsafe update path: ${change.path}`);
      if (change.after === null) await unlink(join(root, change.path));
      else await atomicWrite(root, change.path, change.after.bytes, change.after.mode);
      applied.push(change);
    }
  } catch (error) {
    for (const change of applied.reverse()) {
      if (change.before === null) await rm(join(root, change.path), { force: true });
      else await atomicWrite(root, change.path, change.before.bytes, change.before.mode);
    }
    throw error;
  }
}

async function readState(root) {
  const file = await localFile(root, TEMPLATE_STATE_PATH);
  if (file === null) return { state: null, file: null };
  if (file.unsafe) throw new Error("Template update state must be a regular file");
  const state = JSON.parse(file.bytes.toString("utf8"));
  if (
    state.schemaVersion !== 1 ||
    !/^[a-f0-9]{40}$/u.test(state.revision ?? "") ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(state.upstream?.repository ?? "") ||
    typeof state.upstream?.ref !== "string"
  )
    throw new Error("Invalid .template-sync.json baseline state");
  return { state, file };
}

function findBaseline(root, revision, state, explicit) {
  const selected = explicit ?? state?.revision;
  if (selected !== undefined) {
    if (
      !/^[a-f0-9]{40}$/u.test(selected) ||
      git(root, ["merge-base", "--is-ancestor", selected, revision], true).status !== 0
    ) {
      throw new Error(
        "The recorded or explicit baseline is not in the template history. Review the source and provide --baseline with a template commit.",
      );
    }
    return selected;
  }
  const common = git(root, ["merge-base", "HEAD", revision], true);
  if (common.status === 0) return common.output.toString("utf8").trim();
  const history = gitText(root, ["log", "--format=%H %T", revision]).split("\n");
  const matches = [];
  for (const initial of gitText(root, ["rev-list", "--max-parents=0", "HEAD"]).split("\n")) {
    const initialTree = gitText(root, ["rev-parse", `${initial}^{tree}`]);
    const match = history.find((line) => line.endsWith(` ${initialTree}`));
    if (match !== undefined) matches.push(match.split(" ")[0]);
  }
  if (matches.length !== 1)
    throw new Error(
      "Could not identify the generated repository's template baseline. Provide --baseline with the source template commit used to create it.",
    );
  return matches[0];
}

function matchesEarlierTemplateFile(root, path, current, baseline, revision) {
  const oid = createHash("sha1")
    .update(`blob ${current.bytes.length}\0`)
    .update(current.bytes)
    .digest("hex");
  const revisions = gitText(root, ["log", "--format=%H", `${baseline}..${revision}`, "--", path]);
  for (const commit of revisions.split("\n")) {
    if (commit === "") continue;
    const entry = gitText(root, ["ls-tree", commit, "--", path]);
    if (entry === `${current.mode} blob ${oid}\t${path}`) return true;
  }
  return false;
}

export async function updateTemplate(options = {}) {
  const root = await realpath(
    gitText(resolve(options.root ?? process.cwd()), ["rev-parse", "--show-toplevel"]),
  );
  const { state, file: stateFile } = await readState(root);
  const repository = options.repository ?? state?.upstream.repository ?? TEMPLATE_REPOSITORY;
  const ref = options.ref ?? state?.upstream.ref ?? "main";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository))
    throw new Error("Template repository must be OWNER/REPO");
  if (git(root, ["check-ref-format", `refs/heads/${ref}`], true).status !== 0)
    throw new Error("Invalid template branch");
  if (state !== null && state.upstream.repository !== repository && options.baseline === undefined)
    throw new Error("Changing template repositories requires an explicit baseline");
  const source = options.source ?? `https://github.com/${repository}.git`;
  if (isAbsolute(source) && (await realpath(source)) === root)
    throw new Error("Run template updates in a generated repository, not the source template");
  const remote = git(root, ["remote", "get-url", "origin"], true).output.toString("utf8").trim();
  if (
    remote.replace(/\.git$/u, "").endsWith(`github.com/${repository}`) ||
    remote.replace(/\.git$/u, "").endsWith(`github.com:${repository}`)
  )
    throw new Error("Run template updates in a generated repository, not the source template");
  if (gitText(root, ["rev-parse", "--is-shallow-repository"]) === "true")
    throw new Error("Use a full Git checkout; fetch the complete instance history before updating");
  if (options.apply && gitText(root, ["status", "--porcelain", "--untracked-files=all"]) !== "")
    throw new Error(
      "Commit or stash uncommitted work before applying a template update; --check is safe in a dirty checkout",
    );
  git(root, [
    "fetch",
    "--no-tags",
    "--force",
    "--no-write-fetch-head",
    source,
    `refs/heads/${ref}:${UPSTREAM_REF}`,
  ]);
  const revision = gitText(root, ["rev-parse", UPSTREAM_REF]);
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
    throw new Error(
      "The template changed after the update was checked. Check it again before applying.",
    );
  }
  const baselineRevision = findBaseline(root, revision, state, options.baseline);
  const before = tree(root, baselineRevision);
  const incoming = tree(root, revision);
  const plan = [];
  const conflicts = [];
  const preserved = new Set();
  const keepLocal = new Set(options.keepLocal ?? []);
  if ([...keepLocal].some((path) => !safePath(path) || path === TEMPLATE_STATE_PATH)) {
    throw new Error("Manual resolution paths must be safe project file paths");
  }
  const resolved = new Set();
  const blobs = new Map();
  const blob = (oid) => {
    if (!blobs.has(oid)) blobs.set(oid, git(root, ["cat-file", "blob", oid]).output);
    return blobs.get(oid);
  };
  for (const path of new Set([...before.keys(), ...incoming.keys()])) {
    const baseEntry = before.get(path);
    const nextEntry = incoming.get(path);
    if (
      baseEntry?.oid === nextEntry?.oid &&
      baseEntry?.mode === nextEntry?.mode &&
      !(CONFIGURATION_FILES.has(path) && baselineRevision !== revision)
    )
      continue;
    if (keepLocal.has(path)) {
      resolved.add(path);
      preserved.add(`${path}:manual resolution`);
      continue;
    }
    if (path.startsWith("migrations/") && baseEntry !== undefined) {
      conflicts.push({
        path,
        reason:
          "An existing database migration changed. Updates must add new migrations instead of rewriting or deleting applied migrations.",
      });
      continue;
    }
    if (!(await safeParents(root, path))) {
      conflicts.push({
        path,
        reason: "The update would write through a symlink or non-directory parent.",
      });
      continue;
    }
    const local = await localFile(root, path);
    if (local?.unsafe) {
      conflicts.push({ path, reason: "The instance path is a symlink or non-regular file." });
      continue;
    }
    const base =
      baseEntry === undefined ? null : { bytes: blob(baseEntry.oid), mode: baseEntry.mode };
    const next =
      nextEntry === undefined ? null : { bytes: blob(nextEntry.oid), mode: nextEntry.mode };
    if (local === null) {
      if (base !== null && next !== null)
        conflicts.push({
          path,
          reason: "The instance removed a file that changed in the template.",
        });
      else if (next !== null) plan.push({ path, before: null, after: next });
    } else if (next === null) {
      if (local.bytes.equals(base.bytes) && local.mode === base.mode)
        plan.push({ path, before: local, after: null });
      else conflicts.push({ path, reason: "The template removed a locally customized file." });
    } else if (base === null) {
      if (local.bytes.equals(next.bytes) && local.mode === next.mode) continue;
      if (matchesEarlierTemplateFile(root, path, local, baselineRevision, revision)) {
        plan.push({ path, before: local, after: next });
      } else {
        conflicts.push({ path, reason: "A new template file collides with an instance file." });
      }
    } else {
      let bytes;
      if (CONFIGURATION_FILES.has(path)) {
        try {
          const localJson = parseJsonc(local.bytes);
          const context = { file: path, conflicts, preserved };
          const merged = mergeJson(
            parseJsonc(base.bytes),
            localJson,
            parseJsonc(next.bytes),
            [],
            context,
          );
          bytes = Buffer.from(formatJsonConfiguration(merged));
        } catch {
          conflicts.push({
            path,
            reason: "The instance or template JSON configuration could not be parsed.",
          });
          continue;
        }
      } else if (local.bytes.equals(base.bytes) || local.bytes.equals(next.bytes))
        bytes = next.bytes;
      else if ([base.bytes, local.bytes, next.bytes].every(isText))
        bytes = await mergeText(root, path, base.bytes, local.bytes, next.bytes);
      else bytes = null;
      if (bytes === null) {
        conflicts.push({
          path,
          reason: "The instance and template changes could not be merged automatically.",
        });
        continue;
      }
      const mode = local.mode === base.mode ? next.mode : local.mode;
      if (!local.bytes.equals(bytes) || local.mode !== mode)
        plan.push({ path, before: local, after: { bytes, mode } });
    }
  }
  if ([...keepLocal].some((path) => !resolved.has(path))) {
    throw new Error(
      "A --keep-local path is not changed by this template update. Check the path and source revision.",
    );
  }
  if (
    baselineRevision !== revision ||
    (state !== null && state.revision !== revision) ||
    (options.baseline !== undefined && state?.revision !== revision)
  ) {
    const bytes = Buffer.from(
      formatJsonConfiguration({ schemaVersion: 1, upstream: { repository, ref }, revision }),
    );
    if (stateFile === null || !stateFile.bytes.equals(bytes))
      plan.push({ path: TEMPLATE_STATE_PATH, before: stateFile, after: { bytes, mode: "100644" } });
  }
  const result = {
    status:
      conflicts.length > 0
        ? "conflicts"
        : plan.length > 0
          ? options.apply
            ? "updated"
            : "available"
          : "up-to-date",
    repository,
    ref,
    revision,
    baselineRevision,
    changes: plan.map((change) => ({
      path: change.path,
      kind: change.before === null ? "created" : change.after === null ? "deleted" : "modified",
    })),
    conflicts,
    preserved: [...preserved].sort(),
  };
  if (options.apply && conflicts.length === 0 && plan.length > 0) await applyPlan(root, plan);
  return result;
}
