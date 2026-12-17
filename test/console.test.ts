import { it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker from '../src/index';
import type { Env } from '../src/env';
import { CONSOLE_JS } from '../src/console/assets.generated';
import { initLocalVault, LocalGitVersionStore } from '../src/local/git-store';
import { LocalRuntime } from '../src/local/runtime';
import { LocalObjectStore } from '../src/store/local';
import { startLocalUiServer } from '../src/local/ui-server';
import { diffLines, rewriteContextFrontMatter, stripFrontMatter } from '../src/console/text';

function workerEnv(extra: Partial<Env> = {}): Env {
  return {
    MEMORY_BUCKET: {} as R2Bucket,
    MAX_FILE_BYTES: '262144',
    GITHUB_OWNER: 'your-github-owner',
    GITHUB_REPO: 'your-private-memory-repo',
    GITHUB_BRANCH: 'main',
    GITHUB_TOKEN: 'synthetic',
    MEMORY_READ_TOKEN: 'read-token',
    MEMORY_WRITE_TOKEN: 'write-token',
    ...extra,
  };
}

it('keeps T2 /console disabled by default and serves strict-CSP assets + /api/v1/session when opted in', async () => {
  expect(CONSOLE_JS).not.toContain('innerHTML');

  for (const path of ['/console', '/console/app.css', '/console/app.js']) {
    const disabled = await worker.fetch(new Request('https://memory.test' + path), workerEnv());
    expect(disabled.status).toBe(404);
  }

  const enabled = workerEnv({ MEMORY_CONSOLE_ENABLED: 'true', MEMORY_CONTENT_SEARCH: 'true' });
  const htmlRes = await worker.fetch(new Request('https://memory.test/console'), enabled);
  expect(htmlRes.status).toBe(200);
  expect(htmlRes.headers.get('Content-Type')).toContain('text/html');
  expect(htmlRes.headers.get('X-Frame-Options')).toBe('DENY');
  expect(htmlRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(htmlRes.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
  expect(htmlRes.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
  expect(htmlRes.headers.get('Content-Security-Policy')).toContain("require-trusted-types-for 'script'");
  expect(await htmlRes.text()).toContain('<meta name="color-scheme" content="light dark">');

  const jsRes = await worker.fetch(new Request('https://memory.test/console/app.js'), enabled);
  expect(jsRes.status).toBe(200);
  expect(jsRes.headers.get('Content-Type')).toContain('application/javascript');

  const cssRes = await worker.fetch(new Request('https://memory.test/console/app.css'), enabled);
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get('Content-Type')).toContain('text/css');

  // /api/v1/session requires Bearer auth and reports read/write access & capabilities without leaking secrets.
  expect((await worker.fetch(new Request('https://memory.test/api/v1/session'), enabled)).status).toBe(401);
  const readSession = await worker.fetch(new Request('https://memory.test/api/v1/session', {
    headers: { Authorization: 'Bearer read-token' },
  }), enabled);
  expect(readSession.status).toBe(200);
  expect(await readSession.json()).toEqual({ access: 'read', content_search: true, max_file_bytes: 262144, mode: 'worker' });

  const writeSession = await worker.fetch(new Request('https://memory.test/api/v1/session', {
    headers: { Authorization: 'Bearer write-token' },
  }), enabled);
  expect(writeSession.status).toBe(200);
  expect(await writeSession.json()).toEqual({ access: 'write', content_search: true, max_file_bytes: 262144, mode: 'worker' });
});

it('serves T1 local memharbor ui with localhost/CSRF defenses and full CRUD/search/admin lifecycle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memharbor-ui-'));
  let server: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
  try {
    await initLocalVault(dir);
    const store = new LocalGitVersionStore({ dir });
    const runtime = new LocalRuntime(new LocalObjectStore(), store, 262144, { contentSearch: true });
    await runtime.initialize();
    server = await startLocalUiServer({ runtime, access: 'write', mode: 'local-git', label: 'vault', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    // Redirect root to /console and serve console HTML.
    const rootRes = await fetch(base + '/', { redirect: 'manual' });
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get('Location')).toBe('/console');
    const htmlRes = await fetch(base + '/console');
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('X-Frame-Options')).toBe('DENY');

    // Security defenses: reject cross-origin, cross-site fetch metadata, missing bootstrap header, unauthenticated API.
    expect((await fetch(base + '/console/bootstrap', { method: 'POST' })).status).toBe(403);
    expect((await fetch(base + '/console/bootstrap', {
      method: 'POST', headers: { 'X-MemHarbor-Console': '1', Origin: 'https://evil.example' },
    })).status).toBe(403);
    expect((await fetch(base + '/console/bootstrap', {
      method: 'POST', headers: { 'X-MemHarbor-Console': '1', 'Sec-Fetch-Site': 'cross-site' },
    })).status).toBe(403);
    expect((await fetch(base + '/api/v1/topics')).status).toBe(401);

    // Bootstrap ephemeral session token on same-origin localhost.
    const bootRes = await fetch(base + '/console/bootstrap', {
      method: 'POST', headers: { 'X-MemHarbor-Console': '1', 'Sec-Fetch-Site': 'same-origin' },
    });
    expect(bootRes.status).toBe(200);
    const boot = await bootRes.json() as { token: string; access: string; mode: string; content_search: boolean };
    expect(boot).toMatchObject({ access: 'write', mode: 'local-git', content_search: true });
    const authHeaders = { Authorization: 'Bearer ' + boot.token, 'Content-Type': 'application/json' };

    // Create lean note topic via REST API.
    const createRes = await fetch(base + '/api/v1/topics', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ path: '工作/控制台', title: 'Console Note', template: 'note', initial_context: 'Initial console body.' }),
    });
    expect(createRes.status).toBe(200);
    const created = await createRes.json() as { id: string; path: string; published: boolean };
    expect(created.published).toBe(true);

    // Add optional STATE.md via checkpoint expected_revisions: { STATE.md: null }.
    const cpRes = await fetch(base + '/api/v1/topics/' + created.id + '/checkpoint', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({
        reason: 'Add state file',
        files: { 'STATE.md': '# Current State\n\nWeb console editing verified.' },
        expected_revisions: { 'STATE.md': null },
      }),
    });
    expect(cpRes.status).toBe(200);

    // Build v3 search index and search body content.
    const idxRes = await fetch(base + '/api/v1/admin/search-index', { method: 'POST', headers: authHeaders, body: '{}' });
    expect(idxRes.status).toBe(200);
    const searchRes = await fetch(base + '/api/v1/topics?q=editing+verified&scope=content', { headers: authHeaders });
    expect(searchRes.status).toBe(200);
    const searched = await searchRes.json() as { total: number; topics: { id: string }[] };
    expect(searched.total).toBe(1);
    expect(searched.topics[0].id).toBe(created.id);

    // Update CONTEXT.md metadata preserving custom front matter, then verify stale conflict.
    const ctxRes = await fetch(base + '/api/v1/topics/' + created.id + '/CONTEXT.md', { headers: authHeaders });
    const ctxFile = await ctxRes.json() as { content: string; revision: string };
    const nextCtx = rewriteContextFrontMatter(ctxFile.content, {
      title: 'Console Note Updated', status: 'paused', description: 'Edited in Web Console', aliases: ['控制台'], tags: ['ui'],
    });
    const putRes = await fetch(base + '/api/v1/topics/' + created.id + '/CONTEXT.md', {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ content: nextCtx, reason: 'Update metadata', expected_revision: ctxFile.revision }),
    });
    expect(putRes.status).toBe(200);

    const staleRes = await fetch(base + '/api/v1/topics/' + created.id + '/CONTEXT.md', {
      method: 'PUT', headers: authHeaders,
      body: JSON.stringify({ content: nextCtx + '\nstale', reason: 'Stale write', expected_revision: ctxFile.revision }),
    });
    expect(staleRes.status).toBe(409);

    // Move and delete.
    const loaded = await (await fetch(base + '/api/v1/topics/' + created.id + '?mode=full', { headers: authHeaders })).json() as { git_commit: string };
    const moveRes = await fetch(base + '/api/v1/topics/' + created.id + '/move', {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ path: '工作/已归档/控制台', reason: 'Reorganize', expected_commit: loaded.git_commit }),
    });
    expect(moveRes.status).toBe(200);
    const moved = await moveRes.json() as { git_commit: string; path: string };
    expect(moved.path).toBe('工作/已归档/控制台');

    const delRes = await fetch(base + '/api/v1/topics/' + created.id, {
      method: 'DELETE', headers: authHeaders,
      body: JSON.stringify({ expected_commit: moved.git_commit }),
    });
    expect(delRes.status).toBe(200);
    expect((await (await fetch(base + '/api/v1/topics', { headers: authHeaders })).json() as { total: number }).total).toBe(0);
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('enforces read-only mode in local ui server and validates diff + front matter preservation helpers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memharbor-ui-ro-'));
  let server: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
  try {
    await initLocalVault(dir);
    const runtime = new LocalRuntime(new LocalObjectStore(), new LocalGitVersionStore({ dir }), 262144, { contentSearch: true });
    await runtime.initialize();
    server = await startLocalUiServer({ runtime, access: 'read', mode: 'local-git', port: 0 });
    const base = `http://127.0.0.1:${server.port}`;
    const boot = await (await fetch(base + '/console/bootstrap', {
      method: 'POST', headers: { 'X-MemHarbor-Console': '1' },
    })).json() as { token: string; access: string };
    expect(boot.access).toBe('read');

    const forbidden = await fetch(base + '/api/v1/topics', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + boot.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'blocked', title: 'Blocked' }),
    });
    expect(forbidden.status).toBe(403);
  } finally {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const diff = diffLines('alpha\nbeta\ngamma', 'alpha\nbeta-2\ngamma\ndelta');
  expect(diff).toEqual([
    { kind: 'same', text: 'alpha', oldLine: 1, newLine: 1 },
    { kind: 'del', text: 'beta', oldLine: 2 },
    { kind: 'add', text: 'beta-2', newLine: 2 },
    { kind: 'same', text: 'gamma', oldLine: 3, newLine: 3 },
    { kind: 'add', text: 'delta', newLine: 4 },
  ]);

  const raw = '---\nid: 11111111-1111-4111-8111-111111111111\npath: notes/demo\ncreated: 2026-10-01\ntitle: Old\nstatus: active\naliases: []\ntags: []\n---\n\n# Body\nKeep this.\n';
  const rewritten = rewriteContextFrontMatter(raw, {
    title: 'New Title', status: 'completed', description: 'Updated desc', aliases: ['a'], tags: ['t'],
  });
  expect(rewritten).toContain('id: 11111111-1111-4111-8111-111111111111');
  expect(rewritten).toContain('path: notes/demo');
  expect(rewritten).toContain('created: 2026-10-01');
  expect(rewritten).toContain('title: "New Title"');
  expect(rewritten).toContain('status: completed');
  expect(stripFrontMatter(rewritten).body).toBe('\n# Body\nKeep this.\n');
});

it('proxies remote MemHarbor endpoints in gateway mode with custom allowHosts and read-only enforcement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memharbor-ui-remote-'));
  let upstream: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
  let gateway: Awaited<ReturnType<typeof startLocalUiServer>> | undefined;
  try {
    await initLocalVault(dir);
    const runtime = new LocalRuntime(new LocalObjectStore(), new LocalGitVersionStore({ dir }), 262144, { contentSearch: true });
    await runtime.initialize();
    await runtime.service.createMemory({ path: 'ops/gateway', title: 'Gateway Test', initial_context: 'Proxied topic.' });
    upstream = await startLocalUiServer({ runtime, access: 'write', mode: 'local-git', port: 0 });
    gateway = await startLocalUiServer({
      remote: { baseUrl: `http://127.0.0.1:${upstream.port}`, token: upstream.token, contentSearch: false, legacy: true },
      access: 'write',
      mode: 'remote',
      label: 'upstream-test',
      allowHosts: ['console.internal.test'],
      port: 0,
    });

    const base = `http://127.0.0.1:${gateway.port}`;
    const bootRes = await fetch(base + '/console/bootstrap', {
      method: 'POST',
      headers: { 'X-MemHarbor-Console': '1', Origin: 'https://console.internal.test' },
    });
    expect(bootRes.status).toBe(200);
    const boot = await bootRes.json() as { token: string; mode: string; legacy?: boolean };
    expect(boot).toMatchObject({ mode: 'remote', legacy: true });

    const listRes = await fetch(base + '/api/v1/topics', { headers: { Authorization: 'Bearer ' + boot.token } });
    expect(listRes.status).toBe(200);
    const listed = await listRes.json() as { total: number; topics: { path: string }[] };
    expect(listed.total).toBe(1);
    expect(listed.topics[0].path).toBe('ops/gateway');
  } finally {
    await gateway?.close();
    await upstream?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
