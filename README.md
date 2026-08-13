# claude-phone-control

Control your Mac's Claude Code sessions from your phone, over Tailscale.

Built because [cswap](https://github.com/realiti4/claude-swap) rotates Anthropic accounts
constantly, and Claude Code's own `/remote-control` requires a **full-scope login token** —
exactly the credential cswap keeps swapping out. So this talks to Claude Code from the outside
instead.

From a phone browser you get:

- **Every running session** — interactive and background, with live status.
- **"Needs you"** — sessions blocked on a permission prompt or a question, surfaced first.
- **One-tap Allow / Deny**, with the real dialog text so you can see what you're approving.
- **Follow-up prompts** into any session.
- **Account switching** via cswap, with 5h / 7d usage and spend per account.
- **Start a new session** in any project directory.

<!-- Add a screenshot here if you want: docs/dashboard.png -->

## How it works

```
iPhone Safari (add to home screen)
        │  http://<tailnet-ip>:7878   + Bearer token
        ▼
┌──────────────────────────────────────────────────────────────┐
│  Node + TypeScript, one process                              │
│                                                              │
│  reads (poll, 1.5s)              writes                      │
│  ├ claude agents --json          ├ tmux send-keys  (prompts) │
│  ├ ~/.claude/sessions/<pid>.json ├ tmux send-keys  (1/2/Esc) │
│  ├ tmux capture-pane             ├ cswap switch N --json     │
│  └ cswap list --json (60s cache) └ tmux new-window =claude:  │
│                                                              │
│  WebSocket push on change  +  serves the PWA                 │
└──────────────────────────────────────────────────────────────┘
```

Four deliberate design choices:

**No hooks, no `settings.json` changes.** Polling `claude agents --json` covers everything, so
this project stays self-contained and never touches your existing hooks.

**Session state comes from `~/.claude/sessions/<pid>.json`, not transcripts.** The `.jsonl`
transcripts contain *no* pending-approval marker — a tool blocked on a prompt simply hasn't been
written yet, and `tool_use`/`tool_result` stay perfectly paired. The per-PID file has what's
needed: `status` (`busy` / `idle` / `waiting` / `shell`), `waitingFor`, and the tmux pane.

**tmux targets are always exact and session-scoped** (`=claude:`, never `claude`). tmux resolves a
session name by exact match, then prefix, then fnmatch — and if nothing matches it re-reads the
string as a *window* in the current session, where a numeric value means a window index. A bare
target therefore has two failure modes: windows landing in some other session whose name merely
starts the same way, and `create window failed: index 1 in use` instead of a new window. Both
`bin/cc` and the server use `=name` / `=name:`, and refuse a session name that isn't addressable.

**tmux is the injection mechanism.** Claude Code's per-session Unix socket cannot answer a
permission prompt — the docs are explicit that a message from elsewhere "never counts as your
consent". `tmux send-keys` can, so sessions live in tmux and one mechanism covers both prompts
and approvals.

## Setup

Requires: Node 20+, tmux, Tailscale, and cswap on `PATH`.

```bash
git clone https://github.com/jaythorat/claude-phone-control.git
cd claude-phone-control
./bin/claude-phone-control setup
```

That one command is the whole install. It:

- installs dependencies;
- creates `.env` from `.env.example` with a freshly generated `AUTH_TOKEN`, mode `600`;
- links `cc` and `cpc` into `~/.local/bin` (and adds that to your shell profile if it isn't on
  `PATH`);
- installs a **LaunchAgent so the server starts at login** and is restarted if it ever dies;
- prints the dashboard URL and the one-tap token link for your phone.

It is idempotent — safe to re-run — and the server repeats the housekeeping part on every start,
so a moved checkout or a wiped `~/.local/bin` repairs itself. Set `AUTO_SETUP=0` in `.env` to
manage the links and the agent yourself.

`.env` is gitignored and never committed; `.env.example` documents every variable. An existing
`AUTH_TOKEN` is never rewritten, so the token your phone already has keeps working.

`.env` defaults to `BIND_ADDR=tailscale`, which resolves your tailnet address at startup. At login
the server usually beats Tailscale to it, so it waits up to `BIND_WAIT_MS` (2 min) for the address
to appear. If it never does it **refuses to start** rather than binding somewhere wider — this
server can approve tool calls, so that's the one failure worth being loud about. Use
`BIND_ADDR=127.0.0.1` for local testing.

### Managing the service

```bash
cpc status        # installed? running? which URL? who else holds the port?
cpc logs -f       # ~/Library/Logs/claude-phone-control.log
cpc restart       # after changing .env or pulling
cpc stop          # until next login
cpc takeover      # kill a hand-started server and let the service own the port
cpc uninstall     # remove the LaunchAgent and the cc/cpc links (.env is kept)
```

`cpc run` (or `npm start`) still runs it in the foreground when you want to watch it.

### On your phone

1. Tailscale on, then open `http://<your-tailnet-ip>:7878`.
2. Paste the token once — or skip the typing with the `#token=` link `cpc url` prints. The hash
   is consumed and stripped immediately; it never reaches the server.
3. Share → **Add to Home Screen**.

### Make sessions controllable

Start Claude with the `cc` wrapper (installed by setup) so it runs inside tmux:

```bash
cc                  # instead of `claude`
cc --resume         # flags pass straight through
```

Plain `claude` still works and still appears on the dashboard — just flagged
**read-only · not started with cc**, since without a tmux pane there's nowhere to send keys.

`cc` also nudges the service back up if it isn't running, so in practice it's the only command to
remember. When tmux can't be used at all it falls back to a plain `claude` rather than leaving you
without a session.

## API

All routes need `Authorization: Bearer $AUTH_TOKEN`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/state` | full snapshot (sessions, accounts, warnings) |
| `WS` | `/ws?token=…` | pushes a snapshot whenever anything changes |
| `GET` | `/api/session/:pid/screen` | fresh `capture-pane` tail |
| `POST` | `/api/session/:pid/prompt` | `{text}` — refused if the session is `waiting` |
| `POST` | `/api/session/:pid/key` | `{key, expectLabel?}` — see guards below |
| `POST` | `/api/session/:pid/multiselect` | `{keys, submit?, expect?}` — answers a multi-select question |
| `POST` | `/api/session/new` | `{cwd, prompt?}` — `cwd` must be under `PROJECT_ROOTS` |
| `GET` | `/api/dirs` | directories offered by the new-session picker |
| `GET` | `/api/accounts` | cached cswap list |
| `POST` | `/api/accounts/refresh` | force a cswap refresh |
| `POST` | `/api/accounts/switch` | `{target}` — slot number, email, or alias |

### Multi-select questions

`AskUserQuestion` with `multiSelect: true` is not a one-tap dialog. In the TUI a digit *toggles* a
checkbox and leaves the prompt open; the answer only lands after walking `→` to a review pane and
choosing **Submit answers**. A phone that can send one keystroke per tap could never get past
ticking a box, so these prompts used to be unanswerable remotely.

The dashboard renders them as checkboxes with an explicit submit button, and
`POST /api/session/:pid/multiselect` performs the sequence server-side:

1. diff the requested digits against the checkboxes actually on the pane, and send only the toggles
   that change something;
2. re-read the pane and **confirm every box landed as asked** — on any mismatch it returns `502`
   and submits nothing, leaving the dialog open on the Mac;
3. press `Right` until the review pane appears (recognised by *"Ready to submit your answers?"*,
   not by the word "Submit" alone), then choose **Submit answers**.

A dialog can hold several questions. Sending `{submit: false}` answers just the one on screen; the
UI then sends `Right` and asks the next, and offers **Submit** only on the last unanswered one. The
trailing *"Type something"* row is refused — it opens a text field the phone cannot fill.

### Questions with previews

When an `AskUserQuestion`'s options carry previews, the TUI splits into two columns — options
left, the highlighted option's preview boxed on the right — and both share every line:

```
❯ 1. Alpha                        ┌────────────────┐
  2. Beta                         │ Alpha          │
  3. Gamma                        │ Line one       │
  4. Delta                        └────────────────┘
                                  Notes: press n to add notes
```

Two things about this layout bite. Read as a single column the panel text glues itself onto the
labels (`2. Beta Alpha`), and — verified on 2.1.228 — **a digit here only moves the cursor**; the
answer needs a confirming `Enter`. So the parser locates the panel column, slices it off the rows
it covers, and flags the dialog `requiresEnter`; `POST /api/session/:pid/key` then sends the Enter
itself, keeping one tap equal to one answer. The panel's text is appended to `dialog.lines` so the
preview is still readable on the phone.

When no menu can be parsed at all, the card falls back to the raw pane plus keys taken from the
numbered rows actually on screen, with `Enter`, `↑`, `↓` and `Esc` alongside — not a fixed 1 and 2,
which left every option past the second unreachable.

## Safety

Approving a tool call from a phone deserves guardrails, so:

- **Options are never hardcoded.** The numbered menu is parsed from the live pane and echoed back,
  so `1` is whatever the screen actually says. Claude Code's dialogs vary (2-option, 3-option with
  "don't ask again", `AskUserQuestion` with N choices).
- **`expectLabel` / `expect`** — the client sends the label(s) it displayed; if the live menu no
  longer matches, the request is refused with `409` instead of answering a dialog that changed
  underneath you. This matters most for multi-select, where the digits are positional and a stale
  list would tick the wrong answers.
- **Digits are only sent to a `waiting` session**, re-verified immediately before sending. `Escape`
  and `C-c` are exempt as interrupts.
- **Keys are a strict allowlist** (`1`–`9`, `Enter`, `Escape`, arrows, `Tab`, `BSpace`, `C-c`,
  `y`, `n`). Everything else is rejected.
- **No shell interpolation anywhere** — every command runs via `execFile` with an argv array.
- **`new-session` is confined to `PROJECT_ROOTS`**, with `..` resolved before the check.
- Bind is tailnet-only and token-gated. Don't use `0.0.0.0` — Funnel may be enabled on your
  `ts.net` name.

## Tests

```bash
npm test        # dialog parser, tmux targeting, LaunchAgent plist
npm run typecheck
```

`test/dialog.test.ts` holds a real captured permission dialog. If a Claude Code update changes the
TUI layout, that test is what should fail first. `test/setup.test.ts` pins the tmux target spelling
and the plist, the two things that quietly stop working on someone else's machine.

## Known limits

- **Account switching affects new sessions only.** Running sessions keep the credentials they
  loaded at startup; the UI says so rather than implying a live swap.
- **`status` / `waitingFor` are Claude Code internals**, not public API (verified on **2.1.228**).
  `status` is treated as load-bearing and `waitingFor` as a display hint; the captured pane is the
  real source of truth, so a rename degrades the UI rather than breaking it.
- **If the dialog can't be parsed**, the card falls back to the raw pane plus `Send 1` / `Send 2` /
  `Esc` buttons instead of guessing.
- **No push notifications** — deliberate. You open the app to see state. Adding ntfy or Telegram
  later is a small change in `poller.ts`.
- **A session that exits takes its tmux window with it**, so it vanishes from the dashboard rather
  than showing as crashed.
- **Start-at-login is macOS-only** — it is a launchd LaunchAgent. On Linux the equivalent is a
  systemd user unit running `bin/claude-phone-control run`; nothing else changes.
