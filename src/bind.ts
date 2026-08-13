import { config } from './config.js';
import { run } from './exec.js';

/**
 * Resolving BIND_ADDR=tailscale, with patience.
 *
 * At login the server starts before Tailscale has connected, so the first
 * lookup usually fails. Failing immediately would leave the dashboard down
 * until someone noticed, so we wait for the address to appear instead — but
 * never fall back to a wider interface, since this server can approve tool
 * calls.
 */

const RETRY_MS = 3000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The machine's first IPv4 tailnet address, or null if Tailscale is not up. */
export async function tailnetAddr(): Promise<string | null> {
  const result = await run('tailscale', ['ip', '-4'], { timeoutMs: 5000 });
  if (result.code !== 0) return null;
  const addr = result.stdout.trim().split('\n')[0]?.trim();
  return addr || null;
}

export function needsTailscale(requested = config.bindAddr): boolean {
  return requested === 'tailscale' || requested === 'auto';
}

export async function resolveBindAddr(
  waitMs = config.bindWaitMs,
  onWaiting?: () => void,
): Promise<string> {
  const requested = config.bindAddr;
  if (!needsTailscale(requested)) return requested;

  const deadline = Date.now() + Math.max(0, waitMs);
  let notified = false;

  for (;;) {
    const addr = await tailnetAddr();
    if (addr) return addr;

    if (Date.now() >= deadline) {
      throw new Error(
        'BIND_ADDR is "tailscale" but the tailnet address could not be determined ' +
          `after ${Math.round(Math.max(0, waitMs) / 1000)}s (is Tailscale running? try ` +
          '`tailscale status`).\n' +
          'Refusing to start rather than binding to a wider interface. Set BIND_ADDR ' +
          'to 127.0.0.1 in .env for local-only testing.',
      );
    }
    if (!notified) {
      notified = true;
      onWaiting?.();
    }
    await sleep(RETRY_MS);
  }
}
