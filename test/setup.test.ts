import assert from 'node:assert/strict';
import { test } from 'node:test';

import { generateToken } from '../src/envFile.js';
import { renderPlist } from '../src/setup.js';
import { isUsableSessionName, sessionTarget, windowTarget } from '../src/tmuxTarget.js';

/*
 * The regression this file exists for: `tmux new-window -t claude` failed with
 * "create window failed: index 1 in use" after a reboot, because a target that
 * resolves to no session is re-read as a window index in the current session.
 * Every target we build must be exact-matched and session-scoped.
 */

test('session targets are exact-matched so they cannot be read as a window index', () => {
  assert.equal(sessionTarget('claude'), '=claude');
  assert.equal(windowTarget('claude'), '=claude:');
  // A numeric name is the case that produced "index 1 in use": with `=` and the
  // trailing colon tmux reports "can't find session: 1" instead.
  assert.equal(windowTarget('1'), '=1:');
});

test('unusable session names are rejected before they reach tmux', () => {
  for (const name of ['claude', 'claude-work', 'my.session_2', '_scratch']) {
    assert.equal(isUsableSessionName(name), true, name);
  }
  for (const name of ['1', '', '2fast', 'has space', 'colon:name', 'claude*']) {
    assert.equal(isUsableSessionName(name), false, JSON.stringify(name));
  }
});

test('the LaunchAgent plist is well formed and self-contained', () => {
  const plist = renderPlist();

  assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(plist, /<key>Label<\/key>\s*<string>com\.github\.jaythorat\.claude-phone-control/);
  // Start at login, and come back if it dies or if Tailscale was not up yet.
  assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<true\/>/);
  // A login shell, or launchd's bare PATH loses node/tmux/claude/cswap.
  assert.match(plist, /<string>-lc<\/string>/);
  assert.match(plist, /bin\/claude-phone-control' run/);
  // The marker the server reads to know it must not bootstrap itself.
  assert.match(plist, /<key>CPC_LAUNCHD<\/key>\s*<string>1<\/string>/);

  const opens = plist.match(/<dict>/g)?.length ?? 0;
  const closes = plist.match(/<\/dict>/g)?.length ?? 0;
  assert.equal(opens, closes);
});

test('generated tokens are 32 random bytes, hex encoded', () => {
  const token = generateToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.notEqual(token, generateToken());
});
