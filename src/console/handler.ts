import { CONSOLE_CSS, CONSOLE_HTML, CONSOLE_JS } from './assets.generated';

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "require-trusted-types-for 'script'",
].join('; ');

function securityHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Content-Security-Policy': CSP,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
    'Cache-Control': 'no-store',
  };
}

export function isConsolePath(pathname: string): boolean {
  return pathname === '/console' || pathname === '/console/' || pathname === '/console/app.css' || pathname === '/console/app.js';
}

export function serveConsole(request: Request): Response | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const { pathname } = new URL(request.url);
  if (pathname === '/console' || pathname === '/console/') {
    return new Response(request.method === 'HEAD' ? null : CONSOLE_HTML, { status: 200, headers: securityHeaders('text/html; charset=utf-8') });
  }
  if (pathname === '/console/app.css') {
    return new Response(request.method === 'HEAD' ? null : CONSOLE_CSS, { status: 200, headers: securityHeaders('text/css; charset=utf-8') });
  }
  if (pathname === '/console/app.js') {
    return new Response(request.method === 'HEAD' ? null : CONSOLE_JS, { status: 200, headers: securityHeaders('application/javascript; charset=utf-8') });
  }
  return null;
}
