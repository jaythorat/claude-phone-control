import { config } from '../config.js';
import { run } from '../exec.js';
import type { Account, AccountUsageWindow } from '../types.js';

/**
 * cswap (claude-swap) integration.
 *
 * Rules established by reading its CLI:
 *  - NEVER invoke bare `cswap` — with no subcommand it launches a Textual TUI
 *    and would hang us forever.
 *  - `--json` is accepted only on `list`, `status` and `switch`.
 *  - Human-readable notices go to stderr, so stdout is clean JSON.
 *  - Output carries `schemaVersion: 1` and is additive, so unknown fields are
 *    safe to ignore.
 *  - Errors arrive as {"schemaVersion":1,"error":{"type":…,"message":…}}.
 *
 * `list` hits the OAuth usage API and writes a usage cache, so we memoise it.
 */

const CSWAP = process.env.CSWAP_BIN?.trim() || 'cswap';

interface CswapError {
  type?: string;
  message?: string;
}

function parseJson(stdout: string): { data?: Record<string, unknown>; error?: string } {
  const trimmed = stdout.trim();
  if (!trimmed) return { error: 'cswap produced no output' };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const err = parsed.error as CswapError | undefined;
    if (err) return { error: err.message || err.type || 'cswap reported an error' };
    return { data: parsed };
  } catch {
    return { error: 'cswap returned unparseable JSON' };
  }
}

function toWindow(raw: unknown): AccountUsageWindow | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pct !== 'number') return undefined;
  return {
    pct: obj.pct,
    resetsAt: typeof obj.resetsAt === 'string' ? obj.resetsAt : undefined,
    countdown: typeof obj.countdown === 'string' ? obj.countdown : undefined,
    clock: typeof obj.clock === 'string' ? obj.clock : undefined,
  };
}

function toAccount(raw: unknown): Account | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const number = typeof obj.number === 'number' ? obj.number : Number(obj.number);
  if (!Number.isInteger(number)) return null;

  const usage = (obj.usage ?? {}) as Record<string, unknown>;
  const spendRaw = usage.spend as Record<string, unknown> | undefined;

  return {
    number,
    email: typeof obj.email === 'string' ? obj.email : `slot ${number}`,
    alias: typeof obj.alias === 'string' ? obj.alias : undefined,
    organizationName:
      typeof obj.organizationName === 'string' ? obj.organizationName : undefined,
    active: obj.active === true,
    disabled: obj.disabled === true,
    usageStatus: typeof obj.usageStatus === 'string' ? obj.usageStatus : 'unknown',
    fiveHour: toWindow(usage.fiveHour),
    sevenDay: toWindow(usage.sevenDay),
    spend:
      spendRaw && typeof spendRaw.used === 'number' && typeof spendRaw.limit === 'number'
        ? {
            used: spendRaw.used,
            limit: spendRaw.limit,
            pct: typeof spendRaw.pct === 'number' ? spendRaw.pct : 0,
            currency: typeof spendRaw.currency === 'string' ? spendRaw.currency : 'USD',
          }
        : undefined,
    usageAgeSeconds:
      typeof obj.usageAgeSeconds === 'number' ? obj.usageAgeSeconds : undefined,
  };
}

export interface AccountsResult {
  accounts: Account[];
  activeAccountNumber: number | null;
  warnings: string[];
}

let cache: { at: number; value: AccountsResult } | null = null;
let inFlight: Promise<AccountsResult> | null = null;

async function fetchAccounts(): Promise<AccountsResult> {
  const result = await run(CSWAP, ['list', '--json'], { timeoutMs: 20_000 });
  const { data, error } = parseJson(result.stdout);

  if (error || !data) {
    const detail = error ?? result.stderr.trim().split('\n')[0] ?? `exit ${result.code}`;
    return { accounts: [], activeAccountNumber: null, warnings: [`cswap: ${detail}`] };
  }

  const rawAccounts = Array.isArray(data.accounts) ? data.accounts : [];
  const accounts: Account[] = [];
  for (const entry of rawAccounts) {
    const account = toAccount(entry);
    if (account) accounts.push(account);
  }
  accounts.sort((a, b) => a.number - b.number);

  const warnings: string[] = [];
  for (const account of accounts) {
    // Surface the sentinels that mean "this account will not actually work".
    if (
      ['token_expired', 'relogin_required', 'no_credentials', 'keychain_unavailable'].includes(
        account.usageStatus,
      )
    ) {
      warnings.push(`Account ${account.number} (${account.email}): ${account.usageStatus}`);
    }
  }

  return {
    accounts,
    activeAccountNumber:
      typeof data.activeAccountNumber === 'number' ? data.activeAccountNumber : null,
    warnings,
  };
}

/** Cached account list. Concurrent callers share one in-flight request. */
export async function getAccounts(force = false): Promise<AccountsResult> {
  const now = Date.now();
  if (!force && cache && now - cache.at < config.cswapCacheMs) return cache.value;
  if (inFlight) return inFlight;

  inFlight = fetchAccounts()
    .then((value) => {
      // Keep a previous good list if this refresh failed, so a transient API
      // hiccup does not blank the accounts card on the phone.
      if (value.accounts.length === 0 && cache) {
        const merged = { ...cache.value, warnings: value.warnings };
        cache = { at: now, value: merged };
        return merged;
      }
      cache = { at: now, value };
      return value;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

export interface SwitchResult {
  ok: boolean
  message: string;
  activeAccountNumber: number | null;
}

/**
 * Switch the active account. `target` is a slot number, email, or alias —
 * cswap accepts all three anywhere it takes NUM|EMAIL|ALIAS.
 *
 * Note for callers: this changes the credential that *new* sessions pick up.
 * Already-running sessions hold their loaded credentials and are unaffected.
 */
export async function switchAccount(target: string): Promise<SwitchResult> {
  const result = await run(CSWAP, ['switch', target, '--json'], { timeoutMs: 60_000 });
  const { data, error } = parseJson(result.stdout);

  // Invalidate regardless — even a partial switch changes what `list` reports.
  cache = null;

  if (error || !data) {
    const detail = error ?? result.stderr.trim().split('\n')[0] ?? `exit ${result.code}`;
    return { ok: false, message: detail, activeAccountNumber: null };
  }

  const active = data.active as Record<string, unknown> | undefined;
  const activeNumber =
    typeof data.activeAccountNumber === 'number'
      ? data.activeAccountNumber
      : typeof active?.number === 'number'
        ? (active.number as number)
        : null;
  const email = typeof active?.email === 'string' ? (active.email as string) : target;

  return {
    ok: result.code === 0,
    message:
      result.code === 0
        ? `Switched to ${email}`
        : `cswap switch exited ${result.code}`,
    activeAccountNumber: activeNumber,
  };
}

export async function cswapAvailable(): Promise<boolean> {
  const result = await run(CSWAP, ['--version'], { timeoutMs: 8000 });
  return result.code === 0;
}
