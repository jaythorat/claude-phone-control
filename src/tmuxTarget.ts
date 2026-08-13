/**
 * Spelling tmux targets unambiguously.
 *
 * `tmux new-window -t claude` looks safe and is not. tmux resolves a session
 * name by exact match, then prefix, then fnmatch; if nothing matches it re-reads
 * the string as a *window* in the current session, where a numeric value is a
 * window index — so a stray or numeric session name produces
 * "create window failed: index 1 in use" instead of a new window, and a name
 * like `claude` can silently land in a session called `claude-work`.
 *
 * The `=` prefix restricts matching to the exact name; the trailing colon says
 * "this is a session, pick the window yourself". bin/cc does the same thing.
 */

const SESSION_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Names tmux (and we) can address without ambiguity. */
export function isUsableSessionName(name: string): boolean {
  return SESSION_NAME.test(name);
}

/** Target for session-level commands: has-session, attach-session. */
export function sessionTarget(session: string): string {
  return `=${session}`;
}

/** Target for new-window: the session, with the index left to tmux. */
export function windowTarget(session: string): string {
  return `=${session}:`;
}
