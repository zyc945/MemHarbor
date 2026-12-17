import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { equalSecret, requireWrite, type Access } from '../auth/bearer';
import { MemoryError } from '../domain/errors';
import { errorResponse, json } from '../http/responses';
import { rest } from '../http/rest';
import { isConsolePath, serveConsole } from '../console/handler';
import type { LocalRuntime } from './runtime';

export type RemoteTarget = {
  baseUrl: string;
  token: string;
  contentSearch?: boolean;
  maxFileBytes?: number;
  legacy?: boolean;
};

export type LocalUiOptions = {
  runtime?: LocalRuntime;
  remote?: RemoteTarget;
  access: Access;
  mode: 'local-git' | 'github' | 'demo' | 'remote';
  label?: string;
  host?: string;
  allowHosts?: string[];
  port?: number;
};

function isTailscaleIp(address: string): boolean {
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  if (v4) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 100 && b >= 64 && b <= 127;
  }
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

function isLoopbackIp(address: string): boolean {
  const ip = address.startsWith('::ffff:') ? address.slice(7) : address;
  return ip === '127.0.0.1' || ip === '::1';
}

async function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    total += buf.length;
    if (total > maxBytes) throw new MemoryError('CONTENT_TOO_LARGE', 'Request body exceeds limit.');
    chunks.push(buf);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

function sendResponse(res: ServerResponse, response: Response) {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => res.setHeader(key, value));
  if (!response.body) { res.end(); return; }
  void response.arrayBuffer().then(buf => res.end(Buffer.from(buf)), () => res.end());
}

export async function startLocalUiServer(options: LocalUiOptions) {
  if (!options.runtime && !options.remote)
    throw new MemoryError('INTERNAL_ERROR', 'UI server requires either a local runtime or remote target.');

  const token = randomBytes(32).toString('hex');
  const bindHost = options.host ?? '127.0.0.1';
  const tailscaleGuard = isTailscaleIp(bindHost);
  const maxFileBytes = options.runtime?.core.maxBytes ?? options.remote?.maxFileBytes ?? 262144;
  const maxBody = maxFileBytes * 30 + 32768;
  let actualPort = options.port ?? 3777;

  const extraHosts = (options.allowHosts ?? []).map(h => h.trim().replace(/\.$/, '').toLowerCase()).filter(Boolean);
  const hostCandidates = () => {
    const names = new Set(['127.0.0.1', 'localhost', bindHost.toLowerCase(), ...extraHosts]);
    const out = new Set<string>();
    for (const name of names) {
      out.add(`${name}:${actualPort}`);
      if (actualPort === 80 || extraHosts.includes(name)) out.add(name);
    }
    return out;
  };
  const allowedOrigins = () => {
    const out = new Set<string>();
    for (const host of hostCandidates()) {
      out.add(`http://${host}`);
      out.add(`https://${host}`);
    }
    return out;
  };

  const contentSearch = options.runtime ? Boolean(options.runtime.core.options.contentSearch) : Boolean(options.remote?.contentSearch);
  const legacy = Boolean(options.remote?.legacy);

  const server = createHttpServer(async (req, res) => {
    try {
      const remoteAddr = req.socket.remoteAddress ?? '';
      if (tailscaleGuard && !isTailscaleIp(remoteAddr) && !isLoopbackIp(remoteAddr)) {
        sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Client IP is outside allowed Tailscale network.')));
        return;
      }

      const host = (req.headers.host ?? '').toLowerCase();
      if (!hostCandidates().has(host)) {
        sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Invalid Host header.')));
        return;
      }
      const origin = req.headers.origin?.toLowerCase();
      if (origin && !allowedOrigins().has(origin)) {
        sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Cross-origin requests are not allowed.')));
        return;
      }

      const fetchSite = req.headers['sec-fetch-site'];
      const fetchMode = req.headers['sec-fetch-mode'];
      const fetchDest = req.headers['sec-fetch-dest'];
      res.setHeader('Vary', 'Sec-Fetch-Dest, Sec-Fetch-Mode, Sec-Fetch-Site');
      if (typeof fetchSite === 'string' && !['same-origin', 'none'].includes(fetchSite)) {
        const allowNav = fetchSite === 'cross-site' && fetchMode === 'navigate' && req.method === 'GET'
          && !['object', 'embed'].includes(String(fetchDest ?? ''));
        if (!allowNav) {
          sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Cross-site requests are not allowed.')));
          return;
        }
      }

      const url = new URL(req.url ?? '/', `http://${host}`);
      if (url.pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        res.statusCode = 302;
        res.setHeader('Location', '/console');
        res.end();
        return;
      }
      if (url.pathname === '/health' && req.method === 'GET') {
        sendResponse(res, json({ status: 'ok', version: '0.1.0', mode: options.mode }));
        return;
      }

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const body = await readRequestBody(req, maxBody);
      const request = new Request(url.href, {
        method: req.method ?? 'GET',
        headers,
        body: body ? new Uint8Array(body) : undefined,
      });

      if (isConsolePath(url.pathname)) {
        const response = serveConsole(request);
        if (response) { sendResponse(res, response); return; }
      }

      if (url.pathname === '/console/bootstrap' && req.method === 'POST') {
        if (headers.get('X-MemHarbor-Console') !== '1') {
          sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Missing console bootstrap header.')));
          return;
        }
        sendResponse(res, json({
          token,
          access: options.access,
          content_search: contentSearch,
          max_file_bytes: maxFileBytes,
          mode: options.mode,
          ...(legacy ? { legacy: true } : {}),
          ...(options.label ? { label: options.label } : {}),
        }));
        return;
      }

      const auth = /^Bearer ([^\s]+)$/i.exec(headers.get('Authorization') ?? '');
      if (!auth || !await equalSecret(auth[1], token)) {
        sendResponse(res, errorResponse(new MemoryError('UNAUTHORIZED', 'Bearer authentication required.')));
        return;
      }

      if (options.remote) {
        if (url.pathname === '/api/v1/session' && req.method === 'GET') {
          sendResponse(res, json({
            access: options.access,
            content_search: contentSearch,
            max_file_bytes: maxFileBytes,
            mode: options.mode,
            ...(legacy ? { legacy: true } : {}),
          }));
          return;
        }
        if (!url.pathname.startsWith('/api/v1/')) {
          sendResponse(res, errorResponse(new MemoryError('NOT_FOUND', 'Route not found.')));
          return;
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') requireWrite(options.access);
        const upstreamUrl = options.remote.baseUrl.replace(/\/+$/, '') + url.pathname + url.search;
        const upstreamHeaders: Record<string, string> = {
          Authorization: 'Bearer ' + options.remote.token,
          Accept: 'application/json',
        };
        const ct = headers.get('Content-Type');
        if (ct) upstreamHeaders['Content-Type'] = ct;
        const upstream = await fetch(upstreamUrl, {
          method: req.method ?? 'GET',
          headers: upstreamHeaders,
          body: body ? new Uint8Array(body) : undefined,
        });
        const respHeaders = new Headers({
          'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        sendResponse(res, new Response(await upstream.arrayBuffer(), { status: upstream.status, headers: respHeaders }));
        return;
      }

      const response = await rest(request, options.runtime!.service, options.access, { mode: options.mode });
      sendResponse(res, response);
    } catch (error) {
      sendResponse(res, errorResponse(error));
    }
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(actualPort, bindHost, () => {
      actualPort = (server.address() as AddressInfo).port;
      resolvePromise();
    });
  });

  return {
    host: bindHost,
    port: actualPort,
    url: `http://${bindHost}:${actualPort}/console`,
    token,
    close: () => new Promise<void>((resolvePromise, reject) => server.close(err => err ? reject(err) : resolvePromise())),
  };
}
