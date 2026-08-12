import { EventEmitter } from 'node:events';

import { config } from './config.js';
import { parseDialog } from './dialog.js';
import { listAgents } from './sources/agents.js';
import { getAccounts } from './sources/cswap.js';
import { pidAlive, readSessionFiles, type SessionFile } from './sources/sessionFiles.js';
import { capturePane, isValidTarget } from './sources/tmux.js';
import type { Session, Snapshot } from './types.js';

/** How many pane lines to capture for a session that needs attention. */
const SCREEN_LINES = 60;

function basename(path: string): string {
  const parts = path.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/**
 * Merge `claude agents --json` with the per-PID session files.
 *
 * `claude agents --json` is the authority on which sessions exist; the session
 * files add what it omits — `waitingFor`, the tmux pane, and the version. Any
 * session file whose pid is not in the agents list (or whose process is gone)
 * is treated as stale and dropped.
 */
async function buildSessions(warnings: string[]): Promise<Session[]> {
  const [{ agents, warnings: agentWarnings }, files] = await Promise.all([
    listAgents(),
    readSessionFiles(),
  ]);
  warnings.push(...agentWarnings);

  const sessions: Session[] = agents
    .filter((agent) => pidAlive(agent.pid))
    .map((agent) => {
      const file: SessionFile = files.get(agent.pid) ?? { pid: agent.pid };

      // Prefer the session file for status: it is written by the owning process
      // on every status change, so it is at least as fresh as the agents list
      // and it is the only source for waitingFor.
      const status = file.status ?? agent.status;
      const tmuxPane =
        file.tmux && isValidTarget(file.tmux) ? file.tmux : undefined;

      return {
        pid: agent.pid,
        sessionId: agent.sessionId || file.sessionId || '',
        name: agent.name || file.name || basename(agent.cwd || file.cwd || 'session'),
        cwd: agent.cwd || file.cwd || '',
        kind: agent.kind ?? file.kind ?? 'interactive',
        status,
        waitingFor: status === 'waiting' ? file.waitingFor : undefined,
        tmuxPane,
        version: file.version,
        startedAt: agent.startedAt ?? file.startedAt,
        statusUpdatedAt: file.statusUpdatedAt,
        state: agent.state ?? file.state,
        needsMe: status === 'waiting',
        controllable: tmuxPane !== undefined,
      } satisfies Session;
    });

  // Capture panes only for sessions that need attention. Doing this for every
  // session on every 1.5s tick would mean a tmux fork per session per tick.
  await Promise.all(
    sessions
      .filter((session) => session.needsMe && session.tmuxPane)
      .map(async (session) => {
        try {
          const screen = await capturePane(session.tmuxPane!, SCREEN_LINES);
          session.screen = screen;
          const dialog = parseDialog(screen);
          if (dialog) session.dialog = dialog;
        } catch (error) {
          warnings.push(
            `Could not read pane for ${session.name}: ${(error as Error).message}`,
          );
        }
      }),
  );

  // Attention first, then busy, then the rest; newest first within a group.
  const rank = (session: Session): number =>
    session.needsMe ? 0 : session.status === 'busy' ? 1 : 2;
  sessions.sort(
    (a, b) => rank(a) - rank(b) || (b.startedAt ?? 0) - (a.startedAt ?? 0),
  );

  return sessions;
}

export async function buildSnapshot(): Promise<Snapshot> {
  const warnings: string[] = [];
  const [sessions, accountsResult] = await Promise.all([
    buildSessions(warnings),
    getAccounts().catch((error: Error) => {
      warnings.push(`cswap unavailable: ${error.message}`);
      return { accounts: [], activeAccountNumber: null, warnings: [] };
    }),
  ]);
  warnings.push(...accountsResult.warnings);

  return {
    generatedAt: Date.now(),
    sessions,
    accounts: accountsResult.accounts,
    activeAccountNumber: accountsResult.activeAccountNumber,
    projectRoots: [...config.projectRoots],
    warnings,
  };
}

/**
 * Polls in the background and emits 'snapshot' only when something the UI cares
 * about has changed, so idle phones do not receive 40 identical frames a minute.
 */
export class Poller extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private last: Snapshot | null = null;
  private lastFingerprint = '';
  private running = false;

  get snapshot(): Snapshot | null {
    return this.last;
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), config.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Force an immediate refresh — used right after a mutation. */
  async refresh(): Promise<Snapshot> {
    await this.tick(true);
    return this.last!;
  }

  private async tick(force = false): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const snapshot = await buildSnapshot();
      const fingerprint = fingerprintOf(snapshot);
      this.last = snapshot;
      if (force || fingerprint !== this.lastFingerprint) {
        this.lastFingerprint = fingerprint;
        this.emit('snapshot', snapshot);
      }
    } catch (error) {
      console.error('[poller] tick failed:', (error as Error).message);
    } finally {
      this.running = false;
    }
  }
}

/**
 * Everything that should trigger a push. Deliberately excludes `generatedAt`
 * and usage ages, which change every tick and would defeat the comparison.
 */
function fingerprintOf(snapshot: Snapshot): string {
  const sessions = snapshot.sessions
    .map((s) =>
      [
        s.pid,
        s.status,
        s.waitingFor ?? '',
        s.name,
        s.cwd,
        s.controllable ? '1' : '0',
        s.dialog ? s.dialog.options.map((o) => o.key + o.label).join('|') : '',
        s.screen ? s.screen.slice(-6).join('\n') : '',
      ].join(''),
    )
    .join('');

  const accounts = snapshot.accounts
    .map((a) =>
      [a.number, a.active ? '1' : '0', a.usageStatus, a.fiveHour?.pct ?? '', a.sevenDay?.pct ?? '']
        .join(''),
    )
    .join('');

  return `${sessions}${accounts}${snapshot.warnings.join('|')}`;
}
