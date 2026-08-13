import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ensureEnvFile } from './envFile.js';
import { envPath, home, projectRoot as root } from './paths.js';
import { isUsableSessionName } from './tmuxTarget.js';

/**
 * Minimal .env loader — avoids a dependency for six variables.
 * Real environment variables always win over the file.
 */
function loadDotEnv(path: string): void {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export const projectRoot = root;

/**
 * Create .env (with a fresh AUTH_TOKEN) if it is missing, *then* load it. Done
 * here rather than in a setup step so every entry point — `npm start`, the bin
 * script, the LaunchAgent — comes up configured without a manual first run.
 */
export const envSetup = ensureEnvFile();
loadDotEnv(envPath);

function num(key: string, fallback: number): number {
  const parsed = Number(process.env[key]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Any of 0/false/no disables; anything else (including unset) leaves it on. */
function flag(key: string, fallback: boolean): boolean {
  const raw = process.env[key]?.trim().toLowerCase();
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(raw);
}

/**
 * Claude Code honours CLAUDE_CONFIG_DIR over ~/.claude; mirror that so we read
 * the same files it writes. (cswap's paths.py does the same thing.)
 */
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  ? resolve(process.env.CLAUDE_CONFIG_DIR)
  : join(home, '.claude');

const projectRootsRaw = (process.env.PROJECT_ROOTS ?? '').trim();

/**
 * tmux reads a target that matches no session as a window in the current one,
 * so a numeric or space-bearing session name turns every new-window call into
 * "index N in use". Refuse those names here rather than at the tmux boundary.
 */
function sessionName(): string {
  const raw = process.env.TMUX_SESSION?.trim() || 'claude';
  if (isUsableSessionName(raw)) return raw;
  console.warn(
    `[warn] TMUX_SESSION=${JSON.stringify(raw)} is not a usable tmux session name; using "claude".`,
  );
  return 'claude';
}

export const config = {
  port: num('PORT', 7878),
  /**
   * Default to loopback rather than 0.0.0.0 so a missing .env can't expose this.
   * The literal `tailscale` resolves to the current tailnet IP at startup, which
   * survives the address changing; see resolveBindAddr() in bind.ts.
   */
  bindAddr: process.env.BIND_ADDR?.trim() || '127.0.0.1',
  /**
   * How long to wait for the tailnet address to appear before giving up. At
   * login the server usually starts before Tailscale is connected, so failing
   * immediately would mean the dashboard is down until someone notices.
   */
  bindWaitMs: num('BIND_WAIT_MS', 120_000),
  authToken: process.env.AUTH_TOKEN?.trim() || '',
  tmuxSession: sessionName(),
  /** Keep the `cc`/`cpc` links and the LaunchAgent in sync on every start. */
  autoSetup: flag('AUTO_SETUP', true),
  pollIntervalMs: num('POLL_INTERVAL_MS', 1500),
  cswapCacheMs: num('CSWAP_CACHE_MS', 60_000),

  home,
  claudeConfigDir,
  /** Per-PID live session state, including status/waitingFor/tmux pane. */
  sessionsDir: join(claudeConfigDir, 'sessions'),
  publicDir: join(projectRoot, 'public'),

  projectRoots: projectRootsRaw
    ? projectRootsRaw
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => (p.startsWith('~') ? join(home, p.slice(1)) : resolve(p)))
    : [join(home, 'Developer')],
} as const;

export type Config = typeof config;
