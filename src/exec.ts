import { execFile } from 'node:child_process';

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export class RunError extends Error {
  constructor(
    message: string,
    readonly result: RunResult,
  ) {
    super(message);
    this.name = 'RunError';
  }
}

/**
 * Run a command without a shell. Never interpolate user input into a shell
 * string anywhere in this project — the phone can post arbitrary prompt text,
 * and execFile with an argv array keeps it inert.
 *
 * Non-zero exit is returned rather than thrown so callers can inspect stdout
 * (cswap, for example, emits meaningful JSON alongside a non-zero code).
 */
export async function run(
  file: string,
  args: string[],
  opts: { timeoutMs?: number; cwd?: string; maxBuffer?: number } = {},
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      {
        timeout: opts.timeoutMs ?? 10_000,
        cwd: opts.cwd,
        maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
        encoding: 'utf8',
        // Inherit env so PATH-managed shims (~/.local/bin/cswap) resolve.
        env: process.env,
      },
      (error, stdout, stderr) => {
        const code =
          error && typeof (error as NodeJS.ErrnoException & { code?: number }).code === 'number'
            ? ((error as unknown as { code: number }).code)
            : error
              ? 1
              : 0;
        resolvePromise({ stdout: stdout ?? '', stderr: stderr ?? '', code });
      },
    );
  });
}

/** Same as run(), but throws on non-zero exit. */
export async function runOrThrow(
  file: string,
  args: string[],
  opts: Parameters<typeof run>[2] = {},
): Promise<RunResult> {
  const result = await run(file, args, opts);
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`;
    throw new RunError(`${file} ${args.join(' ')} failed: ${detail}`, result);
  }
  return result;
}
