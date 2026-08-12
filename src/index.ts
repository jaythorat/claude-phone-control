import { timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';

import { WebSocketServer, type WebSocket } from 'ws';

import { config } from './config.js';
import { run } from './exec.js';
import { Poller } from './poller.js';
import { HttpError, matchRoute } from './routes.js';
import { cswapAvailable } from './sources/cswap.js';
import { tmuxAvailable } from './sources/tmux.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** Constant-time comparison so the token cannot be probed byte by byte. */
function tokenMatches(candidate: string): boolean {
  const expected = Buffer.from(config.authToken, 'utf8');
  const actual = Buffer.from(candidate, 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function extractToken(req: IncomingMessage, url: URL): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7).trim();
  // WebSocket clients in Safari cannot set headers, so allow it in the query
  // string for /ws only. Callers pass it nowhere else.
  const fromQuery = url.searchParams.get('token');
  return fromQuery ? fromQuery.trim() : null;
}

function authorized(req: IncomingMessage, url: URL): boolean {
  const token = extractToken(req, url);
  return token !== null && tokenMatches(token);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 256 * 1024) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HttpError(400, 'Body must be a JSON object');
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Body is not valid JSON');
  }
}

async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  // normalize() collapses `..` before we join, so the public dir is a hard floor.
  const filePath = join(config.publicDir, normalize(relative));
  if (!filePath.startsWith(config.publicDir)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not a file');
    res.writeHead(200, {
      'content-type': MIME[extname(filePath)] ?? 'application/octet-stream',
      'content-length': info.size,
      // The shell is tiny and changes often during development.
      'cache-control': 'no-cache',
    });
    createReadStream(filePath).pipe(res);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

/**
 * Resolve BIND_ADDR. `tailscale` (or `auto`) asks the CLI for the machine's
 * current tailnet address, so the config survives that address changing.
 *
 * If the tailnet is unavailable we refuse to start rather than falling back to
 * a wider interface: this server can approve tool calls, so an unintended
 * 0.0.0.0 bind is the one outcome worth failing loudly over.
 */
async function resolveBindAddr(): Promise<string> {
  const requested = config.bindAddr;
  if (requested !== 'tailscale' && requested !== 'auto') return requested;

  const result = await run('tailscale', ['ip', '-4'], { timeoutMs: 5000 });
  const addr = result.stdout.trim().split('\n')[0]?.trim();
  if (result.code !== 0 || !addr) {
    throw new Error(
      'BIND_ADDR is "tailscale" but the tailnet address could not be determined ' +
        '(is Tailscale running? try `tailscale status`).\n' +
        'Refusing to start rather than binding to a wider interface. Set BIND_ADDR ' +
        'to 127.0.0.1 in .env for local-only testing.',
    );
  }
  return addr;
}

async function main(): Promise<void> {
  if (!config.authToken || config.authToken.length < 16) {
    console.error(
      'AUTH_TOKEN is missing or too short. Generate one with:\n' +
        '  openssl rand -hex 32\n' +
        'then put it in .env (see .env.example).',
    );
    process.exit(1);
  }

  const [hasTmux, hasCswap] = await Promise.all([tmuxAvailable(), cswapAvailable()]);
  if (!hasTmux) console.warn('[warn] tmux not found — session control will be unavailable.');
  if (!hasCswap) console.warn('[warn] cswap not found — account switching will be unavailable.');

  const poller = new Poller();
  const ctx = { poller };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const { pathname } = url;

      try {
        if (pathname.startsWith('/api/')) {
          if (!authorized(req, url)) {
            sendJson(res, 401, { error: 'Unauthorized' });
            return;
          }
          const matched = matchRoute(req.method ?? 'GET', pathname);
          if (!matched) {
            sendJson(res, 404, { error: `No route for ${req.method} ${pathname}` });
            return;
          }
          const body = req.method === 'POST' ? await readBody(req) : {};
          const result = await matched.route.handler(matched.params, body, ctx);
          sendJson(res, result.status, result.body);
          return;
        }

        // The login page needs to load before a token exists, so static assets
        // are unauthenticated. They contain no session data.
        await serveStatic(res, pathname);
      } catch (error) {
        if (error instanceof HttpError) {
          sendJson(res, error.status, { error: error.message });
          return;
        }
        console.error('[http]', error);
        sendJson(res, 500, { error: (error as Error).message || 'Internal error' });
      }
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/ws' || !authorized(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => clients.delete(ws));
      if (poller.snapshot) {
        ws.send(JSON.stringify({ type: 'snapshot', data: poller.snapshot }));
      }
    });
  });

  poller.on('snapshot', (snapshot) => {
    const message = JSON.stringify({ type: 'snapshot', data: snapshot });
    for (const client of clients) {
      if (client.readyState === client.OPEN) client.send(message);
    }
  });

  poller.start();

  const bindAddr = await resolveBindAddr();

  // Without this, a listen failure surfaces as an unhandled 'error' event and a
  // raw Node stack trace. The common cases have specific, actionable causes.
  server.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EADDRNOTAVAIL') {
      console.error(
        `Cannot bind ${bindAddr}:${config.port} — that address is not on any interface ` +
          `right now.\nIf it is your Tailscale IP, Tailscale is probably down or has a new ` +
          `address.\nFix: set BIND_ADDR=tailscale in .env to resolve it automatically, or ` +
          `BIND_ADDR=127.0.0.1 for local-only.`,
      );
    } else if (error.code === 'EADDRINUSE') {
      console.error(
        `Port ${config.port} is already in use — another copy is probably running.\n` +
          `Find it with: lsof -nP -iTCP:${config.port} -sTCP:LISTEN`,
      );
    } else {
      console.error(`Server error: ${error.message}`);
    }
    poller.stop();
    process.exit(1);
  });

  server.listen(config.port, bindAddr, () => {
    console.log(`claude-phone-control listening on http://${bindAddr}:${config.port}`);
    if (bindAddr === '0.0.0.0') {
      console.warn(
        '[warn] Bound to 0.0.0.0 — this listens on every interface. Set BIND_ADDR to your ' +
          'Tailscale IP (tailscale ip -4) to keep it on the tailnet.',
      );
    }
    console.log(`Poll interval ${config.pollIntervalMs}ms · project roots: ${config.projectRoots.join(', ')}`);
  });

  const shutdown = () => {
    poller.stop();
    for (const client of clients) client.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error: Error) => {
  // Startup failures are configuration problems with actionable messages; a
  // stack trace only buries them.
  console.error(error.message);
  process.exit(1);
});
