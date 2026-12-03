import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

import { buildChildEnvironment } from "./local-config.mjs";

try {
  const root = process.cwd();
  const path = resolve(root, "scripts/p0-behavior-manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.groups) || !manifest.files) {
    throw new Error("Invalid regression manifest");
  }
  for (const file of Object.keys(manifest.files)) {
    const target = resolve(root, file);
    if (isAbsolute(file) || file.includes("\\") || relative(root, target).startsWith("..")) {
      throw new Error("Regression manifest contains an invalid path");
    }
    manifest.files[file] = createHash("sha256")
      .update(await readFile(target))
      .digest("hex");
  }
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
  const formatted = spawnSync(
    "pnpm",
    ["exec", "biome", "format", "--write", "scripts/p0-behavior-manifest.json"],
    { cwd: root, env: buildChildEnvironment(), stdio: "inherit" },
  );
  if (formatted.error || formatted.status !== 0) {
    throw new Error("Could not format the regression manifest with the pinned Biome version");
  }
  console.log(JSON.stringify({ status: "updated", files: Object.keys(manifest.files).length }));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Manifest update failed");
  process.exitCode = 1;
}
