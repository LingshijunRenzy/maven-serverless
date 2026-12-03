import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildChildEnvironment,
  CLOUD_CREDENTIAL_VARIABLES,
  type ChildEnvironment,
} from "../../scripts/local-config.mjs";

describe("local script child environment", () => {
  it("does not inherit cloud credentials", () => {
    const source: ChildEnvironment = {
      PATH: "/usr/bin",
      SAFE_VALUE: "kept",
      CLOUDFLARE_API_TOKEN: "must-not-pass",
      CLOUDFLARE_ACCOUNT_ID: "must-not-pass",
      CLOUDFLARE_API_KEY: "must-not-pass",
      CLOUDFLARE_EMAIL: "must-not-pass",
      CLOUDFLARE_API_BASE_URL: "must-not-pass",
      CF_API_TOKEN: "must-not-pass",
      CF_ACCOUNT_ID: "must-not-pass",
    };

    const child = buildChildEnvironment(source);

    for (const name of CLOUD_CREDENTIAL_VARIABLES) {
      expect(child[name]).toBeUndefined();
    }
    expect(child.PATH).toBe("/usr/bin");
    expect(child.SAFE_VALUE).toBe("kept");
    expect(child.NO_COLOR).toBe("1");
    expect(child.FORCE_COLOR).toBe("0");
    expect(child.WRANGLER_SEND_METRICS).toBe("false");
    expect(source.CLOUDFLARE_API_TOKEN).toBe("must-not-pass");
  });
});

describe("local preparation doctor scopes", () => {
  const sourceRoot = resolve(import.meta.dirname, "../..");
  let fixtureRoot: string;
  let toolDirectory: string;
  let toolLog: string;
  let manifest: {
    engines: { node: string; pnpm: string };
    packageManager: string;
    devDependencies: { wrangler: string };
  };

  beforeEach(() => {
    fixtureRoot = mkdtempSync(resolve(tmpdir(), "maven-local-doctor-"));
    toolDirectory = resolve(fixtureRoot, "bin");
    toolLog = resolve(fixtureRoot, "tools.log");
    mkdirSync(toolDirectory);
    mkdirSync(resolve(fixtureRoot, "scripts"));
    for (const script of ["local-config.mjs", "local-prepare.mjs", "doctor.mjs"]) {
      copyFileSync(resolve(sourceRoot, "scripts", script), resolve(fixtureRoot, "scripts", script));
    }
    for (const file of [".node-version", "wrangler.local.jsonc"]) {
      copyFileSync(resolve(sourceRoot, file), resolve(fixtureRoot, file));
    }
    manifest = JSON.parse(readFileSync(resolve(sourceRoot, "package.json"), "utf8"));
    writeManifest();
    symlinkSync(process.execPath, resolve(toolDirectory, "node"));
    writeFileSync(
      resolve(toolDirectory, "pnpm"),
      `#!/bin/sh
printf 'pnpm %s\\n' "$*" >> "$MAVEN_TEST_TOOL_LOG"
if [ "$1" = "--version" ]; then
  printf '%s\\n' "$MAVEN_TEST_PNPM_VERSION"
elif [ "$1" = "exec" ] && [ "$2" = "wrangler" ] && [ "$3" = "--version" ]; then
  printf '%s\\n' "$MAVEN_TEST_WRANGLER_VERSION"
elif [ "$1" != "db:migrate:local" ]; then
  exit 99
fi
`,
      { mode: 0o700 },
    );
    for (const [command, version] of [
      ["java", 'openjdk version "21.0.13.0.3"'],
      ["mvn", "Apache Maven 3.10.0"],
      ["gradle", "Gradle 9.8.2"],
    ]) {
      writeFileSync(
        resolve(toolDirectory, command as string),
        `#!/bin/sh
printf '%s\\n' '${command}' >> "$MAVEN_TEST_TOOL_LOG"
if [ "$MAVEN_TEST_NO_JVM" = "1" ]; then exit 127; fi
printf '%s\\n' '${version}'
`,
        { mode: 0o700 },
      );
    }
  });

  afterEach(() => {
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function writeManifest(): void {
    writeFileSync(resolve(fixtureRoot, "package.json"), JSON.stringify(manifest));
  }

  function execute(script: string, environment: ChildEnvironment = {}) {
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fixtureRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${toolDirectory}${delimiter}${process.env.PATH ?? ""}`,
        MAVEN_TEST_TOOL_LOG: toolLog,
        MAVEN_TEST_PNPM_VERSION: "10.32.1",
        MAVEN_TEST_WRANGLER_VERSION: manifest.devDependencies.wrangler,
        ...environment,
      },
      timeout: 10_000,
    });
  }

  function prepare(environment: ChildEnvironment = {}) {
    return execute(
      `await import(${JSON.stringify(pathToFileURL(resolve(fixtureRoot, "scripts/local-prepare.mjs")).href)})`,
      environment,
    );
  }

  function doctor(scope?: string, environment: ChildEnvironment = {}) {
    return execute(
      `const { runDoctor } = await import(${JSON.stringify(pathToFileURL(resolve(fixtureRoot, "scripts/local-config.mjs")).href)}); runDoctor(${scope === undefined ? "" : JSON.stringify(scope)})`,
      environment,
    );
  }

  function invokedTools(): string[] {
    return existsSync(toolLog) ? readFileSync(toolLog, "utf8").trim().split("\n") : [];
  }

  it("prepares a local instance without JVM tools while validating runtime versions", () => {
    const result = prepare({ MAVEN_TEST_NO_JVM: "1" });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"scope":"runtime"');
    expect(result.stdout).toContain('"status":"prepared"');
    expect(invokedTools()).toEqual([
      "pnpm --version",
      "pnpm exec wrangler --version",
      "pnpm db:migrate:local",
    ]);
    expect(existsSync(resolve(fixtureRoot, ".dev.vars"))).toBe(true);
  });

  it.each([
    ["pnpm", "MAVEN_TEST_PNPM_VERSION", "10.32.0"],
    ["wrangler", "MAVEN_TEST_WRANGLER_VERSION", "4.169.0"],
  ])("rejects a mismatched %s before secrets or migrations", (tool, variable, version) => {
    const result = prepare({ [variable]: version, MAVEN_TEST_NO_JVM: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`${tool} ${version}; expected`);
    expect(invokedTools()).not.toContain("pnpm db:migrate:local");
    expect(existsSync(resolve(fixtureRoot, ".dev.vars"))).toBe(false);
  });

  it("rejects an incorrect Node version before preparing the instance", () => {
    manifest.engines.node = "0.0.0";
    writeManifest();
    writeFileSync(resolve(fixtureRoot, ".node-version"), "0.0.0\n");

    const result = prepare();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(`node ${process.version}; expected v0.0.0`);
    expect(invokedTools()).not.toContain("pnpm db:migrate:local");
  });

  it.each(["node declaration", "pnpm declaration", "packageManager", "Wrangler pin"])(
    "rejects an inconsistent %s even when installed tool versions match",
    (field) => {
      if (field === "node declaration") manifest.engines.node = "0.0.0";
      if (field === "pnpm declaration") manifest.engines.pnpm = "10.32.0";
      if (field === "packageManager") manifest.packageManager = "pnpm@10.32.0";
      if (field === "Wrangler pin") manifest.devDependencies.wrangler = "^4.170.0";
      writeManifest();

      const result = prepare({ MAVEN_TEST_WRANGLER_VERSION: "4.170.0" });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/do not match|must match|must be pinned/u);
      expect(invokedTools()).not.toContain("pnpm db:migrate:local");
    },
  );

  it("keeps the default doctor checking the full client toolchain", () => {
    const result = doctor();

    expect(result.status, result.stderr).toBe(0);
    expect(invokedTools()).toEqual(["pnpm --version", "java", "mvn", "gradle"]);
    expect(result.stdout).toContain('"maven":"Apache Maven 3.10.0"');
  });

  it("still fails the default doctor when JVM tools are unavailable", () => {
    const result = doctor(undefined, { MAVEN_TEST_NO_JVM: "1" });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("java exited with status 127");
    expect(invokedTools()).toContain("java");
  });

  it("rejects an unknown scope instead of bypassing validation", () => {
    const result = doctor("skip");

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Doctor scope must be runtime or full");
    expect(invokedTools()).toEqual([]);
  });
});
