import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { equalSecret, type Access } from '../auth/bearer';
import { MemoryError } from '../domain/errors';
import { errorResponse, json } from '../http/responses';
import { rest } from '../http/rest';
import { isConsolePath, serveConsole } from '../console/handler';
import type { LocalRuntime } from './runtime';

export type LocalUiOptions = {
  runtime: LocalRuntime;
  access: Access;
  mode: 'local-git' | 'github' | 'demo';
  label?: string;
  port?: number;
};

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
  const token = randomBytes(32).toString('hex');
  const maxBody = options.runtime.core.maxBytes * 30 + 32768;
  let actualPort = options.port ?? 3777;

  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  const server = createHttpServer(async (req, res) => {
    try {
      const host = req.headers.host ?? '';
      if (!allowedHosts().has(host)) {
        sendResponse(res, errorResponse(new MemoryError('FORBIDDEN', 'Invalid Host header.')));
        return;
      }
      const origin = req.headers.origin;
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
          content_search: Boolean(options.runtime.core.options.contentSearch),
          max_file_bytes: options.runtime.core.maxBytes,
          mode: options.mode,
          ...(options.label ? { label: options.label } : {}),
        }));
        return;
      }

      const auth = /^Bearer ([^\s]+)$/i.exec(headers.get('Authorization') ?? '');
      if (!auth || !await equalSecret(auth[1], token)) {
        sendResponse(res, errorResponse(new MemoryError('UNAUTHORIZED', 'Bearer authentication required.')));
        return;
      }

      const response = await rest(request, options.runtime.service, options.access, { mode: options.mode });
      sendResponse(res, response);
    } catch (error) {
      sendResponse(res, errorResponse(error));
    }
  });

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(actualPort, '127.0.0.1', () => {
      actualPort = (server.address() as AddressInfo).port;
      resolvePromise();
    });
  });

  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/console`,
    token,
    close: () => new Promise<void>((resolvePromise, reject) => server.close(err => err ? reject(err) : resolvePromise())),
  };
}
