import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const pinnedNodeVersion = readFileSync(resolve(root, ".node-version"), "utf8").trim();

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? "unknown"}`);
  }
  return `${result.stdout}\n${result.stderr}`.trim();
}

const actual = {
  node: process.version,
  pnpm: run("pnpm", ["--version"]),
  java: run("java", ["-version"]).split("\n")[0],
  maven: run("mvn", ["--version"]).split("\n")[0],
  gradle: run("gradle", ["--version"])
    .split("\n")
    .find((line) => line.startsWith("Gradle ")),
};

const expected = {
  node: `v${pinnedNodeVersion}`,
  pnpm: "10.32.1",
  java: 'openjdk version "21.0.13.0.3"',
  maven: "Apache Maven 3.10.0",
  gradle: "Gradle 9.8.2",
};

const failures = [];
if (packageJson.engines.node !== pinnedNodeVersion) {
  failures.push(".node-version and package.json engines.node do not match");
}
for (const name of ["node", "pnpm"]) {
  const actualValue = actual[name] ?? "";
  if (actualValue !== expected[name]) {
    failures.push(`${name} ${actualValue || "<missing>"}; expected ${expected[name]}`);
  }
}
for (const name of ["java", "maven", "gradle"]) {
  const actualValue = actual[name] ?? "";
  if (!actualValue.startsWith(expected[name])) {
    failures.push(`${name} ${actualValue || "<missing>"}; expected ${expected[name]}`);
  }
}
const packageManagerVersion = packageJson.packageManager?.split("+", 1)[0];
if (packageManagerVersion !== `pnpm@${expected.pnpm}`) {
  failures.push("packageManager does not match the verified pnpm version");
}

console.log(JSON.stringify({ actual, expected, packageManager: packageJson.packageManager }));
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}
