/**
 * Dialog-parser regression tests.
 *
 * Case [9] is a verbatim capture from Claude Code 2.1.228 — it is the ground
 * truth for the real dialog shape and the reason several assumptions in the
 * first draft were wrong (no box borders, and a key-hint footer *below* the
 * menu). Keep it verbatim: if a Claude Code update changes the layout, this is
 * the test that should fail.
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyOption, findSubmitOption, parseDialog } from '../src/dialog.js';

test('real Claude Code 2.1.228 Bash permission dialog', () => {
  const screen = [
    '',
    '─'.repeat(158),
    ' Bash command',
    '',
    '   ssh -V',
    '   Check SSH version',
    '',
    ' Permission rule Bash(ssh *) requires confirmation for this command.',
    ' /permissions to update rules',
    '',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel · Tab to amend · ctrl+e to explain',
  ];

  const dialog = parseDialog(screen);
  assert.ok(dialog, 'should parse');
  assert.equal(dialog.options.length, 2);
  assert.deepEqual(
    dialog.options.map((o) => [o.key, o.label, o.intent]),
    [
      ['1', 'Yes', 'allow'],
      ['2', 'No', 'deny'],
    ],
  );
  // The phone must show what is actually being approved.
  assert.ok(dialog.lines.some((l) => l.includes('ssh -V')));
  assert.ok(dialog.lines.some((l) => l.includes('Permission rule')));
  assert.ok(dialog.lines.some((l) => l.includes('Do you want to proceed?')));
});

test('box-drawn 3-option prompt with a "don\'t ask again" choice', () => {
  const dialog = parseDialog([
    '  ⏺ I will remove the stale build directory.',
    '',
    '╭────────────────────────────────────────────────╮',
    '│ Bash command                                   │',
    '│   rm -rf build                                 │',
    '│ Do you want to proceed?                        │',
    '│ ❯ 1. Yes                                       │',
    "│   2. Yes, and don't ask again for rm commands   │",
    '│   3. No, and tell Claude what to do differently │',
    '╰────────────────────────────────────────────────╯',
  ]);

  assert.ok(dialog);
  assert.equal(dialog.options.length, 3);
  // The critical one: this reads as "don't" but it is an APPROVE choice.
  assert.equal(dialog.options[1]?.intent, 'allow');
  assert.equal(dialog.options[2]?.intent, 'deny');
});

test('AskUserQuestion choices parse as neutral, not allow/deny', () => {
  const dialog = parseDialog([
    ' Which database should we use?',
    ' ❯ 1. Postgres',
    '   2. SQLite',
    '   3. MySQL',
  ]);

  assert.ok(dialog);
  assert.equal(dialog.options.length, 3);
  assert.ok(dialog.options.every((o) => o.intent === 'neutral'));
});

test('a numbered plan with the input box below it is not a dialog', () => {
  // Sending a digit here would type "1" into the prompt box.
  const dialog = parseDialog([
    'Here is the plan:',
    '  1. Read the config file',
    '  2. Patch the handler',
    '  3. Run the tests',
    '',
    '✻ Working for 12s',
    '❯ ',
  ]);
  assert.equal(dialog, null);
});

test('rejects malformed or ambiguous menus', () => {
  assert.equal(parseDialog([]), null, 'empty');
  assert.equal(parseDialog(['just text', 'more text']), null, 'no numbers');
  assert.equal(parseDialog(['  1. Yes']), null, 'single option');
  assert.equal(parseDialog(['  2. Two', '  5. Five']), null, 'non-sequential');
  assert.equal(parseDialog(['  3. Three', '  4. Four']), null, 'does not start at 1');
});

/**
 * Verbatim capture from Claude Code 2.1.228 of a single-question multiSelect
 * AskUserQuestion. Keep it verbatim — the checkbox glyphs, the per-option
 * description lines, and the unnumbered "Submit" row are all load-bearing.
 */
const MULTI_SELECT_SCREEN = [
  '─'.repeat(152),
  '←  ☐ Options  ✔ Submit  →',
  '',
  'Which options do you want?',
  '',
  '❯ 1. [ ] Alpha',
  '  Option Alpha',
  '  2. [ ] Beta',
  '  Option Beta',
  '  3. [✔] Gamma',
  '  Option Gamma',
  '  4. [ ] Delta',
  '  Option Delta',
  '  5. [ ] Type something',
  '     Submit',
  '─'.repeat(152),
  '  6. Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · Esc to cancel',
];

test('real 2.1.228 multi-select question parses as checkboxes', () => {
  const dialog = parseDialog(MULTI_SELECT_SCREEN);

  assert.ok(dialog, 'should parse');
  assert.equal(dialog.multiSelect, true);
  assert.equal(dialog.options.length, 6);

  // Checkbox state, and the checkbox stripped back off the label.
  assert.deepEqual(
    dialog.options.slice(0, 5).map((o) => [o.key, o.label, o.checked]),
    [
      ['1', 'Alpha', false],
      ['2', 'Beta', false],
      ['3', 'Gamma', true],
      ['4', 'Delta', false],
      ['5', 'Type something', false],
    ],
  );
  // "Chat about this" continues the numbering but carries no checkbox.
  assert.equal(dialog.options[5]?.label, 'Chat about this');
  assert.equal(dialog.options[5]?.checked, undefined);

  // A tick is not a verdict — nothing here may be coloured allow/deny.
  assert.ok(dialog.options.every((o) => o.intent === 'neutral'));

  assert.ok(dialog.lines.some((l) => l.includes('Which options do you want?')));
});

test('a single-question multi-select reports one tab', () => {
  const dialog = parseDialog(MULTI_SELECT_SCREEN);
  assert.deepEqual(dialog?.tabs, [{ label: 'Options', answered: false }]);
});

test('multi-question tab strip is read with its answered state', () => {
  const dialog = parseDialog([
    '←  ☒ Colors  ☐ Animals  ✔ Submit  →',
    '',
    'Which animals do you want?',
    '',
    '❯ 1. [ ] Cat',
    '  Option Cat',
    '  2. [ ] Dog',
    '  Option Dog',
    '  3. [✔] Bird',
    '  Option Bird',
    '  4. [ ] Type something',
    '     Submit',
    '─'.repeat(152),
    '  5. Chat about this',
    '',
    'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ]);

  assert.ok(dialog);
  assert.equal(dialog.multiSelect, true);
  assert.deepEqual(dialog.tabs, [
    { label: 'Colors', answered: true },
    { label: 'Animals', answered: false },
  ]);
});

test('the review pane is an ordinary menu, and offers Submit', () => {
  const dialog = parseDialog([
    '←  ☒ Colors  ☐ Animals  ✔ Submit  →',
    '',
    'Review your answers',
    '',
    '⚠ You have not answered all questions',
    '',
    ' ● Which colors do you want?',
    '   → Red',
    '',
    'Ready to submit your answers?',
    '',
    '❯ 1. Submit answers',
    '  2. Cancel',
  ]);

  assert.ok(dialog);
  assert.ok(!dialog.multiSelect, 'review pane is single-select');
  assert.equal(findSubmitOption(dialog)?.key, '1');
});

test('findSubmitOption needs the review prose, not just the word Submit', () => {
  const dialog = parseDialog([
    ' Pick an action',
    ' ❯ 1. Submit the form',
    '   2. Cancel',
  ]);
  assert.ok(dialog);
  assert.equal(findSubmitOption(dialog), null, 'a stray "Submit…" option is not the review pane');
});

test('the lenient walk does not turn prose above a menu into options', () => {
  // Only checkbox menus may have lines between their rows. Without that guard
  // the description line here would be swallowed and "Do you want to proceed?"
  // would be read as part of the list.
  const dialog = parseDialog([
    ' Bash command',
    '   rm -rf build',
    ' Do you want to proceed?',
    ' ❯ 1. Yes',
    '   2. No',
    '',
    ' Esc to cancel',
  ]);

  assert.ok(dialog);
  assert.equal(dialog.multiSelect, undefined);
  assert.equal(dialog.options.length, 2);
  assert.deepEqual(dialog.options.map((o) => o.label), ['Yes', 'No']);
});

/**
 * Verbatim capture from 2.1.228 of a single-select question whose options carry
 * previews. The panel column (34) is load-bearing, as is the fact that "Notes:"
 * sits in the right-hand column while "Chat about this" sits in the left one.
 */
const PREVIEW_SCREEN = [
  'Which option do you want to select?',
  '',
  '❯ 1. Alpha                        ┌──────────────────────────────────────────┐',
  '  2. Beta                         │ Alpha                                    │',
  '  3. Gamma                        │                                          │',
  '  4. Delta                        │ Line one                                 │',
  '                                  │ Line two                                 │',
  '                                  └──────────────────────────────────────────┘',
  '',
  '                                  Notes: press n to add notes',
  '',
  '─'.repeat(152),
  '  Chat about this',
  '',
  'Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel',
];

test('a question with previews parses all of its options', () => {
  const dialog = parseDialog(PREVIEW_SCREEN);

  assert.ok(dialog, 'should parse — it used to fall back to a raw screen');
  assert.equal(dialog.options.length, 4, 'every option must be reachable, not just the first two');
  assert.deepEqual(
    dialog.options.map((o) => o.label),
    ['Alpha', 'Beta', 'Gamma', 'Delta'],
    'the preview panel must not leak into the labels',
  );
});

test('a preview question is flagged as needing a confirming Enter', () => {
  // The digit only moves the cursor in this layout; without Enter the question
  // stays open, which is what stranded the phone.
  assert.equal(parseDialog(PREVIEW_SCREEN)?.requiresEnter, true);
  // An ordinary menu must not be flagged, or every tap would send a stray Enter.
  assert.equal(parseDialog(MULTI_SELECT_SCREEN)?.requiresEnter, undefined);
});

test('the preview text is kept for display', () => {
  const dialog = parseDialog(PREVIEW_SCREEN);
  assert.ok(dialog);
  assert.ok(dialog.lines.some((l) => l.includes('Line one')), 'preview body is shown');
  assert.ok(dialog.lines.some((l) => l.includes('Which option do you want to select?')));
});

test('a short preview panel does not glue panel text onto the labels', () => {
  // This shape is why the panel is sliced off *before* the ordinary parse
  // rather than as a fallback: here the plain parse does not fail, it quietly
  // produces "Beta Alpha" and a dialog that looks answerable by a bare digit.
  const dialog = parseDialog([
    ' ☐ Choice',
    'Which option do you want to select?',
    '❯ 1. Alpha                        ┌──────────────────────────────────────────┐',
    '  2. Beta                         │ Alpha                                    │',
    '  3. Gamma                        │ Line two                                 │',
    '  4. Delta                        └──────────────────────────────────────────┘',
    '                                  Notes: press n to add notes',
    '─'.repeat(152),
    '  Chat about this',
    'Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel',
  ]);

  assert.ok(dialog);
  assert.deepEqual(dialog.options.map((o) => o.label), ['Alpha', 'Beta', 'Gamma', 'Delta']);
  assert.equal(dialog.requiresEnter, true);
});

test('an indented box with no options to its left is not mistaken for a panel', () => {
  // Slicing at the box edge here would throw the whole dialog away.
  const dialog = parseDialog([
    '          ╭────────────────────────╮',
    '          │ Do you want to proceed? │',
    '          │ ❯ 1. Yes                │',
    '          │   2. No                 │',
    '          ╰────────────────────────╯',
  ]);

  assert.ok(dialog);
  assert.deepEqual(dialog.options.map((o) => o.label), ['Yes', 'No']);
  assert.equal(dialog.requiresEnter, undefined);
});

test('classifyOption decides on the leading token', () => {
  const cases: [string, string][] = [
    ['Yes', 'allow'],
    ["Yes, and don't ask again for rm commands", 'allow'],
    ['Yes, allow all edits during this session', 'allow'],
    ['Allow this tool', 'allow'],
    ['Proceed', 'allow'],
    ['No', 'deny'],
    ['No, and tell Claude what to do differently (esc)', 'deny'],
    ['Deny', 'deny'],
    ['Cancel', 'deny'],
    ["Don't ask again", 'deny'],
    ['Postgres', 'neutral'],
    ['SQLite', 'neutral'],
  ];
  for (const [label, expected] of cases) {
    assert.equal(classifyOption(label), expected, `${label} → ${expected}`);
  }
});
