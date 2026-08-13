import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

import { envExamplePath, envPath } from './paths.js';

/**
 * A missing or token-less .env used to be a manual step (`cp .env.example .env`
 * plus `openssl rand -hex 32`). It is now created on first run instead, because
 * the server is started by launchd at login where there is nobody to read an
 * instruction. Nothing already in the file is ever rewritten — an existing
 * AUTH_TOKEN is left exactly as the phone knows it.
 */

const TOKEN_BYTES = 32;

export function generateToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/** The AUTH_TOKEN= line as it appears in a file, or null if unset/blank. */
function readToken(raw: string): string | null {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('AUTH_TOKEN=')) continue;
    const value = trimmed.slice('AUTH_TOKEN='.length).trim().replace(/^["']|["']$/g, '');
    return value || null;
  }
  return null;
}

export interface EnsureEnvResult {
  created: boolean;
  tokenGenerated: boolean;
  token: string | null;
}

/**
 * Make sure .env exists and carries a usable AUTH_TOKEN. Returns what changed
 * so callers can report it; safe to call on every start.
 */
export function ensureEnvFile(): EnsureEnvResult {
  let raw = '';
  let created = false;

  if (existsSync(envPath)) {
    raw = readFileSync(envPath, 'utf8');
  } else {
    raw = existsSync(envExamplePath) ? readFileSync(envExamplePath, 'utf8') : 'AUTH_TOKEN=\n';
    created = true;
  }

  const existing = readToken(raw);
  let token = existing;
  let tokenGenerated = false;

  if (!existing) {
    token = generateToken();
    tokenGenerated = true;
    raw = /^AUTH_TOKEN=.*$/m.test(raw)
      ? raw.replace(/^AUTH_TOKEN=.*$/m, `AUTH_TOKEN=${token}`)
      : `${raw.replace(/\n*$/, '\n')}AUTH_TOKEN=${token}\n`;
  }

  if (created || tokenGenerated) {
    // 0600 before anyone can read it: this token approves tool calls.
    writeFileSync(envPath, raw, { mode: 0o600 });
  }
  if (existsSync(envPath)) {
    try {
      chmodSync(envPath, 0o600);
    } catch {
      /* not fatal — a wrong mode is worth less than a failed startup */
    }
  }

  return { created, tokenGenerated, token };
}
