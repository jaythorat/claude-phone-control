/**
 * Claude Code's own session status enum, as written to
 * ~/.claude/sessions/<pid>.json and reported by `claude agents --json`.
 *
 * Observed on Claude Code 2.1.228. This is internal-ish surface: treat `status`
 * as load-bearing and `waitingFor` as a display hint only.
 */
export type SessionStatus = 'busy' | 'idle' | 'waiting' | 'shell';

/** `kind` from the same files. */
export type SessionKind = 'interactive' | 'bg' | 'background' | 'daemon' | 'daemon-worker';

/** A numbered choice scraped from a live TUI dialog. */
export interface DialogOption {
  /** The key to send — usually a digit, as printed on screen. */
  key: string;
  label: string;
  /** Best-effort classification, used only to colour the button. */
  intent: 'allow' | 'deny' | 'neutral';
  /**
   * Present only on multi-select rows, which print a checkbox before the label
   * ("1. [ ] Alpha" / "1. [✔] Alpha"). Its digit *toggles* rather than answers,
   * so the UI must render it as a checkbox and submit separately.
   */
  checked?: boolean;
}

export interface SessionDialog {
  /** The dialog region of the pane, as captured. */
  lines: string[];
  options: DialogOption[];
  /** True when the menu is a checkbox list — see `checked` above. */
  multiSelect?: boolean;
  /**
   * True for the two-column preview layout, where a digit only moves the cursor
   * and `Enter` is what actually answers. Callers must send the Enter.
   */
  requiresEnter?: boolean;
  /**
   * The tab strip a multi-question AskUserQuestion prints above the menu:
   * "←  ☒ Colors  ☐ Animals  ✔ Submit  →". Absent for single-question dialogs.
   * `answered` is the ☒/☐ state, so the phone can show what is still pending.
   */
  tabs?: { label: string; answered: boolean }[];
}

export interface Session {
  pid: number;
  sessionId: string;
  name: string;
  cwd: string;
  kind: SessionKind;
  status: SessionStatus;
  /** Only present when status === 'waiting'. e.g. "permission prompt". */
  waitingFor?: string;
  /** tmux target like "claude:@0.%0". Absent ⇒ we cannot send keys. */
  tmuxPane?: string;
  /** Claude Code version that owns this session. */
  version?: string;
  startedAt?: number;
  statusUpdatedAt?: number;
  /** Background-agent lifecycle state, when kind is background. */
  state?: string;

  /** status === 'waiting' — this session is blocked on the user. */
  needsMe: boolean;
  /** We have a tmux pane, so prompts and keys can be delivered. */
  controllable: boolean;

  /** Tail of the pane, newest last. Populated for waiting sessions. */
  screen?: string[];
  dialog?: SessionDialog;
}

export interface AccountUsageWindow {
  pct: number;
  resetsAt?: string;
  countdown?: string;
  clock?: string;
}

export interface Account {
  number: number;
  email: string;
  alias?: string;
  organizationName?: string;
  active: boolean;
  disabled?: boolean;
  /** 'ok' plus cswap's sentinels: token_expired, relogin_required, etc. */
  usageStatus: string;
  fiveHour?: AccountUsageWindow;
  sevenDay?: AccountUsageWindow;
  spend?: { used: number; limit: number; pct: number; currency: string };
  usageAgeSeconds?: number;
}

export interface Snapshot {
  generatedAt: number;
  sessions: Session[];
  accounts: Account[];
  activeAccountNumber: number | null;
  projectRoots: string[];
  /** Non-fatal problems worth showing on the phone (a source failed, etc.). */
  warnings: string[];
}
