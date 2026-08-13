import { existsSync, lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

import { needsTailscale, tailnetAddr } from './bind.js';
import { config, envSetup } from './config.js';
import { run } from './exec.js';
import { linkedCommands, localBinDir, logPath, plistPath, projectRoot } from './paths.js';
import {
  foreignPortHolders,
  install,
  isServiceLoaded,
  restartService,
  servicePid,
  takeover,
  uninstall,
  unloadService,
  type SetupReport,
} from './setup.js';
import { tmuxAvailable } from './sources/tmux.js';
import { cswapAvailable } from './sources/cswap.js';

/**
 * `cpc <command>` — setup and service management. The server itself is
 * `cpc run` (see index.ts); everything here is about getting it to start on its
 * own and telling you where it is.
 */

function report(result: SetupReport): void {
  for (const change of result.changes) console.log(`  ✓ ${change}`);
  for (const warning of result.warnings) console.log(`  ! ${warning}`);
  if (result.changes.length === 0 && result.warnings.length === 0) {
    console.log('  ✓ Already set up — nothing to change.');
  }
}

async function dashboardUrl(): Promise<string | null> {
  const addr = needsTailscale() ? await tailnetAddr() : config.bindAddr;
  if (!addr) return null;
  return `http://${addr}:${config.port}`;
}

async function printAccess(): Promise<void> {
  const url = await dashboardUrl();
  if (!url) {
    console.log('\nTailscale is not up yet, so there is no address to print. Once it connects:');
    console.log('  cpc url');
    return;
  }
  console.log(`\nDashboard: ${url}`);
  if (config.authToken) {
    console.log('Open this once on the phone to skip typing the token:');
    console.log(`  ${url}/#token=${config.authToken}`);
  }
}

async function cmdSetup(): Promise<void> {
  console.log('Setting up claude-phone-control…');
  if (envSetup.created) console.log(`  ✓ Created .env with a fresh AUTH_TOKEN`);
  else if (envSetup.tokenGenerated) console.log('  ✓ Filled in a missing AUTH_TOKEN in .env');

  report(await install(true, config.port));

  const [hasTmux, hasCswap] = await Promise.all([tmuxAvailable(), cswapAvailable()]);
  if (!hasTmux) {
    console.log('  ! tmux not found (brew install tmux) — session control needs it.');
  }
  if (!hasCswap) console.log('  ! cswap not found — account switching will be unavailable.');

  await printAccess();
  console.log('\nStart a controllable Claude session with:  cc');
}

async function cmdStatus(): Promise<void> {
  const loaded = await isServiceLoaded();
  const pid = await servicePid();

  console.log(`Checkout:   ${projectRoot}`);
  console.log(`LaunchAgent ${existsSync(plistPath) ? plistPath : '(not installed)'}`);
  console.log(
    `Service:    ${loaded ? (pid ? `running (pid ${pid})` : 'loaded, not running') : 'not loaded'}`,
  );
  console.log(`Log:        ${logPath}`);

  for (const [name, target] of Object.entries(linkedCommands)) {
    const link = join(localBinDir, name);
    let state = 'missing';
    try {
      state = lstatSync(link).isSymbolicLink()
        ? readlinkSync(link) === target
          ? 'linked'
          : `points elsewhere → ${readlinkSync(link)}`
        : 'exists (not ours)';
    } catch {
      state = 'missing';
    }
    console.log(`${`${name}:`.padEnd(12)}${state}`);
  }

  const foreign = await foreignPortHolders(config.port);
  if (foreign.length > 0) {
    console.log(
      `Port ${config.port}:  held by pid ${foreign.join(', ')} outside the service ` +
        '(hand-started — `cpc takeover` hands the port over)',
    );
  }

  const url = await dashboardUrl();
  console.log(`Bind:       ${config.bindAddr}${url ? ` → ${url}` : ' (unresolved)'}`);

  if (url) {
    const probe = await run('curl', ['-sS', '-o', '/dev/null', '-w', '%{http_code}', `${url}/`], {
      timeoutMs: 5000,
    });
    const code = probe.stdout.trim();
    console.log(`HTTP:       ${code === '200' ? 'responding' : `no response (${code || 'error'})`}`);
  }
}

async function cmdLogs(follow: boolean): Promise<void> {
  if (!existsSync(logPath)) {
    console.log(`No log yet at ${logPath}`);
    return;
  }
  const { spawn } = await import('node:child_process');
  const args = follow ? ['-n', '80', '-f', logPath] : ['-n', '120', logPath];
  await new Promise<void>((resolve) => {
    const child = spawn('tail', args, { stdio: 'inherit' });
    child.on('exit', () => resolve());
  });
}

const USAGE = `cpc <command>

  run                 start the server in the foreground (default)
  setup               install everything: .env, cc/cpc links, start-at-login
  install             same as setup, without touching your shell profile
  uninstall           remove the LaunchAgent and the cc/cpc links
  start | restart     (re)start the background service
  stop                stop the background service until next login
  takeover            stop a hand-started server and let the service own the port
  status              where everything is and whether it is running
  logs [-f]           show the service log
  url                 print the dashboard URL and the token link
`;

async function main(argv: string[]): Promise<number> {
  const command = argv[0] ?? 'status';

  switch (command) {
    case 'setup':
      await cmdSetup();
      return 0;

    case 'install':
      console.log('Installing…');
      report(await install(false, config.port));
      await printAccess();
      return 0;

    case 'takeover':
      report(await takeover(config.port));
      await printAccess();
      return 0;

    case 'uninstall':
      console.log('Uninstalling…');
      report(await uninstall());
      console.log('  · .env and the checkout were left in place.');
      return 0;

    case 'start':
    case 'restart':
      report(await restartService());
      return 0;

    case 'stop':
      report(await unloadService());
      return 0;

    case 'status':
      await cmdStatus();
      return 0;

    case 'logs':
      await cmdLogs(argv.includes('-f') || argv.includes('--follow'));
      return 0;

    case 'url':
      await printAccess();
      return 0;

    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return 0;

    default:
      console.error(`Unknown command: ${command}\n`);
      console.error(USAGE);
      return 2;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
