import type { DialogOption, SessionDialog } from './types.js';

/**
 * Claude Code renders its prompts as a box-drawn panel whose choices are a
 * numbered list, with the cursor marked by `❯`:
 *
 *   ╭──────────────────────────────────────────────────────────╮
 *   │ Bash command                                             │
 *   │   rm -rf build                                           │
 *   │ Do you want to proceed?                                  │
 *   │ ❯ 1. Yes                                                 │
 *   │   2. Yes, and don't ask again for rm commands in ...      │
 *   │   3. No, and tell Claude what to do differently (esc)     │
 *   ╰──────────────────────────────────────────────────────────╯
 *
 * AskUserQuestion uses the same numbered shape, so parsing the live menu covers
 * both. We never assume "1 = allow, 2 = deny" — the numbering and wording vary
 * by dialog, and guessing would mean approving the wrong thing.
 *
 * A multi-select AskUserQuestion (`multiSelect: true`) is the same numbered list
 * with a checkbox after the number, each option's description on its own line,
 * and a tab strip above. Captured verbatim from 2.1.228:
 *
 *   ←  ☐ Colors  ☐ Animals  ✔ Submit  →
 *
 *   Which colors do you want?
 *
 *   ❯ 1. [ ] Red
 *     Option Red
 *     2. [✔] Green
 *     Option Green
 *     3. [ ] Blue
 *     Option Blue
 *     4. [ ] Type something
 *        Submit
 *   ─────────────────────────────────────
 *     5. Chat about this
 *
 *   Enter to select · Tab/Arrow keys to navigate · Esc to cancel
 *
 * Here a digit *toggles* its checkbox and leaves the dialog open — it does not
 * answer. That is why the phone could not use these prompts at all before: one
 * tap could never do more than tick a box, and nothing submitted. Answering
 * means toggling each wanted row, then walking `Right` to the review tab and
 * choosing "Submit answers" there.
 */

/** Box-drawing and selection glyphs to strip when reading a label. */
const BORDER_CHARS = /[│┃|╭╮╯╰─━┌┐└┘├┤┬┴┼]/g;
const CURSOR_CHARS = /[❯▶►>]/;

/** A menu row: optional cursor, a number, then `.` or `)`, then the label. */
const OPTION_RE = /^\s*([❯▶►>]?)\s*(\d{1,2})[.)]\s+(\S.*)$/;

/**
 * A checkbox in front of a multi-select label. Claude Code renders `[ ]`/`[✔]`
 * on a UTF-8 terminal; the bracket-less ☐/☒ and the ASCII `[x]` fallback are
 * accepted too so a different terminal profile does not silently turn a
 * multi-select into what looks like an ordinary menu.
 */
const CHECKBOX_RE = /^(?:\[([^\]])\]|([☐☑☒]))\s+(\S.*)$/;

/** The tab strip above a multi-question dialog. */
const TABSTRIP_RE = /^←\s+(.+?)\s+→$/;
const TAB_RE = /^([☐☑☒✔✓])\s+(\S.*)$/;

/** Glyphs that mean "this one is ticked". */
const TICKED = /[✔✓☑☒xX×]/;

interface Row {
  index: number;
  num: number;
  label: string;
  selected: boolean;
  checked?: boolean;
}

/** Split "1. [✔] Green" into its checkbox state and bare label. */
function splitCheckbox(label: string): { checked?: boolean; text: string } {
  const match = CHECKBOX_RE.exec(label);
  if (!match) return { text: label };
  const mark = (match[1] ?? match[2] ?? '').trim();
  return { checked: mark !== '' && TICKED.test(mark), text: (match[3] ?? '').trim() };
}

/**
 * Read the "←  ☒ Colors  ☐ Animals  ✔ Submit  →" strip, dropping the trailing
 * Submit entry so the result counts questions and nothing else.
 */
function parseTabs(lines: string[]): { label: string; answered: boolean }[] | undefined {
  for (const line of lines) {
    const strip = TABSTRIP_RE.exec(line.trim());
    if (!strip) continue;

    const tabs = (strip[1] ?? '')
      .split(/\s{2,}/)
      .map((segment) => TAB_RE.exec(segment.trim()))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => ({
        label: (match[2] ?? '').trim(),
        answered: TICKED.test(match[1] ?? ''),
      }));

    const questions = tabs.filter((tab) => tab.label.toLowerCase() !== 'submit');
    if (questions.length > 0) return questions;
  }
  return undefined;
}

/**
 * Walk up from `lastIdx` collecting numbered rows.
 *
 * `allowGaps` permits a single non-numbered content line between rows, which is
 * what a multi-select menu puts there (each option's description, plus the
 * unnumbered "Submit"/"Next" row). It is deliberately opt-in: applied to an
 * ordinary pane it would happily swallow prose above a menu.
 */
function collectRows(screen: string[], lastIdx: number, allowGaps: boolean): Row[] {
  const rows: Row[] = [];
  let gap = 0;

  for (let i = lastIdx; i >= 0; i -= 1) {
    const stripped = stripBorders(screen[i] ?? '');
    const match = OPTION_RE.exec(stripped);
    if (match) {
      gap = 0;
      const { checked, text } = splitCheckbox((match[3] ?? '').trim());
      rows.unshift({
        index: i,
        num: Number.parseInt(match[2] ?? '0', 10),
        label: text,
        selected: CURSOR_CHARS.test(match[1] ?? ''),
        checked,
      });
      continue;
    }
    // Allow a blank/continuation line inside the menu, but stop at real content.
    if (stripped === '') continue;
    if (allowGaps && rows.length > 0 && gap === 0) {
      gap += 1;
      continue;
    }
    break;
  }
  return rows;
}

/** A menu must start at 1 and count up; anything else is prose that merely
 * looks like a list (a numbered plan, for example). */
function isWellFormed(rows: Row[]): boolean {
  return rows.length >= 2 && rows.every((row, i) => row.num === i + 1);
}

function checkboxCount(rows: Row[]): number {
  return rows.filter((row) => row.checked !== undefined).length;
}

/**
 * The key-hint footer Claude Code renders under a dialog. Observed verbatim on
 * 2.1.228: "Esc to cancel · Tab to amend · ctrl+e to explain".
 */
const HINT_FOOTER_RE = /\b(esc|tab|ctrl\+|shift\+|enter)\b/i;

/**
 * Affordances printed below the menu that are chrome rather than content. In
 * the preview layout "Chat about this" sits under the separator without a
 * number, where in the plain layout it is just another numbered row.
 */
const CHROME_BELOW_MENU_RE = /^(chat about this|notes:)/i;

function stripBorders(line: string): string {
  return line.replace(BORDER_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Classify a choice so the UI can colour it.
 *
 * The *leading* token decides, because Claude Code's options begin with the
 * verdict ("Yes…", "No, and tell Claude…"). Scanning the whole string instead
 * gets this dangerously wrong: "Yes, and don't ask again for rm commands"
 * contains "don't" and would be painted as a deny button.
 */
export function classifyOption(label: string): DialogOption['intent'] {
  const text = label.toLowerCase().trim();

  if (/^(no\b|don'?t\b|do not\b|cancel|reject|deny|abort|stop\b|skip\b)/.test(text)) {
    return 'deny';
  }
  if (/^(yes\b|allow|approve|proceed|accept|continue|ok\b|run\b)/.test(text)) {
    return 'allow';
  }

  // Fall back to a whole-string scan for phrasings that lead with something
  // else, but keep the deny check first so an ambiguous label reads as the
  // cautious option rather than the permissive one.
  if (/\b(no|cancel|reject|deny|abort)\b/.test(text)) return 'deny';
  if (/\b(yes|allow|approve|proceed|accept)\b/.test(text)) return 'allow';
  return 'neutral';
}

/** True if a line carries no content — only whitespace and box drawing. */
function isStructuralOnly(line: string): boolean {
  return line.replace(BORDER_CHARS, '').trim() === '';
}

/**
 * Find the trailing numbered menu in a pane capture and return it with the
 * surrounding context lines.
 *
 * Returns null when no menu is visible — which is the common case even for a
 * waiting session if the dialog has scrolled or is rendered unusually. Callers
 * should fall back to showing `screen` and letting the user send raw keys.
 */
/**
 * Vertical edges of a side panel. Only the left-hand glyphs matter: we are
 * looking for the column where a panel *starts*.
 */
const PANEL_EDGE_CHARS = '┌│└├┏┃┗╔║╚╭╰';

/** A panel has to be well right of the option numbers, and several rows tall. */
const MIN_PANEL_COLUMN = 8;
const MIN_PANEL_HEIGHT = 3;

/**
 * Find the column a right-hand preview panel starts at, if there is one.
 *
 * An `AskUserQuestion` whose options carry previews renders two columns — the
 * options on the left, the highlighted option's preview boxed on the right —
 * with both sharing every line:
 *
 *   ❯ 1. Alpha                        ┌────────────────┐
 *     2. Beta                         │ Alpha          │
 *     3. Gamma                        │                │
 *     4. Delta                        │ Line one       │
 *                                     │ Line two       │
 *                                     └────────────────┘
 *                                     Notes: press n to add notes
 *
 * Parsed as-is, the panel text lands inside the option labels and the rows
 * below the menu look like content, so the whole dialog is rejected — which is
 * why a preview question showed up on the phone as an unparsed screen.
 */
interface Panel {
  column: number;
  /** Inclusive row range of the panel's own border — the live one only. */
  first: number;
  last: number;
}

/**
 * Locate the panel: its column, and the *last* unbroken run of border rows at
 * that column. The run matters. A pane capture is 200 lines of scrollback, so
 * an earlier answered question often still shows its own panel; bounding from
 * the first border row to the last would span both and treat everything in
 * between as part of the preview.
 */
function findPanel(screen: string[]): Panel | null {
  const counts = new Map<number, number>();
  for (const line of screen) {
    for (let col = MIN_PANEL_COLUMN; col < line.length; col += 1) {
      if (!PANEL_EDGE_CHARS.includes(line[col] ?? '')) continue;
      // A panel has content inside it. Without this the *right* border of an
      // ordinary box-drawn dialog would qualify, and slicing there would set
      // the preview flag on a dialog that answers on the digit alone.
      if (line.slice(col + 1).trim() === '') continue;
      counts.set(col, (counts.get(col) ?? 0) + 1);
    }
  }

  let column: number | null = null;
  for (const [col, height] of counts) {
    if (height >= MIN_PANEL_HEIGHT && (column === null || col < column)) column = col;
  }
  if (column === null) return null;

  let first = -1;
  let last = -2;
  for (let i = 0; i < screen.length; i += 1) {
    // A line shorter than the column has no character there. Defaulting that to
    // '' would match every edge test — String.includes('') is always true — and
    // stretch the run across the blank lines separating unrelated panels.
    const glyph = screen[i]?.[column];
    if (!glyph || !PANEL_EDGE_CHARS.includes(glyph)) continue;
    if (i - 1 !== last) first = i;
    last = i;
  }
  if (first === -1) return null;
  return { column, first, last };
}

/**
 * Slice the panel off the lines it actually covers.
 *
 * Two conditions, both learned the hard way. Only rows inside the panel's own
 * span are touched, or prose from the scrollback above gets chopped at the
 * column. And within those rows the cut only happens where the left column has
 * genuinely ended — the run of padding spaces before the border says so —
 * because a question or a separator rule may simply run past that column.
 */
function cutPanel(screen: string[], panel: Panel): string[] {
  return screen.map((line, index) => {
    if (index < panel.first || index > panel.last) return line;
    if (line.length <= panel.column) return line;
    const left = line.slice(0, panel.column);
    if (!/\s$/.test(left)) return line;
    return left.replace(/\s+$/, '');
  });
}

/** The panel's own text, for showing the preview alongside the options. */
function panelText(screen: string[], panel: Panel): string[] {
  return screen
    .slice(panel.first, panel.last + 1)
    .map((line) => stripBorders(line.slice(panel.column)))
    .filter((line) => line !== '' && !CHROME_BELOW_MENU_RE.test(line));
}

export function parseDialog(screen: string[]): SessionDialog | null {
  // Slice off a side panel before anything else. Parsing such a screen as one
  // column does not fail cleanly — it half-works, gluing panel text onto the
  // labels ("Beta Alpha") while leaving the dialog looking answerable by a
  // digit that in fact only moves the cursor. Better to rule it out up front.
  const panel = findPanel(screen);
  const parsed = panel === null ? null : parseMenu(cutPanel(screen, panel));

  // No panel, or nothing recognisable to its left (an indented box, say) — read
  // the screen as the single column it is.
  if (panel === null || !parsed) return parseMenu(screen);

  const preview = panelText(screen, panel);

  return {
    ...parsed,
    // Verified on 2.1.228: in this layout a digit only *moves* the cursor and
    // updates the panel. Enter is what answers. A tap that sends the digit
    // alone leaves the question open, which is exactly what happened on the
    // phone before this.
    requiresEnter: true,
    ...(preview.length > 0
      ? { lines: [...parsed.lines, '', '— preview (highlighted option) —', ...preview] }
      : {}),
  };
}

function parseMenu(screen: string[]): SessionDialog | null {
  if (screen.length === 0) return null;

  // Walk up from the bottom to find the last contiguous run of numbered rows.
  let lastIdx = -1;
  for (let i = screen.length - 1; i >= 0; i -= 1) {
    if (OPTION_RE.test(stripBorders(screen[i] ?? ''))) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return null;

  // An open dialog is the last thing on screen. Below the menu Claude Code
  // prints only a closing rule, blanks, and a key-hint footer, e.g.
  //   "Esc to cancel · Tab to amend · ctrl+e to explain"
  // Anything else down there — a spinner, the `❯` input box — means the menu we
  // found is prose that merely looks like one (a numbered plan, say), and
  // sending a digit would type into the prompt box instead of answering.
  for (let i = lastIdx + 1; i < screen.length; i += 1) {
    const line = screen[i] ?? '';
    if (isStructuralOnly(line)) continue;
    if (HINT_FOOTER_RE.test(line)) continue;
    if (CHROME_BELOW_MENU_RE.test(stripBorders(line))) continue;
    return null;
  }

  // Try the lenient walk first, but keep it only if it actually found a
  // checkbox menu. Otherwise fall back to the strict contiguous walk, so an
  // ordinary permission prompt still parses exactly as it always did.
  const lenient = collectRows(screen, lastIdx, true);
  const multiSelect = isWellFormed(lenient) && checkboxCount(lenient) >= 2;
  const rows = multiSelect ? lenient : collectRows(screen, lastIdx, false);

  if (!isWellFormed(rows)) return null;

  const options: DialogOption[] = rows.map((row) => ({
    key: String(row.num),
    label: row.label,
    // A checkbox row is never allow/deny — it toggles. Colouring one red or
    // green would suggest a verdict that tapping it does not deliver.
    intent: multiSelect ? 'neutral' : classifyOption(row.label),
    ...(row.checked === undefined ? {} : { checked: row.checked }),
  }));

  // Include a little context above the menu — the tool name, the command, and
  // the question — so the phone shows what is actually being approved.
  const firstIdx = rows[0]?.index ?? lastIdx;
  const contextStart = Math.max(0, firstIdx - 12);
  const context = screen.slice(contextStart, lastIdx + 1);
  const lines = context.map(stripBorders).filter((line) => line !== '');

  // Read the tab strip from the raw capture: stripBorders collapses runs of
  // spaces, and those runs are the only thing separating one tab from the next.
  const tabs = parseTabs(context);

  return {
    lines,
    options,
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(tabs ? { tabs } : {}),
  };
}

/**
 * The "Submit answers" choice on the review pane that a multi-question dialog
 * ends with:
 *
 *   Review your answers
 *    ● Which colors do you want?
 *      → Red
 *   Ready to submit your answers?
 *   ❯ 1. Submit answers
 *     2. Cancel
 *
 * Both the prose and the label are required. Matching on the label alone would
 * let some unrelated menu with a "Submit…" option masquerade as the review pane,
 * and the caller acts on this by pressing a key.
 */
const REVIEW_PROSE_RE = /ready to submit your answers/i;

export function findSubmitOption(dialog: SessionDialog): DialogOption | null {
  if (dialog.multiSelect) return null;
  if (!dialog.lines.some((line) => REVIEW_PROSE_RE.test(line))) return null;
  return dialog.options.find((o) => /^submit\b/i.test(o.label)) ?? null;
}
