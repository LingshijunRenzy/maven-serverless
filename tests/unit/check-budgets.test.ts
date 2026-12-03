import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

type Finding = {
  code: string;
  path?: string;
};

type BudgetReceipt = {
  status: "pass" | "fail";
  client?: {
    js: { gzipBytes: number };
    css: { gzipBytes: number };
  };
  worker?: {
    uncompressedBytes: number;
    gzipBytes: number;
    limitGzipBytes?: number;
  };
  findings: Finding[];
};

type BuildFixture = {
  root: string;
  clientDir: string;
  workerDir: string;
  manifestPath: string;
};

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const checkerPath = join(repositoryRoot, "scripts/check-budgets.mjs");
let fixtureRoot: string | undefined;

function createBuildFixture(): BuildFixture {
  const root = mkdtempSync(join(tmpdir(), "maven-serverless-budgets-"));
  fixtureRoot = root;
  const clientDir = join(root, "client");
  const workerDir = join(root, "worker");
  const assetsDir = join(clientDir, "assets");
  const manifestPath = join(clientDir, ".vite", "manifest.json");

  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(dirname(manifestPath), { recursive: true });
  mkdirSync(workerDir, { recursive: true });

  writeFileSync(
    manifestPath,
    JSON.stringify({
      "index.html": {
        file: "assets/app.js",
        isEntry: true,
        css: ["assets/app.css"],
        assets: ["assets/icon.svg"],
        imports: ["shared.js"],
        dynamicImports: ["lazy.js"],
      },
      "shared.js": { file: "assets/shared.js" },
      "lazy.js": { file: "assets/lazy.js", isDynamicEntry: true },
    }),
  );
  writeFileSync(
    join(clientDir, "index.html"),
    [
      '<script type="module" src="/assets/app.js"></script>',
      '<link rel="stylesheet" href="/assets/app.css">',
      '<img src="/assets/icon.svg" alt="icon">',
    ].join("\n"),
  );
  writeFileSync(join(assetsDir, "app.js"), 'import "./shared.js"; import("./lazy.js");\n');
  writeFileSync(join(assetsDir, "shared.js"), "export const shared = true;\n");
  writeFileSync(join(assetsDir, "lazy.js"), "export const lazy = true;\n");
  writeFileSync(
    join(assetsDir, "app.css"),
    '@font-face { font-family: local; src: url("./font.woff2") format("woff2"); }\nbody { background: url("./pixel.svg"); }\n',
  );
  writeFileSync(join(assetsDir, "icon.svg"), "<svg></svg>\n");
  writeFileSync(join(assetsDir, "font.woff2"), Buffer.from([0, 1, 2, 3]));
  writeFileSync(join(assetsDir, "pixel.svg"), "<svg></svg>\n");

  const workerBundle = Buffer.from("export default { fetch() { return new Response('ok'); } };\n");
  writeFileSync(join(workerDir, "index.js"), workerBundle);

  return { root, clientDir, workerDir, manifestPath };
}

function readManifest(fixture: BuildFixture): Record<string, unknown> {
  return JSON.parse(readFileSync(fixture.manifestPath, "utf8")) as Record<string, unknown>;
}

function writeManifest(fixture: BuildFixture, manifest: Record<string, unknown>): void {
  writeFileSync(fixture.manifestPath, JSON.stringify(manifest));
}

function runChecker(fixture: BuildFixture): {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  receipt: BudgetReceipt;
} {
  const result = spawnSync(
    process.execPath,
    [checkerPath, "--client-dir", fixture.clientDir, "--worker-dir", fixture.workerDir],
    { cwd: repositoryRoot, encoding: "utf8" },
  );
  const stdout = result.stdout ?? "";
  const receipt = JSON.parse(stdout) as BudgetReceipt;
  return {
    exitCode: result.status,
    stdout,
    stderr: result.stderr ?? "",
    receipt,
  };
}

afterEach(() => {
  if (fixtureRoot !== undefined) {
    rmSync(fixtureRoot, { recursive: true, force: true });
    fixtureRoot = undefined;
  }
});

describe("local built-asset budget checker", () => {
  it("accepts a valid Vite build and reports client and Worker sizes", () => {
    const fixture = createBuildFixture();
    const result = runChecker(fixture);

    expect(result.exitCode).toBe(0);
    expect(result.receipt.status).toBe("pass");
    expect(result.receipt.findings).toEqual([]);
    expect(result.receipt.client?.js.gzipBytes).toBeLessThanOrEqual(60 * 1024);
    expect(result.receipt.client?.css.gzipBytes).toBeLessThanOrEqual(25 * 1024);
    expect(result.receipt.worker).toMatchObject({
      uncompressedBytes: readFileSync(join(fixture.workerDir, "index.js")).byteLength,
    });
    expect(result.receipt.worker?.gzipBytes).toBeGreaterThan(0);
    expect(result.receipt.worker).not.toHaveProperty("limitGzipBytes");
  });

  it("fails when manifest, HTML, or CSS references a missing asset", () => {
    const fixture = createBuildFixture();
    const manifest = readManifest(fixture);
    const entry = manifest["index.html"] as Record<string, unknown>;
    writeManifest(fixture, {
      ...manifest,
      "index.html": { ...entry, assets: ["assets/missing.svg"] },
    });
    writeFileSync(
      join(fixture.clientDir, "index.html"),
      '<script type="module" src="/assets/app.js"></script>\n<img src="/assets/missing-from-html.svg">\n',
    );
    writeFileSync(
      join(fixture.clientDir, "assets/app.css"),
      'body { background: url("./missing-from-css.svg"); }\n',
    );

    const result = runChecker(fixture);

    expect(result.exitCode).toBe(1);
    expect(result.receipt.status).toBe("fail");
    expect(
      result.receipt.findings.filter((finding) => finding.code === "ASSET_MISSING"),
    ).toHaveLength(3);
  });

  it.each([
    ["JavaScript", "assets/app.js", "js", 60 * 1024],
    ["CSS", "assets/app.css", "css", 25 * 1024],
  ] as const)("rejects %s whose gzip size exceeds its budget", (_name, assetPath, kind, limit) => {
    const fixture = createBuildFixture();
    const highEntropyContent = randomBytes(limit + 1024).toString("base64");
    writeFileSync(join(fixture.clientDir, assetPath), highEntropyContent);

    const result = runChecker(fixture);

    expect(result.exitCode).toBe(1);
    expect(result.receipt.status).toBe("fail");
    expect(result.receipt.client?.[kind].gzipBytes).toBeGreaterThan(limit);
    expect(
      result.receipt.findings.some(
        (finding) => finding.code === `${kind.toUpperCase()}_GZIP_BUDGET`,
      ),
    ).toBe(true);
  });

  it("reports external script/font references without echoing committed secrets", () => {
    const fixture = createBuildFixture();
    const secret = "sensitive-ci-value-never-print-4b8e";
    writeFileSync(
      join(fixture.clientDir, "index.html"),
      '<script src="https://cdn.example.invalid/library.js"></script>\n',
    );
    writeFileSync(
      join(fixture.clientDir, "assets/app.css"),
      '@font-face { font-family: remote; src: url("https://fonts.example.invalid/remote.woff2"); }\n',
    );
    writeFileSync(
      join(fixture.clientDir, "assets/app.js"),
      `globalThis.CLOUDFLARE_API_TOKEN = "${secret}";\n`,
    );

    const result = runChecker(fixture);
    const diagnostics = `${result.stdout}\n${result.stderr}`;
    const findingCodes = result.receipt.findings.map((finding) => finding.code);

    expect(result.exitCode).toBe(1);
    expect(findingCodes).toContain("THIRD_PARTY_SCRIPT");
    expect(findingCodes).toContain("THIRD_PARTY_FONT");
    expect(findingCodes).toContain("CREDENTIAL_PATTERN");
    expect(diagnostics).not.toContain(secret);
  });
});
