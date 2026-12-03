import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "..");
const suites = ["test-clients-maven.mjs", "test-clients-gradle.mjs"];

for (const suite of suites) {
  const result = spawnSync(process.execPath, [resolve(import.meta.dirname, suite)], {
    cwd: repositoryRoot,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
