/**
 * Claude Control — dashboard client.
 *
 * No framework: the whole UI is one snapshot render, driven by WebSocket pushes
 * from the poller. Rendering is idempotent, so we can re-render on every frame.
 */

const TOKEN_KEY = 'ccphone.token';

const $ = (id) => document.getElementById(id);

const el = {
  gate: $('gate'),
  tokenInput: $('token-input'),
  tokenSave: $('token-save'),
  gateError: $('gate-error'),
  app: $('app'),
  conn: $('conn'),
  connLabel: $('conn-label'),
  signout: $('signout'),
  accountChip: $('account-chip'),
  accountChipValue: $('account-chip-value'),
  warnings: $('warnings'),
  attentionSection: $('attention-section'),
  attentionList: $('attention-list'),
  attentionCount: $('attention-count'),
  sessionList: $('session-list'),
  sessionCount: $('session-count'),
  sessionsEmpty: $('sessions-empty'),
  accountsSection: $('accounts-section'),
  accountsList: $('accounts-list'),
  accountsCount: $('accounts-count'),
  accountsRefresh: $('accounts-refresh'),
  newSessionBtn: $('new-session-btn'),
  sheet: $('sheet'),
  newDir: $('new-dir'),
  newPrompt: $('new-prompt'),
  newStart: $('new-start'),
  newStatus: $('new-status'),
  toast: $('toast'),
};

/**
 * Accept the token from `#token=…` once, then strip it from the URL. Typing a
 * 64-character hex string on a phone keyboard is miserable; opening a link from
 * the Mac (or a QR code) is not. The hash never reaches the server, and it is
 * removed from history immediately.
 */
function tokenFromHash() {
  const hash = location.hash.replace(/^#/, '');
  if (!hash) return '';
  const found = new URLSearchParams(hash).get('token');
  if (!found) return '';
  localStorage.setItem(TOKEN_KEY, found.trim());
  history.replaceState(null, '', location.pathname);
  return found.trim();
}

let token = tokenFromHash() || localStorage.getItem(TOKEN_KEY) || '';
let snapshot = null;
let socket = null;
let reconnectDelay = 500;
/** Preserve what the user has typed in reply boxes across re-renders. */
const replyDrafts = new Map();
/**
 * Ticks the user has made on a multi-select question, by pid. Snapshots arrive
 * every poll and re-render the card, so without this a tap would be wiped out
 * before it could be submitted. `signature` pins the draft to one question: when
 * the dialog changes underneath, the ticks are dropped rather than reapplied to
 * a different list of options.
 */
const multiDrafts = new Map();
let toastTimer = null;

/* ---------------------------------------------------------------- utilities */

function toast(message, kind = 'info') {
  el.toast.textContent = message;
  el.toast.dataset.kind = kind;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.hidden = true;
  }, kind === 'error' ? 5200 : 2600);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    /* empty or non-JSON body */
  }

  if (!response.ok) {
    if (response.status === 401) {
      forgetToken('That token was rejected.');
      throw new Error('Unauthorized');
    }
    throw new Error(payload?.error || `Request failed (${response.status})`);
  }
  return payload;
}

function relativeTime(ms) {
  if (!ms) return '';
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function shortenPath(path) {
  return path.replace(/^\/Users\/[^/]+/, '~');
}

/** Build an element tree without innerHTML, so pane text can never be markup. */
function h(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

/* ------------------------------------------------------------------- token */

function forgetToken(reason) {
  localStorage.removeItem(TOKEN_KEY);
  token = '';
  if (socket) {
    socket.onclose = null;
    socket.close();
    socket = null;
  }
  el.app.hidden = true;
  el.gate.hidden = false;
  if (reason) {
    el.gateError.textContent = reason;
    el.gateError.hidden = false;
  }
}

el.tokenSave.addEventListener('click', async () => {
  const candidate = el.tokenInput.value.trim();
  if (!candidate) return;
  el.gateError.hidden = true;
  el.tokenSave.disabled = true;
  try {
    // Validate before storing, so a typo surfaces here rather than as a dead UI.
    const response = await fetch('/api/state', {
      headers: { Authorization: `Bearer ${candidate}` },
    });
    if (!response.ok) throw new Error('Token rejected');
    token = candidate;
    localStorage.setItem(TOKEN_KEY, token);
    el.tokenInput.value = '';
    el.gate.hidden = true;
    el.app.hidden = false;
    snapshot = await response.json();
    render();
    connect();
  } catch (error) {
    el.gateError.textContent = error.message === 'Token rejected'
      ? 'That token was rejected.'
      : `Could not reach the server: ${error.message}`;
    el.gateError.hidden = false;
  } finally {
    el.tokenSave.disabled = false;
  }
});

el.tokenInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') el.tokenSave.click();
});

el.signout.addEventListener('click', () => {
  if (confirm('Forget the token on this device?')) forgetToken();
});

/* --------------------------------------------------------------- websocket */

function setConn(state, label) {
  el.conn.dataset.state = state;
  el.connLabel.textContent = label;
}

function connect() {
  if (!token) return;
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  setConn('connecting', 'connecting');

  // Safari cannot set headers on a WebSocket, so the token rides the query
  // string. This is a tailnet-only origin over a trusted link.
  socket = new WebSocket(
    `${scheme}://${location.host}/ws?token=${encodeURIComponent(token)}`,
  );

  socket.onopen = () => {
    reconnectDelay = 500;
    setConn('live', 'live');
  };

  socket.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data);
      if (message.type === 'snapshot') {
        snapshot = message.data;
        render();
      }
    } catch {
      /* ignore malformed frame */
    }
  };

  socket.onclose = () => {
    socket = null;
    setConn('down', 'offline');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
  };

  socket.onerror = () => setConn('down', 'offline');
}

/* ------------------------------------------------------------------ render */

function statusWord(session) {
  if (session.status === 'waiting') return session.waitingFor || 'waiting';
  return session.status;
}

/**
 * Digits of the numbered rows visible in a pane, for the fallback key row when
 * the parser could not make sense of the menu. Deliberately permissive — this
 * path exists precisely because the structure was not understood — but it still
 * beats offering a fixed 1 and 2 regardless of what is on screen.
 */
function digitsOnScreen(screen) {
  const found = new Set();
  for (const line of screen.slice(-24)) {
    const match = /^\s*[❯▶►>]?\s*(\d)[.)]\s+\S/.exec(line);
    if (match) found.add(match[1]);
  }
  const digits = [...found].sort();
  return digits.length > 0 ? digits : ['1', '2', '3'];
}

/** Identifies one question, so a draft cannot outlive the options it refers to. */
function questionSignature(dialog) {
  return dialog.options.map((o) => `${o.key}:${o.label}`).join('|');
}

/** The ticks currently showing for this session, seeded from the live pane. */
function draftFor(session) {
  const dialog = session.dialog;
  const signature = questionSignature(dialog);
  const existing = multiDrafts.get(session.pid);
  if (existing && existing.signature === signature) return existing;

  const seeded = {
    signature,
    keys: new Set(dialog.options.filter((o) => o.checked).map((o) => o.key)),
  };
  multiDrafts.set(session.pid, seeded);
  return seeded;
}

/**
 * A multi-select question, rendered as checkboxes plus an explicit submit.
 *
 * These cannot be one-tap like a permission prompt: in the TUI a digit toggles a
 * box and the dialog stays open, so the answer is a whole set plus a submit
 * step. The server does that sequence; here we only collect the ticks.
 */
function multiSelectBlock(session) {
  const dialog = session.dialog;
  const draft = draftFor(session);
  // The trailing free-text row opens a field the phone cannot type into.
  const rows = dialog.options.filter(
    (o) => o.checked !== undefined && !/^type something/i.test(o.label),
  );
  const pending = (dialog.tabs || []).filter((t) => !t.answered).length;
  const more = pending > 1;

  const boxes = h(
    'div',
    { class: 'options options-multi' },
    rows.map((option) => {
      const on = draft.keys.has(option.key);
      return h(
        'button',
        {
          class: `opt opt-check${on ? ' is-checked' : ''}`,
          'aria-pressed': on ? 'true' : 'false',
          onclick: () => {
            if (draft.keys.has(option.key)) draft.keys.delete(option.key);
            else draft.keys.add(option.key);
            render();
          },
        },
        [
          h('span', { class: 'opt-box', text: on ? '✔' : '' }),
          h('span', { class: 'opt-label', text: option.label }),
        ],
      );
    }),
  );

  const actions = h('div', { class: 'card-actions' }, [
    h(
      'button',
      {
        class: 'btn btn-small btn-primary',
        onclick: (e) => answerMulti(session, draft, { submit: !more }, e.currentTarget),
      },
      more
        ? ['Next question →']
        : ['Submit', h('span', { class: 'count-chip', text: String(draft.keys.size) })],
    ),
    h('button', {
      class: 'btn btn-small btn-ghost',
      text: 'Esc',
      onclick: (e) => answer(session, { key: 'Escape', label: '' }, e.currentTarget),
    }),
  ]);

  const parts = [h('div', { class: 'dialog', text: dialog.lines.join('\n') }), boxes];
  if (dialog.tabs && dialog.tabs.length > 1) {
    parts.push(
      h('div', {
        class: 'multi-progress',
        text: `${dialog.tabs.length - pending} of ${dialog.tabs.length} questions answered`,
      }),
    );
  }
  parts.push(actions);
  return parts;
}

async function answerMulti(session, draft, { submit }, button) {
  const keys = [...draft.keys];
  if (keys.length === 0 && !confirm('Submit with nothing selected?')) return;

  button.disabled = true;
  try {
    await api(`/api/session/${session.pid}/multiselect`, {
      method: 'POST',
      body: JSON.stringify({
        keys,
        submit,
        // Positional digits are only safe against the list we rendered.
        expect: session.dialog.options
          .filter((o) => o.checked !== undefined)
          .map((o) => ({ key: o.key, label: o.label })),
      }),
    });
    if (submit) {
      multiDrafts.delete(session.pid);
      toast('Answer submitted', 'ok');
    } else {
      // Move to the next question; the next snapshot re-seeds the draft from it.
      await api(`/api/session/${session.pid}/key`, {
        method: 'POST',
        body: JSON.stringify({ key: 'Right' }),
      });
      multiDrafts.delete(session.pid);
      toast('Saved — next question', 'ok');
    }
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

function sessionCard(session, { alert }) {
  const head = h('div', { class: 'card-head' }, [
    h('span', { class: 'status-dot', 'data-status': session.status }),
    h('div', { class: 'card-title' }, [
      h('div', { class: 'card-name', text: session.name }),
      h('div', { class: 'card-cwd', text: shortenPath(session.cwd) }),
    ]),
    h('div', { class: 'card-meta' }, [
      h('span', {
        class: 'status-word',
        'data-status': session.status,
        text: statusWord(session),
      }),
      relativeTime(session.statusUpdatedAt || session.startedAt),
    ]),
  ]);

  const children = [head];

  if (alert && session.dialog?.multiSelect) {
    children.push(...multiSelectBlock(session));
  } else if (alert && session.dialog) {
    children.push(
      h('div', { class: 'dialog', text: session.dialog.lines.join('\n') }),
      h(
        'div',
        { class: 'options' },
        session.dialog.options.map((option) =>
          h(
            'button',
            {
              class: 'opt',
              'data-intent': option.intent,
              onclick: (event) => answer(session, option, event.currentTarget),
            },
            [
              h('span', { class: 'opt-key', text: option.key }),
              h('span', { class: 'opt-label', text: option.label }),
            ],
          ),
        ),
      ),
    );
  } else if (alert && session.screen) {
    // Waiting, but no numbered menu was recognised — show the pane and offer
    // raw keys rather than guessing at options. The digits come from whatever
    // numbered rows are actually on screen: hardcoding 1 and 2 made every
    // option past the second unreachable.
    const digits = digitsOnScreen(session.screen);
    children.push(
      h('div', { class: 'dialog', text: session.screen.slice(-18).join('\n') }),
      h(
        'div',
        { class: 'card-actions' },
        [
          ...digits.map((digit) =>
            h('button', {
              class: 'btn btn-small',
              text: digit,
              onclick: (e) => answer(session, { key: digit, label: '' }, e.currentTarget),
            }),
          ),
          // Some menus highlight on the digit and only commit on Enter, so the
          // raw fallback has to be able to send one.
          h('button', {
            class: 'btn btn-small',
            text: '↵ Enter',
            onclick: (e) => answer(session, { key: 'Enter', label: '' }, e.currentTarget),
          }),
          h('button', {
            class: 'btn btn-small btn-ghost',
            text: '↑',
            onclick: (e) => answer(session, { key: 'Up', label: '' }, e.currentTarget),
          }),
          h('button', {
            class: 'btn btn-small btn-ghost',
            text: '↓',
            onclick: (e) => answer(session, { key: 'Down', label: '' }, e.currentTarget),
          }),
          h('button', {
            class: 'btn btn-small btn-ghost',
            text: 'Esc',
            onclick: (e) => answer(session, { key: 'Escape', label: '' }, e.currentTarget),
          }),
        ],
      ),
    );
  }

  if (!session.controllable) {
    children.push(
      h('span', {
        class: 'badge-ro',
        text: 'read-only · not started with cc',
      }),
    );
  } else if (session.status !== 'waiting') {
    const input = h('input', {
      type: 'text',
      placeholder: 'Send a follow-up…',
      value: replyDrafts.get(session.pid) || '',
      autocapitalize: 'sentences',
      oninput: (event) => replyDrafts.set(session.pid, event.target.value),
      onkeydown: (event) => {
        if (event.key === 'Enter') sendReply(session, input, event.target.nextSibling);
      },
    });
    const send = h('button', {
      class: 'btn btn-send',
      text: '↑',
      onclick: (event) => sendReply(session, input, event.currentTarget),
    });
    children.push(h('div', { class: 'reply' }, [input, send]));
  }

  return h('div', { class: `card${alert ? ' card-alert' : ''}` }, children);
}

function accountRow(account) {
  const bars = [];
  for (const [label, window] of [
    ['5h', account.fiveHour],
    ['7d', account.sevenDay],
  ]) {
    if (!window) continue;
    const pct = Math.max(0, Math.min(100, Math.round(window.pct)));
    const level = pct >= 90 ? 'high' : pct >= 70 ? 'warn' : 'ok';
    bars.push(
      h('div', { class: 'bar-row' }, [
        h('span', { class: 'bar-label', text: label }),
        h('span', { class: 'bar' }, [
          h('span', { class: 'bar-fill', 'data-level': level, style: `width:${pct}%` }),
        ]),
        h('span', {
          class: 'bar-pct',
          text: window.countdown ? `${pct}% · ${window.countdown}` : `${pct}%`,
        }),
      ]),
    );
  }

  const badStatuses = [
    'token_expired',
    'relogin_required',
    'no_credentials',
    'keychain_unavailable',
    'foreign_credential',
  ];

  const main = h('div', { class: 'account-main' }, [
    h('div', { class: 'account-email' }, [
      h('span', { class: 'account-slot', text: `${account.number} · ` }),
      account.alias ? `${account.alias} — ${account.email}` : account.email,
    ]),
    bars.length ? h('div', { class: 'bars' }, bars) : null,
    badStatuses.includes(account.usageStatus)
      ? h('div', { class: 'account-status-bad', text: account.usageStatus.replace(/_/g, ' ') })
      : account.usageStatus !== 'ok'
        ? h('div', {
            class: 'account-status-bad',
            style: 'color:var(--text-faint)',
            text: account.usageStatus.replace(/_/g, ' '),
          })
        : null,
  ]);

  const action = account.active
    ? h('span', { class: 'btn btn-small btn-ghost', text: 'active' })
    : h('button', {
        class: 'btn btn-small',
        text: 'Use',
        onclick: (event) => switchAccount(account, event.currentTarget),
      });

  return h('div', { class: `account${account.active ? ' account-active' : ''}` }, [
    main,
    action,
  ]);
}

function render() {
  if (!snapshot) return;

  // Warnings
  if (snapshot.warnings.length) {
    el.warnings.replaceChildren(
      ...snapshot.warnings.map((warning) => h('div', { text: warning })),
    );
    el.warnings.hidden = false;
  } else {
    el.warnings.hidden = true;
  }

  const needy = snapshot.sessions.filter((s) => s.needsMe);
  const rest = snapshot.sessions.filter((s) => !s.needsMe);

  el.attentionSection.hidden = needy.length === 0;
  el.attentionCount.textContent = needy.length ? String(needy.length) : '';
  el.attentionList.replaceChildren(...needy.map((s) => sessionCard(s, { alert: true })));

  el.sessionCount.textContent = String(snapshot.sessions.length);
  el.sessionList.replaceChildren(...rest.map((s) => sessionCard(s, { alert: false })));
  el.sessionsEmpty.hidden = snapshot.sessions.length !== 0;

  // Accounts
  el.accountsCount.textContent = String(snapshot.accounts.length);
  el.accountsList.replaceChildren(...snapshot.accounts.map(accountRow));
  const active = snapshot.accounts.find((a) => a.active);
  el.accountChipValue.textContent = active
    ? `${active.email}${active.fiveHour ? ` · ${Math.round(active.fiveHour.pct)}% 5h` : ''}`
    : '—';

  // Title reflects attention count so the tab/home-screen badge is informative.
  document.title = needy.length ? `(${needy.length}) Claude Control` : 'Claude Control';
}

/* ----------------------------------------------------------------- actions */

async function answer(session, option, button) {
  const label = option.label
    ? `${option.key}. ${option.label}`
    : `key "${option.key}"`;
  if (option.intent === 'allow' || option.intent === 'deny' || !option.label) {
    if (!confirm(`Send ${label} to "${session.name}"?`)) return;
  }

  button.disabled = true;
  try {
    await api(`/api/session/${session.pid}/key`, {
      method: 'POST',
      body: JSON.stringify({
        key: option.key,
        ...(option.label ? { expectLabel: option.label } : {}),
      }),
    });
    toast('Sent', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function sendReply(session, input, button) {
  const text = input.value.trim();
  if (!text) return;
  if (button) button.disabled = true;
  input.disabled = true;
  try {
    await api(`/api/session/${session.pid}/prompt`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    replyDrafts.delete(session.pid);
    input.value = '';
    toast('Prompt sent', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    input.disabled = false;
    if (button) button.disabled = false;
  }
}

async function switchAccount(account, button) {
  if (!confirm(`Switch to ${account.email}?\n\nRunning sessions keep their current account.`)) {
    return;
  }
  button.disabled = true;
  button.textContent = '…';
  try {
    const result = await api('/api/accounts/switch', {
      method: 'POST',
      body: JSON.stringify({ target: account.number }),
    });
    toast(result.message || 'Switched', 'ok');
  } catch (error) {
    toast(error.message, 'error');
    button.disabled = false;
    button.textContent = 'Use';
  }
}

el.accountsRefresh.addEventListener('click', async (event) => {
  event.stopPropagation();
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api('/api/accounts/refresh', { method: 'POST' });
    toast('Usage refreshed', 'ok');
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
});

el.accountChip.addEventListener('click', () => {
  const collapsed = el.accountsSection.classList.toggle('collapsed');
  el.accountChip.setAttribute('aria-expanded', String(!collapsed));
  if (!collapsed) el.accountsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

/* ------------------------------------------------------- new-session sheet */

function closeSheet() {
  el.sheet.hidden = true;
  el.newStatus.hidden = true;
}

for (const node of document.querySelectorAll('[data-close-sheet]')) {
  node.addEventListener('click', closeSheet);
}

el.newSessionBtn.addEventListener('click', async () => {
  el.sheet.hidden = false;
  el.newDir.replaceChildren(h('option', { text: 'Loading…' }));
  try {
    const data = await api('/api/dirs');
    const options = [];
    for (const group of data.roots) {
      options.push(h('option', { value: group.root, text: shortenPath(group.root) }));
      for (const dir of group.dirs) {
        options.push(h('option', { value: dir, text: `  ${dir.split('/').pop()}` }));
      }
    }
    el.newDir.replaceChildren(
      ...(options.length ? options : [h('option', { text: 'No directories found' })]),
    );
  } catch (error) {
    el.newDir.replaceChildren(h('option', { text: `Error: ${error.message}` }));
  }
});

el.newStart.addEventListener('click', async () => {
  const cwd = el.newDir.value;
  if (!cwd) return;
  const prompt = el.newPrompt.value.trim();

  el.newStart.disabled = true;
  el.newStatus.hidden = false;
  el.newStatus.dataset.kind = 'info';
  el.newStatus.textContent = 'Starting…';

  try {
    const result = await api('/api/session/new', {
      method: 'POST',
      body: JSON.stringify({ cwd, prompt }),
    });

    if (result.pendingPrompt) {
      el.newStatus.textContent = 'Started. Waiting for it to be ready…';
      const delivered = await deliverOpeningPrompt(cwd, result.pendingPrompt);
      el.newStatus.dataset.kind = delivered ? 'ok' : 'error';
      el.newStatus.textContent = delivered
        ? 'Started and prompt sent.'
        : 'Session started, but the opening prompt could not be sent. Send it from the card.';
    } else {
      el.newStatus.dataset.kind = 'ok';
      el.newStatus.textContent = 'Session started.';
    }

    el.newPrompt.value = '';
    setTimeout(closeSheet, 1400);
  } catch (error) {
    el.newStatus.dataset.kind = 'error';
    el.newStatus.textContent = error.message;
  } finally {
    el.newStart.disabled = false;
  }
});

/**
 * Wait for the new session to appear and become idle, then send the opening
 * prompt. Claude Code needs a moment to boot, and a trust dialog may appear
 * first — so we poll rather than fire blindly at a TUI that is not ready.
 */
async function deliverOpeningPrompt(cwd, text) {
  const deadline = Date.now() + 20_000;
  const before = new Set(
    (snapshot?.sessions ?? []).map((s) => s.pid),
  );

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1200));
    const state = await api('/api/state').catch(() => null);
    if (!state) continue;
    const candidate = state.sessions.find(
      (s) => s.cwd === cwd && s.controllable && !before.has(s.pid),
    );
    if (candidate && candidate.status !== 'waiting') {
      try {
        await api(`/api/session/${candidate.pid}/prompt`, {
          method: 'POST',
          body: JSON.stringify({ text }),
        });
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

/* -------------------------------------------------------------- bootstrap */

// Re-render on a timer purely to keep relative timestamps honest.
setInterval(() => {
  if (snapshot && !el.app.hidden) render();
}, 10_000);

// Reconnect promptly when the phone comes back to the app.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && token && !socket) connect();
});

if (token) {
  el.app.hidden = false;
  api('/api/state')
    .then((state) => {
      snapshot = state;
      render();
      connect();
    })
    .catch((error) => {
      if (error.message !== 'Unauthorized') {
        setConn('down', 'offline');
        toast(error.message, 'error');
        connect();
      }
    });
} else {
  el.gate.hidden = false;
}
