import { defineConfig } from "@playwright/test";

declare const process: {
  readonly env: Readonly<Record<string, string | undefined>>;
};

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`Missing required browser harness environment variable: ${name}`);
  }
  return value;
}

const baseUrl = new URL(requiredEnvironment("MAVEN_BROWSER_BASE_URL"));
if (
  baseUrl.protocol !== "http:" ||
  !new Set(["127.0.0.1", "localhost", "::1", "[::1]"]).has(baseUrl.hostname) ||
  baseUrl.port.length === 0 ||
  baseUrl.pathname !== "/" ||
  baseUrl.search.length > 0 ||
  baseUrl.hash.length > 0 ||
  baseUrl.username.length > 0 ||
  baseUrl.password.length > 0
) {
  throw new Error("MAVEN_BROWSER_BASE_URL must be an HTTP loopback origin with a port");
}

const bootstrapSecret = requiredEnvironment("MAVEN_BROWSER_BOOTSTRAP_SECRET");
if (!/^[A-Za-z0-9_-]{43}$/u.test(bootstrapSecret)) {
  throw new Error("MAVEN_BROWSER_BOOTSTRAP_SECRET has an invalid local format");
}

const outputDir = requiredEnvironment("PLAYWRIGHT_OUTPUT_DIR");
const absoluteOutputPath =
  outputDir.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(outputDir) || outputDir.startsWith("\\\\");
const stateOutputPath =
  /(?:^|[\\/])\.state[\\/]browser-runs[\\/][^\\/]+[\\/]reports[\\/]playwright-output$/u.test(
    outputDir,
  );
if (!absoluteOutputPath || !stateOutputPath) {
  throw new Error("PLAYWRIGHT_OUTPUT_DIR must be inside a browser run under .state");
}

export default defineConfig({
  testDir: ".",
  outputDir,
  fullyParallel: false,
  forbidOnly: true,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    {
      name: "firefox",
      use: { browserName: "firefox" },
      grepInvert: /\[Chromium only\]/u,
    },
    {
      name: "webkit",
      use: { browserName: "webkit" },
      grepInvert: /\[Chromium only\]/u,
    },
  ],
  use: {
    baseURL: baseUrl.origin,
    headless: true,
    actionTimeout: 5_000,
    navigationTimeout: 10_000,
    screenshot: "off",
    video: "off",
    trace: "off",
  },
});
