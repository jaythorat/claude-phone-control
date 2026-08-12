import { run } from '../exec.js';
import type { SessionKind, SessionStatus } from '../types.js';

/**
 * One entry from `claude agents --json`. Its help text says it is intended for
 * scripting and does not require a TTY, which is why we prefer it over `ps`.
 *
 * Verified shape on Claude Code 2.1.228:
 *   {"pid":94124,"cwd":"/Users/jay/Developer/x","kind":"interactive",
 *    "startedAt":1786528464538,"sessionId":"132a…","name":"x-50","status":"busy"}
 * Background entries additionally carry "id" and "state".
 */
export interface AgentEntry {
  pid: number;
  cwd: string;
  kind: SessionKind;
  startedAt?: number;
  sessionId: string;
  name?: string;
  status: SessionStatus;
  id?: string;
  state?: string;
}

const KNOWN_KEYS = new Set([
  'pid',
  'cwd',
  'kind',
  'startedAt',
  'sessionId',
  'name',
  'status',
  'id',
  'state',
]);

const KNOWN_STATUS: readonly SessionStatus[] = ['busy', 'idle', 'waiting', 'shell'];

/** Fields we have not seen before, logged once each so upstream drift is visible. */
const reportedUnknownKeys = new Set<string>();

export interface AgentsResult {
  agents: AgentEntry[];
  warnings: string[];
}

/**
 * Parse defensively: an added field or a new status value must not take the
 * poller down, since this is undocumented output that can change on update.
 */
function coerce(raw: unknown, warnings: string[]): AgentEntry | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;

  const pid = typeof obj.pid === 'number' ? obj.pid : Number(obj.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (typeof obj.sessionId !== 'string' || !obj.sessionId) return null;

  for (const key of Object.keys(obj)) {
    if (!KNOWN_KEYS.has(key) && !reportedUnknownKeys.has(key)) {
      reportedUnknownKeys.add(key);
      console.warn(`[agents] unknown field in \`claude agents --json\`: ${key}`);
    }
  }

  const status = obj.status as SessionStatus;
  if (!KNOWN_STATUS.includes(status)) {
    warnings.push(`Unrecognised session status "${String(obj.status)}" for pid ${pid}`);
  }

  return {
    pid,
    cwd: typeof obj.cwd === 'string' ? obj.cwd : '',
    kind: (typeof obj.kind === 'string' ? obj.kind : 'interactive') as SessionKind,
    startedAt: typeof obj.startedAt === 'number' ? obj.startedAt : undefined,
    sessionId: obj.sessionId,
    name: typeof obj.name === 'string' ? obj.name : undefined,
    status: (KNOWN_STATUS.includes(status) ? status : 'idle') as SessionStatus,
    id: typeof obj.id === 'string' ? obj.id : undefined,
    state: typeof obj.state === 'string' ? obj.state : undefined,
  };
}

export async function listAgents(): Promise<AgentsResult> {
  const warnings: string[] = [];
  const result = await run('claude', ['agents', '--json'], { timeoutMs: 8000 });

  if (result.code !== 0) {
    const detail = result.stderr.trim().split('\n')[0] ?? `exit ${result.code}`;
    return { agents: [], warnings: [`\`claude agents --json\` failed: ${detail}`] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { agents: [], warnings: ['`claude agents --json` returned unparseable output'] };
  }

  if (!Array.isArray(parsed)) {
    return { agents: [], warnings: ['`claude agents --json` did not return an array'] };
  }

  const agents: AgentEntry[] = [];
  for (const entry of parsed) {
    const coerced = coerce(entry, warnings);
    if (coerced) agents.push(coerced);
  }
  return { agents, warnings };
}
