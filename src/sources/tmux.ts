import { config } from '../config.js';
import { run, runOrThrow } from '../exec.js';
import { sessionTarget, windowTarget } from '../tmuxTarget.js';

const TMUX = process.env.TMUX_BIN?.trim() || 'tmux';

/** Delay between sending prompt text and sending the carriage return. */
const ENTER_DELAY_MS = 300;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * A tmux target must look like "session:@window.%pane" (what Claude Code writes
 * to its session file) or a plain "session:window.pane". Validate before use so
 * a malformed value from disk can never turn into an argument we did not intend.
 */
const TARGET_RE = /^[\w.-]+:@?\d+\.%?\d+$/;

export function isValidTarget(target: string): boolean {
  return TARGET_RE.test(target);
}

function assertTarget(target: string): void {
  if (!isValidTarget(target)) {
    throw new Error(`Refusing to use malformed tmux target: ${JSON.stringify(target)}`);
  }
}

/** True if a pane with this target currently exists. */
export async function paneExists(target: string): Promise<boolean> {
  if (!isValidTarget(target)) return false;
  const result = await run(TMUX, ['display-message', '-p', '-t', target, '#{pane_id}'], {
    timeoutMs: 3000,
  });
  return result.code === 0 && result.stdout.trim().length > 0;
}

/**
 * Read the tail of a pane. `lines` counts back from the bottom of the
 * scrollback. Trailing blank lines are trimmed; interior ones are kept so the
 * dialog parser sees real structure.
 */
export async function capturePane(target: string, lines = 60): Promise<string[]> {
  assertTarget(target);
  const result = await run(
    TMUX,
    ['capture-pane', '-p', '-t', target, '-S', `-${Math.max(1, lines)}`],
    { timeoutMs: 5000 },
  );
  if (result.code !== 0) return [];

  const all = result.stdout.split('\n');
  let end = all.length;
  while (end > 0 && (all[end - 1] ?? '').trim() === '') end -= 1;
  return all.slice(0, end).map((line) => line.replace(/\s+$/, ''));
}

/**
 * Type text into a pane and submit it.
 *
 * Two rules learned the hard way with Claude Code's TUI:
 *   1. `Enter` passed as a trailing argument to the same send-keys call that
 *      carries the text silently fails — the text lands in the input box and is
 *      never submitted. It must be a separate call.
 *   2. A short delay between the two matters for long prompts, or submission
 *      races the TUI's paste handling.
 * `-l` sends the text literally so tmux does not interpret key names inside it.
 */
export async function sendPrompt(target: string, text: string): Promise<void> {
  assertTarget(target);
  const normalised = text.replace(/\r\n/g, '\n').replace(/\n/g, ' ').trim();
  if (!normalised) throw new Error('Prompt is empty');

  await runOrThrow(TMUX, ['send-keys', '-t', target, '-l', normalised], { timeoutMs: 5000 });
  await sleep(ENTER_DELAY_MS);
  await submit(target);
}

/** Send a bare carriage return. Falls back to the raw hex CR if Enter is ignored. */
export async function submit(target: string): Promise<void> {
  assertTarget(target);
  const viaEnter = await run(TMUX, ['send-keys', '-t', target, 'Enter'], { timeoutMs: 5000 });
  if (viaEnter.code === 0) return;
  await runOrThrow(TMUX, ['send-keys', '-t', target, '-H', '0d'], { timeoutMs: 5000 });
}

/**
 * Keys we are willing to forward from the phone. Deliberately a strict
 * allowlist: everything else is rejected rather than passed to tmux, so the
 * remote surface cannot synthesise arbitrary key sequences.
 */
const ALLOWED_KEYS = new Set([
  '1', '2', '3', '4', '5', '6', '7', '8', '9',
  'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BSpace', 'C-c',
  'y', 'n',
]);

export function isAllowedKey(key: string): boolean {
  return ALLOWED_KEYS.has(key);
}

export async function sendKey(target: string, key: string): Promise<void> {
  assertTarget(target);
  if (!isAllowedKey(key)) throw new Error(`Key not allowed: ${JSON.stringify(key)}`);
  if (key === 'Enter') {
    await submit(target);
    return;
  }
  await runOrThrow(TMUX, ['send-keys', '-t', target, key], { timeoutMs: 5000 });
}

/** Ensure the container tmux session exists (detached if we have to create it). */
export async function ensureSession(): Promise<void> {
  const has = await run(TMUX, ['has-session', '-t', sessionTarget(config.tmuxSession)], {
    timeoutMs: 3000,
  });
  if (has.code === 0) return;
  const created = await run(TMUX, ['new-session', '-d', '-s', config.tmuxSession], {
    timeoutMs: 5000,
  });
  if (created.code === 0) return;
  // Lost a race with `cc` (or another request): fine, as long as it exists now.
  const again = await run(TMUX, ['has-session', '-t', sessionTarget(config.tmuxSession)], {
    timeoutMs: 3000,
  });
  if (again.code !== 0) {
    throw new Error(
      `Could not create tmux session ${config.tmuxSession}: ${created.stderr.trim() || `exit ${created.code}`}`,
    );
  }
}

/**
 * Open a new window running `claude` in `cwd`. Returns the new window id.
 * Claude Code records its own pane in ~/.claude/sessions/<pid>.json on startup,
 * so the poller picks the session up without us wiring anything through.
 *
 * `-d` is essential: without it tmux makes the new window current for every
 * attached client, so starting a session from the phone would yank whatever
 * the person at the Mac was looking at over to the new one.
 */
export async function newClaudeWindow(cwd: string, windowName: string): Promise<string> {
  await ensureSession();
  const result = await runOrThrow(
    TMUX,
    [
      'new-window',
      '-d',
      '-t',
      windowTarget(config.tmuxSession),
      '-c',
      cwd,
      '-n',
      windowName.slice(0, 40),
      '-P',
      '-F',
      '#{window_id}',
      'claude',
    ],
    { timeoutMs: 8000 },
  );
  return result.stdout.trim();
}

export async function tmuxAvailable(): Promise<boolean> {
  const result = await run(TMUX, ['-V'], { timeoutMs: 3000 });
  return result.code === 0;
}
