import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

function processGroupTarget(child) {
  return process.platform === "win32" ? child.pid : -child.pid;
}

function terminate(child, signal) {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return;
  try {
    process.kill(processGroupTarget(child), signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // The process already exited.
    }
  }
}

export function packageManagerInvocation(args) {
  const executable = process.env.npm_execpath;
  if (typeof executable === "string" && executable.length > 0) {
    return {
      command: process.execPath,
      args: [executable, ...args],
    };
  }
  return {
    command: "pnpm",
    args,
  };
}

export function runPackageScript(script, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const invocation = packageManagerInvocation(["run", script]);
  const startedAt = Date.now();

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolvePromise({
        script,
        command: `pnpm run ${script}`,
        exitCode: 1,
        signal: null,
        timedOut: false,
        outputBytes: 0,
        overflowed: false,
        durationMs: Date.now() - startedAt,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;
    let overflowed = false;
    let timedOut = false;

    const capture = (chunk, target) => {
      const text = chunk.toString("utf8");
      outputBytes += chunk.byteLength;
      if (outputBytes > maxOutputBytes) {
        if (!overflowed) {
          overflowed = true;
          terminate(child, "SIGTERM");
        }
        return;
      }
      if (target === "stdout") stdout += text;
      else stderr += text;
    };

    child.stdout.on("data", (chunk) => capture(chunk, "stdout"));
    child.stderr.on("data", (chunk) => capture(chunk, "stderr"));
    child.on("error", (error) => {
      stderr += `${stderr.length === 0 ? "" : "\n"}${error.message}`;
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      terminate(child, "SIGTERM");
      setTimeout(() => terminate(child, "SIGKILL"), 5_000).unref();
    }, timeoutMs);
    timeout.unref();

    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      resolvePromise({
        script,
        command: `pnpm run ${script}`,
        exitCode: code ?? 1,
        signal: signal ?? null,
        timedOut,
        outputBytes,
        overflowed,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    });
  });
}
