export type PackageScriptResult = {
  script: string;
  command: string;
  exitCode: number;
  signal: string | null;
  timedOut: boolean;
  outputBytes: number;
  overflowed: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
};

export function packageManagerInvocation(args: string[]): {
  command: string;
  args: string[];
};

export function runPackageScript(
  script: string,
  options?: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxOutputBytes?: number;
  },
): Promise<PackageScriptResult>;
