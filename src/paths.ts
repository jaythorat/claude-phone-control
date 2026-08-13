import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * Filesystem locations, kept free of any .env reading so setup code can use
 * them *before* the config module (which needs .env to exist) is imported.
 */

export const projectRoot = resolve(import.meta.dirname, '..');
export const home = homedir();

export const envPath = join(projectRoot, '.env');
export const envExamplePath = join(projectRoot, '.env.example');

/** Where `cc` and `cpc` are linked. On PATH for most shells; checked at setup. */
export const localBinDir = join(home, '.local', 'bin');

export const launchAgentsDir = join(home, 'Library', 'LaunchAgents');
export const serviceLabel = 'com.github.jaythorat.claude-phone-control';
export const plistPath = join(launchAgentsDir, `${serviceLabel}.plist`);
export const logPath = join(home, 'Library', 'Logs', 'claude-phone-control.log');

/** Commands linked into localBinDir: link name → script in bin/. */
export const linkedCommands: Record<string, string> = {
  cc: join(projectRoot, 'bin', 'cc'),
  cpc: join(projectRoot, 'bin', 'claude-phone-control'),
};

/** True when this process was started by the LaunchAgent (set in the plist). */
export const underLaunchd = process.env.CPC_LAUNCHD === '1';
