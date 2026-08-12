import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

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

export const projectRoot = resolve(import.meta.dirname, '..');
loadDotEnv(join(projectRoot, '.env'));

function num(key: string, fallback: number): number {
  const parsed = Number(process.env[key]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const home = homedir();

/**
 * Claude Code honours CLAUDE_CONFIG_DIR over ~/.claude; mirror that so we read
 * the same files it writes. (cswap's paths.py does the same thing.)
 */
const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  ? resolve(process.env.CLAUDE_CONFIG_DIR)
  : join(home, '.claude');

const projectRootsRaw = (process.env.PROJECT_ROOTS ?? '').trim();

export const config = {
  port: num('PORT', 7878),
  /**
   * Default to loopback rather than 0.0.0.0 so a missing .env can't expose this.
   * The literal `tailscale` resolves to the current tailnet IP at startup, which
   * survives the address changing; see resolveBindAddr() in index.ts.
   */
  bindAddr: process.env.BIND_ADDR?.trim() || '127.0.0.1',
  authToken: process.env.AUTH_TOKEN?.trim() || '',
  tmuxSession: process.env.TMUX_SESSION?.trim() || 'claude',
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
