import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

import { run } from './exec.js';
import {
  home,
  launchAgentsDir,
  linkedCommands,
  localBinDir,
  logPath,
  plistPath,
  projectRoot,
  serviceLabel,
  underLaunchd,
} from './paths.js';

/**
 * Everything that used to be a README instruction: linking `cc` onto PATH and
 * registering the LaunchAgent that starts the server at login. All of it is
 * idempotent and runs on every server start, so a moved checkout, a wiped
 * ~/.local/bin, or a fresh clone repairs itself instead of failing quietly.
 */

export interface SetupReport {
  /** Things that were actually changed — worth printing. */
  changes: string[];
  /** Things that need a human, e.g. PATH or a file we refuse to overwrite. */
  warnings: string[];
}

const emptyReport = (): SetupReport => ({ changes: [], warnings: [] });

function merge(into: SetupReport, from: SetupReport): SetupReport {
  into.changes.push(...from.changes);
  into.warnings.push(...from.warnings);
  return into;
}

// ---------------------------------------------------------------------------
// bin/ links
// ---------------------------------------------------------------------------

/**
 * Link `cc` and `cpc` into ~/.local/bin. A symlink pointing anywhere else is
 * repointed (the checkout may have moved); a *regular file* with that name is
 * left alone and reported, since it is someone else's script.
 */
export function ensureLinks(): SetupReport {
  const report = emptyReport();

  try {
    mkdirSync(localBinDir, { recursive: true });
  } catch (error) {
    report.warnings.push(`Could not create ${localBinDir}: ${(error as Error).message}`);
    return report;
  }

  for (const [name, target] of Object.entries(linkedCommands)) {
    const link = join(localBinDir, name);

    if (!existsSync(target)) {
      report.warnings.push(`Missing ${target} — cannot link ${name}.`);
      continue;
    }
    try {
      chmodSync(target, 0o755);
    } catch {
      /* a read-only checkout is not worth failing over */
    }

    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(link);
    } catch {
      existing = null;
    }

    if (existing?.isSymbolicLink()) {
      let current = '';
      try {
        current = realpathSync(link);
      } catch {
        current = readlinkSync(link); // dangling link
      }
      if (current === target) continue;
      try {
        unlinkSync(link);
      } catch (error) {
        report.warnings.push(`Could not replace ${link}: ${(error as Error).message}`);
        continue;
      }
    } else if (existing) {
      report.warnings.push(
        `${link} exists and is not a symlink — leaving it alone. ` +
          `Remove it if you want the bundled ${name}.`,
      );
      continue;
    }

    try {
      symlinkSync(target, link);
      report.changes.push(`Linked ${link} → ${target}`);
    } catch (error) {
      report.warnings.push(`Could not link ${link}: ${(error as Error).message}`);
    }
  }

  return report;
}

/** Shell rc file for the current login shell, or null if we don't know it. */
function shellRcPath(): string | null {
  const shell = process.env.SHELL ?? '/bin/zsh';
  if (shell.endsWith('zsh')) return join(home, '.zshrc');
  if (shell.endsWith('bash')) return join(home, '.bash_profile');
  return null;
}

const PATH_MARKER = '# added by claude-phone-control setup';

/**
 * ~/.local/bin is on PATH by default in most setups; when it is not, `cc` would
 * be installed and still not resolve. Append a marked line rather than telling
 * the user to do it — with `patch: false` we only report.
 */
export function ensurePathEntry(patch: boolean): SetupReport {
  const report = emptyReport();
  const parts = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  if (parts.includes(localBinDir)) return report;

  const rc = shellRcPath();
  if (!rc) {
    report.warnings.push(`${localBinDir} is not on PATH — add it to your shell profile.`);
    return report;
  }

  const existing = existsSync(rc) ? readFileSync(rc, 'utf8') : '';
  if (existing.includes(PATH_MARKER)) {
    report.warnings.push(
      `${localBinDir} is not on PATH yet — ${rc} was already patched, so open a new shell.`,
    );
    return report;
  }
  if (!patch) {
    report.warnings.push(`${localBinDir} is not on PATH. Run \`cpc setup\` to add it to ${rc}.`);
    return report;
  }

  try {
    appendFileSync(rc, `\n${PATH_MARKER}\nexport PATH="$HOME/.local/bin:$PATH"\n`);
    report.changes.push(`Added ~/.local/bin to PATH in ${rc} (open a new shell to pick it up)`);
  } catch (error) {
    report.warnings.push(`Could not update ${rc}: ${(error as Error).message}`);
  }
  return report;
}

// ---------------------------------------------------------------------------
// LaunchAgent
// ---------------------------------------------------------------------------

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Quote for a POSIX shell command line. */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The agent runs the launcher through a *login* shell on purpose. launchd hands
 * a process a minimal PATH, and this project shells out to node, tmux, claude,
 * cswap and tailscale — all of which live in places (nvm, Homebrew,
 * ~/.local/bin) that only a login shell knows about.
 */
export function renderPlist(): string {
  const shell = process.env.SHELL?.endsWith('bash') ? process.env.SHELL : '/bin/zsh';
  const command = `exec ${shQuote(join(projectRoot, 'bin', 'claude-phone-control'))} run`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(serviceLabel)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(shell)}</string>
    <string>-lc</string>
    <string>${xmlEscape(command)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CPC_LAUNCHD</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>20</integer>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(logPath)}</string>
</dict>
</plist>
`;
}

/** PIDs listening on a TCP port. Used to spot a hand-started server. */
export async function portHolders(port: number): Promise<number[]> {
  const result = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
    timeoutMs: 5000,
  });
  return result.stdout
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

/**
 * True if `pid` is `ancestor` or below it. tsx runs the server in a child
 * process, so the pid holding the port is one below the pid launchd reports —
 * without this walk the service looks like a stranger squatting on its own port.
 */
async function isSelfOrDescendant(pid: number, ancestor: number | null): Promise<boolean> {
  if (ancestor === null) return false;
  let current = pid;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === ancestor) return true;
    const result = await run('ps', ['-o', 'ppid=', '-p', String(current)], { timeoutMs: 3000 });
    const parent = Number(result.stdout.trim());
    if (!Number.isInteger(parent) || parent <= 1) return false;
    current = parent;
  }
  return false;
}

/** Listeners on `port` that are neither us nor part of the running service. */
export async function foreignPortHolders(port: number): Promise<number[]> {
  const ours = await servicePid();
  const holders = await portHolders(port);
  const foreign: number[] = [];
  for (const pid of holders) {
    if (pid === process.pid) continue;
    if (await isSelfOrDescendant(pid, ours)) continue;
    foreign.push(pid);
  }
  return foreign;
}

/** The checkout a plist points at: the only part the server insists on. */
function launcherPath(plist: string): string | null {
  return /<string>exec '([^']+)' run<\/string>/.exec(plist)?.[1] ?? null;
}

const domain = () => `gui/${process.getuid?.() ?? 501}`;
const serviceTarget = () => `${domain()}/${serviceLabel}`;

export async function isServiceLoaded(): Promise<boolean> {
  const result = await run('launchctl', ['print', serviceTarget()], { timeoutMs: 5000 });
  return result.code === 0;
}

/** PID of the running service, or null if loaded-but-stopped / not loaded. */
export async function servicePid(): Promise<number | null> {
  const result = await run('launchctl', ['print', serviceTarget()], { timeoutMs: 5000 });
  if (result.code !== 0) return null;
  const match = /^\s*pid = (\d+)/m.exec(result.stdout);
  return match ? Number(match[1]) : null;
}

async function bootstrap(): Promise<SetupReport> {
  const report = emptyReport();
  const result = await run('launchctl', ['bootstrap', domain(), plistPath], { timeoutMs: 15_000 });
  if (result.code === 0) {
    report.changes.push('Loaded the LaunchAgent — it now starts at login.');
    return report;
  }
  // `bootstrap` is the modern spelling; older systems only know load -w.
  const legacy = await run('launchctl', ['load', '-w', plistPath], { timeoutMs: 15_000 });
  if (legacy.code === 0) {
    report.changes.push('Loaded the LaunchAgent — it now starts at login.');
    return report;
  }
  report.warnings.push(
    `Could not load the LaunchAgent: ${result.stderr.trim() || legacy.stderr.trim() || 'unknown error'}`,
  );
  return report;
}

export async function unloadService(): Promise<SetupReport> {
  const report = emptyReport();
  const result = await run('launchctl', ['bootout', serviceTarget()], { timeoutMs: 15_000 });
  if (result.code !== 0) {
    await run('launchctl', ['unload', plistPath], { timeoutMs: 15_000 });
  }
  report.changes.push('Stopped the LaunchAgent.');
  return report;
}

export async function restartService(): Promise<SetupReport> {
  const report = emptyReport();
  if (!(await isServiceLoaded())) return merge(report, await bootstrap());
  const result = await run('launchctl', ['kickstart', '-k', serviceTarget()], { timeoutMs: 15_000 });
  if (result.code === 0) report.changes.push('Restarted the service.');
  else report.warnings.push(`Could not restart: ${result.stderr.trim() || `exit ${result.code}`}`);
  return report;
}

/**
 * Write the plist if it is missing or out of date, then load it.
 *
 * `load` is false when the *server itself* is doing the housekeeping: booting
 * out and back in would kill the process mid-call. In that case a changed plist
 * is written and reported, and takes effect on the next start.
 */
export async function ensureLaunchAgent(load: boolean, noteIfIdle = true): Promise<SetupReport> {
  const report = emptyReport();
  const desired = renderPlist();

  try {
    mkdirSync(launchAgentsDir, { recursive: true });
    mkdirSync(dirname(logPath), { recursive: true });
  } catch (error) {
    report.warnings.push(`Could not prepare ${launchAgentsDir}: ${(error as Error).message}`);
    return report;
  }

  const current = existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : null;
  /*
   * The server compares only what matters — the launcher path — because it may
   * see a different $SHELL than the shell that ran `cpc setup` did, and a plain
   * text comparison would then have the two rewriting the file past each other
   * on every start. An explicit install still normalises the whole file.
   */
  const stale =
    current === null ||
    (load ? current !== desired : launcherPath(current) !== launcherPath(desired));

  if (stale) {
    try {
      writeFileSync(plistPath, desired, { mode: 0o644 });
      report.changes.push(
        current === null ? `Installed ${plistPath}` : `Updated ${plistPath} (paths changed)`,
      );
    } catch (error) {
      report.warnings.push(`Could not write ${plistPath}: ${(error as Error).message}`);
      return report;
    }
  }

  const loaded = await isServiceLoaded();

  if (!load) {
    if (!loaded && noteIfIdle) {
      report.warnings.push(
        'The LaunchAgent is installed but not loaded — run `cpc install` to start it at login.',
      );
    } else if (stale) {
      report.warnings.push('LaunchAgent definition changed; it takes effect on the next start.');
    }
    return report;
  }

  if (!loaded) return merge(report, await bootstrap());
  if (stale) {
    // Reload so the new definition is what launchd actually holds.
    await run('launchctl', ['bootout', serviceTarget()], { timeoutMs: 15_000 });
    return merge(report, await bootstrap());
  }
  return report;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/**
 * Housekeeping the running server does for itself: keep the links and the
 * LaunchAgent definition current. Never loads or restarts the service — see
 * ensureLaunchAgent().
 */
export async function selfSetup(): Promise<SetupReport> {
  const report = emptyReport();
  merge(report, ensureLinks());
  merge(report, ensurePathEntry(false));
  // Under launchd the agent is loaded by definition, so skip the "not loaded"
  // nudge there; a hand-started server still refreshes the definition so the
  // next login picks up a moved checkout.
  merge(report, await ensureLaunchAgent(false, !underLaunchd));
  return report;
}

/**
 * Full install, for `cpc setup` / `cpc install`: links, PATH, load the agent.
 * `patchPath` writes a PATH line into the shell profile when ~/.local/bin is
 * missing from it — `cpc setup` does, `cpc install` only reports.
 */
export async function install(patchPath = false, port?: number): Promise<SetupReport> {
  const report = emptyReport();
  merge(report, ensureLinks());
  merge(report, ensurePathEntry(patchPath));

  /*
   * A server started by hand still holds the port. Starting the service now
   * would just fail on EADDRINUSE and be restarted by launchd every 20s, so
   * install the definition (launchd loads it at the next login regardless) and
   * say how to hand over immediately.
   */
  const foreign = port === undefined ? [] : await foreignPortHolders(port);
  if (foreign.length > 0 && !(await isServiceLoaded())) {
    merge(report, await ensureLaunchAgent(false, false));
    report.warnings.push(
      `Port ${port} is already held by a hand-started server (pid ${foreign.join(', ')}). ` +
        'The service is installed and will start at login; to hand over now run `cpc takeover`.',
    );
    return report;
  }

  merge(report, await ensureLaunchAgent(true));
  return report;
}

/**
 * Take the port from a hand-started server and let the service own it. Killing
 * a process is deliberately explicit — `cpc setup` reports the conflict and
 * leaves it running rather than doing this on its own.
 */
export async function takeover(port: number): Promise<SetupReport> {
  const report = emptyReport();
  const wasLoaded = await isServiceLoaded();

  // Only ever a listener that is not the service's own — never SIGTERM the
  // process we are about to hand the port to.
  for (const pid of await foreignPortHolders(port)) {
    try {
      process.kill(pid, 'SIGTERM');
      report.changes.push(`Stopped the hand-started server (pid ${pid}).`);
    } catch (error) {
      report.warnings.push(`Could not stop pid ${pid}: ${(error as Error).message}`);
    }
  }

  // Give the old listener a moment to release the port before we bind it.
  await new Promise((r) => setTimeout(r, 1500));
  merge(report, await ensureLaunchAgent(true));
  if (wasLoaded) merge(report, await restartService());
  return report;
}

/** Remove the LaunchAgent and the links; leaves .env and the checkout alone. */
export async function uninstall(): Promise<SetupReport> {
  const report = emptyReport();

  if (await isServiceLoaded()) merge(report, await unloadService());
  if (existsSync(plistPath)) {
    try {
      unlinkSync(plistPath);
      report.changes.push(`Removed ${plistPath}`);
    } catch (error) {
      report.warnings.push(`Could not remove ${plistPath}: ${(error as Error).message}`);
    }
  }

  for (const [name, target] of Object.entries(linkedCommands)) {
    const link = join(localBinDir, name);
    try {
      if (lstatSync(link).isSymbolicLink() && realpathSync(link) === target) {
        unlinkSync(link);
        report.changes.push(`Removed ${link}`);
      }
    } catch {
      /* not linked, or not ours */
    }
  }

  return report;
}
