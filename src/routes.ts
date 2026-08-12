import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { config } from './config.js';
import { findSubmitOption, parseDialog } from './dialog.js';
import type { Poller } from './poller.js';
import { getAccounts, switchAccount } from './sources/cswap.js';
import {
  capturePane,
  isAllowedKey,
  newClaudeWindow,
  paneExists,
  sendKey,
  sendPrompt,
} from './sources/tmux.js';
import type { Session } from './types.js';

export interface RouteContext {
  poller: Poller;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function findSession(poller: Poller, pid: number): Session {
  const snapshot = poller.snapshot;
  const session = snapshot?.sessions.find((s) => s.pid === pid);
  if (!session) throw new HttpError(404, `No live session with pid ${pid}`);
  return session;
}

function requireControllable(session: Session): string {
  if (!session.tmuxPane) {
    throw new HttpError(
      409,
      `Session "${session.name}" is not running under tmux, so it cannot be controlled remotely. ` +
        `Start sessions with the \`cc\` wrapper to make them controllable.`,
    );
  }
  return session.tmuxPane;
}

/** Resolve a requested directory and confirm it sits under an allowed root. */
async function resolveProjectDir(input: string): Promise<string> {
  const expanded = input.startsWith('~') ? join(config.home, input.slice(1)) : input;
  const target = resolve(expanded);

  const allowed = config.projectRoots.some(
    (root) => target === root || target.startsWith(`${root}/`),
  );
  if (!allowed) {
    throw new HttpError(
      403,
      `Directory is outside the configured PROJECT_ROOTS (${config.projectRoots.join(', ')})`,
    );
  }

  let info;
  try {
    info = await stat(target);
  } catch {
    throw new HttpError(404, `Directory does not exist: ${target}`);
  }
  if (!info.isDirectory()) throw new HttpError(400, `Not a directory: ${target}`);
  return target;
}

export interface JsonResponse {
  status: number;
  body: unknown;
}

type Handler = (
  params: Record<string, string>,
  body: Record<string, unknown>,
  ctx: RouteContext,
) => Promise<JsonResponse>;

interface Route {
  method: 'GET' | 'POST';
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

function route(method: 'GET' | 'POST', path: string, handler: Handler): Route {
  const keys: string[] = [];
  const pattern = new RegExp(
    `^${path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
      keys.push(key);
      return '([^/]+)';
    })}$`,
  );
  return { method, pattern, keys, handler };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Let the TUI repaint between keystrokes before we read the pane again. */
const KEY_SETTLE_MS = 180;

/**
 * The free-text row every AskUserQuestion appends. Ticking it opens a text
 * input inside the dialog, which the phone has no way to fill — so we refuse
 * rather than strand the session on a field nobody can type into.
 */
const OTHER_ROW_RE = /^type something/i;

/** Tabs a multi-select dialog can have before we give up looking for Submit. */
const MAX_TAB_STEPS = 8;

/** Re-read the pane and parse whatever dialog is on it right now. */
async function readDialog(pane: string) {
  const screen = await capturePane(pane, 200);
  return parseDialog(screen);
}

function pidParam(params: Record<string, string>): number {
  const pid = Number.parseInt(params.pid ?? '', 10);
  if (!Number.isInteger(pid) || pid <= 0) throw new HttpError(400, 'Invalid pid');
  return pid;
}

export const routes: Route[] = [
  route('GET', '/api/state', async (_p, _b, { poller }) => {
    const snapshot = poller.snapshot ?? (await poller.refresh());
    return { status: 200, body: snapshot };
  }),

  route('GET', '/api/accounts', async () => {
    const accounts = await getAccounts();
    return { status: 200, body: accounts };
  }),

  route('POST', '/api/accounts/refresh', async () => {
    const accounts = await getAccounts(true);
    return { status: 200, body: accounts };
  }),

  route('POST', '/api/accounts/switch', async (_p, body, { poller }) => {
    const raw = body.target;
    const target = typeof raw === 'number' ? String(raw) : String(raw ?? '').trim();
    if (!target) throw new HttpError(400, 'Missing "target" (slot number, email, or alias)');
    // Keep it to the three forms cswap documents; anything else is rejected
    // rather than handed to the CLI.
    if (!/^[\w.@+-]{1,120}$/.test(target)) {
      throw new HttpError(400, 'Target must be a slot number, email, or alias');
    }

    const result = await switchAccount(target);
    if (!result.ok) throw new HttpError(502, result.message);
    await poller.refresh();
    return {
      status: 200,
      body: {
        ...result,
        note: 'Already-running sessions keep the credentials they loaded at startup. Start a new session to use this account.',
      },
    };
  }),

  route('GET', '/api/session/:pid/screen', async (params, _b, { poller }) => {
    const session = findSession(poller, pidParam(params));
    const pane = requireControllable(session);
    const screen = await capturePane(pane, 200);
    return {
      status: 200,
      body: { pid: session.pid, screen, dialog: parseDialog(screen) },
    };
  }),

  route('POST', '/api/session/:pid/prompt', async (params, body, { poller }) => {
    const session = findSession(poller, pidParam(params));
    const pane = requireControllable(session);

    const text = String(body.text ?? '');
    if (!text.trim()) throw new HttpError(400, 'Missing "text"');
    if (text.length > 8000) throw new HttpError(413, 'Prompt too long (8000 char limit)');

    // A prompt typed into an open dialog would answer the dialog instead, which
    // is almost never what was meant.
    if (session.status === 'waiting') {
      throw new HttpError(
        409,
        `Session is waiting on "${session.waitingFor ?? 'a dialog'}". Answer that first.`,
      );
    }
    if (!(await paneExists(pane))) throw new HttpError(410, 'That tmux pane is gone');

    await sendPrompt(pane, text);
    await poller.refresh();
    return { status: 200, body: { ok: true, pid: session.pid, sent: text.length } };
  }),

  route('POST', '/api/session/:pid/key', async (params, body, { poller }) => {
    const session = findSession(poller, pidParam(params));
    const pane = requireControllable(session);

    const key = String(body.key ?? '');
    if (!isAllowedKey(key)) throw new HttpError(400, `Key not allowed: ${key}`);

    // Re-verify immediately before sending. The snapshot can be up to one poll
    // interval stale, and a digit sent into a session that already moved on
    // could land somewhere unintended.
    const fresh = await poller.refresh();
    const current = fresh.sessions.find((s) => s.pid === session.pid);
    if (!current) throw new HttpError(410, 'Session ended');

    // Escape and Ctrl-C are interrupts and are always allowed; a digit is only
    // meaningful as an answer to an open dialog.
    const isInterrupt = key === 'Escape' || key === 'C-c';
    if (!isInterrupt && current.status !== 'waiting') {
      throw new HttpError(
        409,
        `Session is "${current.status}", not waiting for an answer. Nothing was sent.`,
      );
    }

    // If the caller told us which option they saw, refuse when the live menu no
    // longer matches — the dialog changed under them.
    const expected = body.expectLabel;
    if (typeof expected === 'string' && expected && current.dialog) {
      const match = current.dialog.options.find((o) => o.key === key);
      if (match && match.label !== expected) {
        throw new HttpError(
          409,
          `The dialog changed: option ${key} is now "${match.label}". Nothing was sent.`,
        );
      }
    }

    await sendKey(pane, key);

    // In the preview layout a digit only highlights a row — the answer needs a
    // confirming Enter. Sending it here rather than from the client keeps the
    // "one tap answers the question" contract that the rest of the UI relies on.
    const needsEnter = current.dialog?.requiresEnter === true && /^\d$/.test(key);
    if (needsEnter) {
      await sleep(KEY_SETTLE_MS);
      await sendKey(pane, 'Enter');
    }

    await poller.refresh();
    return { status: 200, body: { ok: true, pid: session.pid, key, confirmed: needsEnter } };
  }),

  /**
   * Answer a multi-select AskUserQuestion.
   *
   * The phone sends the digits it wants ticked; we diff that against what the
   * pane actually shows, send only the toggles that change something, then
   * re-read and confirm before submitting. A single digit could never do this
   * on its own — it toggles a box and leaves the dialog open — which is why
   * these prompts were unanswerable from the phone until now.
   *
   * Body: { keys: string[], submit?: boolean, expect?: { key, label }[] }
   */
  route('POST', '/api/session/:pid/multiselect', async (params, body, { poller }) => {
    const session = findSession(poller, pidParam(params));
    const pane = requireControllable(session);

    const rawKeys = Array.isArray(body.keys) ? body.keys : null;
    if (!rawKeys) throw new HttpError(400, 'Missing "keys" (array of option digits)');
    const wanted = new Set(rawKeys.map((k) => String(k)));
    for (const key of wanted) {
      if (!isAllowedKey(key) || !/^\d$/.test(key)) {
        throw new HttpError(400, `Not an option digit: ${key}`);
      }
    }
    const submit = body.submit !== false;

    const fresh = await poller.refresh();
    const current = fresh.sessions.find((s) => s.pid === session.pid);
    if (!current) throw new HttpError(410, 'Session ended');
    if (current.status !== 'waiting') {
      throw new HttpError(
        409,
        `Session is "${current.status}", not waiting for an answer. Nothing was sent.`,
      );
    }
    if (!(await paneExists(pane))) throw new HttpError(410, 'That tmux pane is gone');

    const dialog = await readDialog(pane);
    if (!dialog?.multiSelect) {
      throw new HttpError(409, 'That session is not showing a multi-select question.');
    }

    const boxes = dialog.options.filter((o) => o.checked !== undefined);
    const byKey = new Map(boxes.map((o) => [o.key, o]));

    for (const key of wanted) {
      const option = byKey.get(key);
      if (!option) throw new HttpError(400, `Option ${key} is not a checkbox on this question.`);
      if (OTHER_ROW_RE.test(option.label)) {
        throw new HttpError(
          400,
          `Option ${key} is the free-text row — it opens a text field that cannot be filled from here.`,
        );
      }
    }

    // Refuse if the menu moved under the caller: the digits are positional, so
    // acting on a stale list would tick the wrong answers.
    const expect = Array.isArray(body.expect) ? body.expect : [];
    for (const entry of expect) {
      const item = entry as { key?: unknown; label?: unknown };
      const key = String(item.key ?? '');
      const label = String(item.label ?? '');
      const option = byKey.get(key);
      if (!option || option.label !== label) {
        throw new HttpError(
          409,
          `The question changed: option ${key} is now "${option?.label ?? 'gone'}". Nothing was sent.`,
        );
      }
    }

    const toggles = boxes.filter((o) => o.checked !== wanted.has(o.key));
    for (const option of toggles) {
      await sendKey(pane, option.key);
      await sleep(KEY_SETTLE_MS);
    }

    // Confirm the boxes really landed where asked before anything is submitted.
    const after = await readDialog(pane);
    if (!after?.multiSelect) {
      throw new HttpError(502, 'The question disappeared while answering it. Nothing was submitted.');
    }
    const wrong = after.options
      .filter((o) => o.checked !== undefined && !OTHER_ROW_RE.test(o.label))
      .filter((o) => o.checked !== wanted.has(o.key))
      .map((o) => `${o.key}. ${o.label}`);
    if (wrong.length > 0) {
      throw new HttpError(
        502,
        `Could not set: ${wrong.join(', ')}. Nothing was submitted — the dialog is still open.`,
      );
    }

    const ticked = [...wanted].sort();
    if (!submit) {
      return { status: 200, body: { ok: true, pid: session.pid, ticked, submitted: false } };
    }

    // Walk right along the tab strip to the review pane. Each step is verified
    // by re-reading the pane rather than assuming a fixed number of tabs, since
    // one dialog can carry several questions.
    for (let step = 0; step < MAX_TAB_STEPS; step += 1) {
      const view = await readDialog(pane);
      const submitOption = view ? findSubmitOption(view) : null;
      if (submitOption) {
        await sendKey(pane, submitOption.key);
        await poller.refresh();
        return {
          status: 200,
          body: { ok: true, pid: session.pid, ticked, submitted: true },
        };
      }
      await sendKey(pane, 'Right');
      await sleep(KEY_SETTLE_MS);
    }

    throw new HttpError(
      502,
      'Ticked the boxes but could not find the submit step. The dialog is still open on the Mac.',
    );
  }),

  route('GET', '/api/dirs', async (_p, _b) => {
    // One level under each project root, so the phone can pick a directory
    // without typing a path.
    const groups = await Promise.all(
      config.projectRoots.map(async (root) => {
        try {
          const entries = await readdir(root, { withFileTypes: true });
          return {
            root,
            dirs: entries
              .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
              .map((e) => join(root, e.name))
              .sort(),
          };
        } catch {
          return { root, dirs: [] as string[] };
        }
      }),
    );
    return { status: 200, body: { roots: groups } };
  }),

  route('POST', '/api/session/new', async (_p, body, { poller }) => {
    const cwdInput = String(body.cwd ?? '').trim();
    if (!cwdInput) throw new HttpError(400, 'Missing "cwd"');
    const cwd = await resolveProjectDir(cwdInput);

    const windowName = (cwd.split('/').pop() || 'claude').replace(/[^\w.-]/g, '-');
    const windowId = await newClaudeWindow(cwd, windowName);

    // Claude Code needs a moment to boot and write its session file before the
    // new session shows up in `claude agents --json`.
    await new Promise((r) => setTimeout(r, 1200));
    await poller.refresh();

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    return {
      status: 200,
      body: {
        ok: true,
        cwd,
        windowId,
        // Sending an opening prompt immediately is unreliable — the TUI may
        // still be initialising, and a trust dialog can appear first. The client
        // sends it as a normal prompt once the session reports a usable status.
        pendingPrompt: prompt || null,
      },
    };
  }),
];

export function matchRoute(
  method: string,
  path: string,
): { route: Route; params: Record<string, string> } | null {
  for (const candidate of routes) {
    if (candidate.method !== method) continue;
    const match = candidate.pattern.exec(path);
    if (!match) continue;
    const params: Record<string, string> = {};
    candidate.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1] ?? '');
    });
    return { route: candidate, params };
  }
  return null;
}
