import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { config } from '../config.js';
import type { SessionKind, SessionStatus } from '../types.js';

/**
 * Contents of ~/.claude/sessions/<pid>.json, written live by each Claude Code
 * process. Verified on 2.1.228:
 *
 *   {"pid":44352,"sessionId":"977a…","cwd":"/Users/jay/Developer/maski",
 *    "version":"2.1.227","kind":"interactive","tmux":"claude:@0.%0",
 *    "messagingSocketPath":"/tmp/cc-socks/44352.sock","name":"etx-10",
 *    "status":"busy","updatedAt":…,"statusUpdatedAt":…}
 *
 * `waitingFor` is present *only* while status === 'waiting'. Observed values:
 * "permission prompt" (the fallback for any tool-approval dialog),
 * "input needed", "dialog open", "sandbox request", "worker request".
 */
export interface SessionFile {
  pid: number;
  sessionId?: string;
  cwd?: string;
  version?: string;
  kind?: SessionKind;
  status?: SessionStatus;
  waitingFor?: string;
  tmux?: string;
  messagingSocketPath?: string;
  name?: string;
  startedAt?: number;
  updatedAt?: number;
  statusUpdatedAt?: number;
  jobId?: string;
  state?: string;
}

/** True if the process is alive. Guards against stale files after a crash. */
export function pidAlive(pid: number): boolean {
  try {
    // Signal 0 performs permission/existence checks without delivering a signal.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means it exists but is owned by someone else — still "alive".
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Read every ~/.claude/sessions/*.json, keyed by pid.
 * Sibling `<pid>.<hash>.key` files are ignored.
 */
export async function readSessionFiles(): Promise<Map<number, SessionFile>> {
  const byPid = new Map<number, SessionFile>();

  let entries: string[];
  try {
    entries = await readdir(config.sessionsDir);
  } catch {
    return byPid;
  }

  const jsonFiles = entries.filter((name) => /^\d+\.json$/.test(name));

  await Promise.all(
    jsonFiles.map(async (name) => {
      const pidFromName = Number.parseInt(name, 10);
      try {
        const raw = await readFile(join(config.sessionsDir, name), 'utf8');
        const parsed = JSON.parse(raw) as SessionFile;
        const pid = typeof parsed.pid === 'number' ? parsed.pid : pidFromName;
        byPid.set(pid, { ...parsed, pid });
      } catch {
        // A session file mid-write, or removed under us. Skip silently — the
        // next poll (1.5s away) will pick it up.
      }
    }),
  );

  return byPid;
}
