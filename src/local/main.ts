import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../mcp/server';
import { GitHubVersionStore } from '../github/client';
import { LocalObjectStore } from '../store/local';
import { LocalRuntime } from './runtime';
import { LocalGitVersionStore, initLocalVault } from './git-store';
import { startLocalUiServer } from './ui-server';
import { flag } from '../config';
import { MemoryError, safeError } from '../domain/errors';
import { syntheticVersions } from './synthetic';

function number(name: string, fallback: number, max: number, min = 1) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new MemoryError('INVALID_CONTENT', 'Invalid local capacity configuration.');
  return value;
}

function clientConfigSnippet(client: string, vault: string, access: 'read' | 'write') {
  const entry = fileURLToPath(import.meta.url);
  const server = { command: process.execPath, args: [entry, '--vault', vault], env: { MEMORY_ACCESS: access } };
  if (client === 'codex') {
    return `# Merge into your Codex config.toml (~/.codex/config.toml):
[mcp_servers.memharbor]
command = ${JSON.stringify(server.command)}
args = ${JSON.stringify(server.args)}
env = { MEMORY_ACCESS = ${JSON.stringify(access)} }`;
  }
  const label = client === 'cursor' ? 'Cursor (.cursor/mcp.json or ~/.cursor/mcp.json)' : 'Claude Code (~/.claude.json or .mcp.json)';
  return `# Merge into ${label}:
${JSON.stringify({ mcpServers: { memharbor: server } }, null, 2)}`;
}

async function runInit(args: string[]) {
  let target: string | undefined;
  let client = 'all';
  let access: 'read' | 'write' = 'write';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--client') {
      const next = args[++i];
      if (!next || !['codex', 'claude-code', 'cursor', 'all'].includes(next))
        throw new MemoryError('INVALID_CONTENT', 'Use --client codex|claude-code|cursor|all.');
      client = next;
    } else if (arg === '--read-only') {
      access = 'read';
    } else if (arg === '--write') {
      access = 'write';
    } else if (arg.startsWith('-')) {
      throw new MemoryError('INVALID_CONTENT', 'Unknown init option: ' + arg);
    } else if (!target) {
      target = arg;
    } else {
      throw new MemoryError('INVALID_CONTENT', 'Unexpected init argument.');
    }
  }
  const dir = resolve(target ?? join(homedir(), 'memharbor-vault'));
  const initialized = await initLocalVault(dir);
  const store = new LocalGitVersionStore({ dir: initialized.dir });
  const objects = new LocalObjectStore();
  const runtime = new LocalRuntime(objects, store, 262144, { contentSearch: true });
  await runtime.initialize();
  const listed = await runtime.service.listMemories({ limit: 1 });
  const targets = client === 'all' ? ['codex', 'claude-code', 'cursor'] : [client];
  console.log(`MemHarbor local Git vault ${initialized.created ? 'initialized' : 'ready'}: ${initialized.dir} (branch: ${initialized.branch}, topics: ${listed.total})`);
  if (listed.skipped_topics) console.log(`Note: ${listed.skipped_topics} topic(s) were skipped due to invalid format. Run "doctor" to inspect.`);
  console.log('');
  for (const name of targets) {
    console.log(clientConfigSnippet(name, initialized.dir, access));
    console.log('');
  }
}

async function runDoctor(args: string[]) {
  let vault = process.env.MEMHARBOR_VAULT;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--vault') {
      vault = args[++i];
      if (!vault) throw new MemoryError('INVALID_CONTENT', '--vault requires a directory path.');
    } else {
      throw new MemoryError('INVALID_CONTENT', 'Usage: doctor [--vault <dir>]');
    }
  }
  const access = process.env.MEMORY_ACCESS ?? 'read';
  if (access !== 'read' && access !== 'write') throw new MemoryError('INVALID_CONTENT', 'MEMORY_ACCESS must be read or write.');
  const contentSearch = flag(process.env.MEMORY_CONTENT_SEARCH, true);
  if (vault) {
    const dir = resolve(vault);
    if (!existsSync(dir)) {
      console.log(JSON.stringify({ ok: false, mode: 'local-git', vault: dir, reason: 'vault_not_found' }));
      process.exitCode = 1; return;
    }
    const maxBytes = number('MAX_FILE_BYTES', 262144, 262144);
    const objects = new LocalObjectStore(number('MEMORY_LOCAL_CACHE_BYTES', 32 * 1024 * 1024, 256 * 1024 * 1024));
    const versions = new LocalGitVersionStore({ dir, maxBytes, maxSnapshotBytes: number('MEMORY_SNAPSHOT_BYTES', 8 * 1024 * 1024, 64 * 1024 * 1024) });
    const runtime = new LocalRuntime(objects, versions, maxBytes, { contentSearch });
    const reconciled = await runtime.core.reconcileAll();
    const listed = await runtime.core.listMemories({ limit: 1 });
    let searchReady = false;
    if (contentSearch) {
      await runtime.core.buildSearchIndex();
      searchReady = true;
    }
    console.log(JSON.stringify({
      ok: true, mode: 'local-git', vault: dir, access, git_commit: reconciled.git_commit,
      topics: listed.total, skipped_topics: reconciled.skipped?.length ?? 0,
      ...(reconciled.skipped?.length ? { skipped: reconciled.skipped } : {}),
      content_search: contentSearch, search_ready: searchReady,
    }));
    return;
  }
  const missing = ['GITHUB_OWNER', 'GITHUB_REPO', 'GITHUB_TOKEN'].filter(key => !process.env[key]);
  if (missing.length) {
    console.log(JSON.stringify({ ok: false, mode: 'github', missing, hint: 'Pass --vault <dir> (or run "init") for local Git mode, or configure GitHub env vars.' }));
    process.exitCode = 1; return;
  }
  const maxBytes = number('MAX_FILE_BYTES', 262144, 262144);
  const objects = new LocalObjectStore(number('MEMORY_LOCAL_CACHE_BYTES', 32 * 1024 * 1024, 256 * 1024 * 1024));
  const versions = new GitHubVersionStore({
    owner: process.env.GITHUB_OWNER!, repo: process.env.GITHUB_REPO!,
    branch: process.env.GITHUB_BRANCH ?? 'main', token: process.env.GITHUB_TOKEN!, maxBytes, cache: objects,
    maxCacheBytes: number('MEMORY_GITHUB_CACHE_BYTES', 4 * 1024 * 1024, 64 * 1024 * 1024),
    maxSnapshotBytes: number('MEMORY_SNAPSHOT_BYTES', 8 * 1024 * 1024, 64 * 1024 * 1024),
  });
  const runtime = new LocalRuntime(objects, versions, maxBytes, { contentSearch });
  const reconciled = await runtime.core.reconcileAll();
  const listed = await runtime.core.listMemories({ limit: 1 });
  console.log(JSON.stringify({
    ok: true, mode: 'github', access, git_commit: reconciled.git_commit,
    topics: listed.total, skipped_topics: reconciled.skipped?.length ?? 0,
    content_search: contentSearch, write_verified: false,
  }));
}

async function runUi(args: string[]) {
  let vault = process.env.MEMHARBOR_VAULT;
  let remoteUrl = process.env.MEMHARBOR_BASE_URL;
  let credentialsPath: string | undefined;
  let demo = false;
  let host = process.env.MEMHARBOR_UI_HOST ?? '127.0.0.1';
  const allowHosts: string[] = [];
  let port = Number(process.env.MEMHARBOR_UI_PORT ?? 3777);
  let readOnly = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--vault') {
      vault = args[++i];
      if (!vault) throw new MemoryError('INVALID_CONTENT', '--vault requires a directory path.');
    } else if (arg === '--remote') {
      remoteUrl = args[++i];
      if (!remoteUrl) throw new MemoryError('INVALID_CONTENT', '--remote requires an https/http base URL.');
    } else if (arg === '--credentials') {
      credentialsPath = args[++i];
      if (!credentialsPath) throw new MemoryError('INVALID_CONTENT', '--credentials requires a JSON file path.');
    } else if (arg === '--host') {
      host = args[++i];
      if (!host) throw new MemoryError('INVALID_CONTENT', '--host requires an IP address.');
    } else if (arg === '--allow-host') {
      const next = args[++i];
      if (!next) throw new MemoryError('INVALID_CONTENT', '--allow-host requires a hostname.');
      allowHosts.push(next);
    } else if (arg === '--port') {
      port = Number(args[++i]);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535)
        throw new MemoryError('INVALID_CONTENT', '--port must be an integer from 0 to 65535.');
    } else if (arg === '--read-only') {
      readOnly = true;
    } else if (arg === '--demo') {
      demo = true;
    } else {
      throw new MemoryError('INVALID_CONTENT', 'Usage: ui [--vault <dir> | --remote <url> [--credentials <file>] | --demo] [--host 127.0.0.1] [--allow-host <name>] [--port 3777] [--read-only]');
    }
  }
  const envAccess = process.env.MEMORY_ACCESS;
  if (envAccess && envAccess !== 'read' && envAccess !== 'write')
    throw new MemoryError('INVALID_CONTENT', 'MEMORY_ACCESS must be read or write.');
  const access: 'read' | 'write' = readOnly ? 'read' : (envAccess as 'read' | 'write' | undefined) ?? 'write';

  if (remoteUrl && !demo) {
    let token = process.env.MEMHARBOR_TOKEN
      ?? (access === 'write' ? process.env.MEMORY_WRITE_TOKEN : process.env.MEMORY_READ_TOKEN)
      ?? process.env.MEMORY_READ_TOKEN;
    if (!token && credentialsPath) {
      const creds = JSON.parse(readFileSync(resolve(credentialsPath), 'utf8')) as Record<string, string>;
      token = (access === 'write' ? creds.MEMORY_WRITE_TOKEN : creds.MEMORY_READ_TOKEN) ?? creds.MEMORY_READ_TOKEN;
    }
    if (!token) {
      console.error(JSON.stringify({ error: 'CONFIGURATION', missing: ['MEMHARBOR_TOKEN / MEMORY_WRITE_TOKEN / --credentials'] }));
      process.exitCode = 1; return;
    }
    const base = remoteUrl.replace(/\/+$/, '');
    let remoteAccess: 'read' | 'write' = access;
    let contentSearch = false;
    let maxFileBytes = 262144;
    let legacy = false;
    const sessionRes = await fetch(base + '/api/v1/session', { headers: { Authorization: 'Bearer ' + token } });
    if (sessionRes.ok) {
      const info = await sessionRes.json() as { access: 'read' | 'write'; content_search: boolean; max_file_bytes: number };
      remoteAccess = readOnly ? 'read' : info.access;
      contentSearch = Boolean(info.content_search);
      maxFileBytes = info.max_file_bytes ?? 262144;
    } else if (sessionRes.status === 404) {
      const probe = await fetch(base + '/api/v1/topics?limit=1', { headers: { Authorization: 'Bearer ' + token } });
      if (!probe.ok) throw new MemoryError('UNAUTHORIZED', 'Remote MemHarbor authentication failed.');
      legacy = true;
    } else {
      throw new MemoryError('UNAUTHORIZED', 'Remote MemHarbor authentication failed.');
    }
    const label = new URL(base).host;
    const server = await startLocalUiServer({
      remote: { baseUrl: base, token, contentSearch, maxFileBytes, legacy },
      access: remoteAccess, mode: 'remote', label, host, allowHosts, port,
    });
    console.log(`MemHarbor Web Console (remote -> ${label}, ${remoteAccess}${legacy ? ', legacy-compat' : ''}) listening on ${server.url}`);
    if (allowHosts.length) console.log('Also accessible via: ' + allowHosts.map(h => `http://${h}:${server.port}/console`).join(', '));
    return;
  }

  const localGit = !demo && Boolean(vault);
  const missing = ['GITHUB_OWNER', 'GITHUB_REPO', 'GITHUB_TOKEN'].filter(key => !process.env[key]);
  if (!demo && !localGit && missing.length) {
    console.error(JSON.stringify({
      error: 'CONFIGURATION', missing,
      hint: 'Pass --vault <dir>, --remote <url> [--credentials <file>], --demo, or set GitHub env vars.',
    }));
    process.exitCode = 1; return;
  }

  const maxBytes = number('MAX_FILE_BYTES', 262144, 262144);
  const objects = new LocalObjectStore(number('MEMORY_LOCAL_CACHE_BYTES', 32 * 1024 * 1024, 256 * 1024 * 1024));
  const maxSnapshotBytes = number('MEMORY_SNAPSHOT_BYTES', 8 * 1024 * 1024, 64 * 1024 * 1024);
  const versions = demo
    ? await syntheticVersions()
    : localGit
      ? new LocalGitVersionStore({ dir: vault!, maxBytes, maxSnapshotBytes, cache: objects })
      : new GitHubVersionStore({
          owner: process.env.GITHUB_OWNER!, repo: process.env.GITHUB_REPO!,
          branch: process.env.GITHUB_BRANCH ?? 'main', token: process.env.GITHUB_TOKEN!, maxBytes, cache: objects,
          maxCacheBytes: number('MEMORY_GITHUB_CACHE_BYTES', 4 * 1024 * 1024, 64 * 1024 * 1024),
          maxSnapshotBytes,
        });
  const contentSearch = flag(process.env.MEMORY_CONTENT_SEARCH, true);
  const headTtlMs = number('MEMORY_HEAD_TTL_MS', 0, 300_000, 0);
  const runtime = new LocalRuntime(objects, versions, maxBytes, {
    contentSearch,
    headTtlMs,
    searchLimits: { inputBytes: 4 * 1024 * 1024, outputBytes: 8 * 1024 * 1024, blocks: 10000 },
  }, result => console.error(JSON.stringify({ result })));
  await runtime.initialize();
  const mode = demo ? 'demo' : localGit ? 'local-git' : 'github';
  const label = demo ? 'synthetic' : localGit ? basename(resolve(vault!)) : `${process.env.GITHUB_OWNER}/${process.env.GITHUB_REPO}`;
  const server = await startLocalUiServer({ runtime, access, mode, label, host, allowHosts, port });
  console.log(`MemHarbor Web Console (${mode}, ${access}) listening on ${server.url}`);
  if (allowHosts.length) console.log('Also accessible via: ' + allowHosts.map(h => `http://${h}:${server.port}/console`).join(', '));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    console.log(`MemHarbor local CLI, Web Console & stdio MCP server (Node.js 22+)

Usage:
  memharbor init [dir] [--client codex|claude-code|cursor|all] [--read-only]
  memharbor ui [--vault <dir>] [--port 3777] [--read-only] [--demo]
  memharbor doctor [--vault <dir>]
  memharbor --vault <dir> [--check]
  memharbor [--demo] [--check]

Modes:
  ui             Start a localhost-only (127.0.0.1) Web Console to browse, search, edit and manage memories.
  --vault <dir>  Use a local Git memory vault directly (or set MEMHARBOR_VAULT). No GitHub PAT or cloud account required.
  --demo         Temporary synthetic data; no GitHub credentials or persistent storage.
  --check        Check configuration and repository reads, then exit; does not verify writes.
  --help         Show this help.

Environment:
  MEMHARBOR_VAULT          Path to a local Git memory vault (alternative to --vault).
  GITHUB_OWNER/REPO/TOKEN  GitHub mode credentials (used when --vault / --demo are omitted).
  GITHUB_BRANCH            GitHub branch (default: main).
  MEMORY_ACCESS            read (default for stdio) or write (default for ui unless --read-only).
  MEMORY_CONTENT_SEARCH    true (default for local T1) or false.
  MEMORY_HEAD_TTL_MS       Optional HEAD refresh cache window in ms (default: 0).`);
    return;
  }
  if (args[0] === 'init') return runInit(args.slice(1));
  if (args[0] === 'doctor') return runDoctor(args.slice(1));
  if (args[0] === 'ui') return runUi(args.slice(1));

  let demo = false, check = false;
  let vault = process.env.MEMHARBOR_VAULT;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--demo') demo = true;
    else if (arg === '--check') check = true;
    else if (arg === '--vault') {
      vault = args[++i];
      if (!vault) throw new MemoryError('INVALID_CONTENT', '--vault requires a directory path.');
    } else {
      throw new MemoryError('INVALID_CONTENT', 'Use init, doctor, --vault <dir>, --demo, or --check.');
    }
  }
  if (demo && vault && args.includes('--vault'))
    throw new MemoryError('INVALID_CONTENT', 'Use either --demo or --vault, not both.');

  const access = process.env.MEMORY_ACCESS ?? 'read';
  if (access !== 'read' && access !== 'write') throw new MemoryError('INVALID_CONTENT', 'MEMORY_ACCESS must be read or write.');

  const localGit = !demo && Boolean(vault);
  const missing = ['GITHUB_OWNER', 'GITHUB_REPO', 'GITHUB_TOKEN'].filter(key => !process.env[key]);
  if (!demo && !localGit && missing.length) {
    if (check) console.log(JSON.stringify({ ready: false, missing, write_verified: false }));
    else console.error(JSON.stringify({ error: 'CONFIGURATION', missing }));
    process.exitCode = 1; return;
  }

  const maxBytes = number('MAX_FILE_BYTES', 262144, 262144);
  const objects = new LocalObjectStore(number('MEMORY_LOCAL_CACHE_BYTES', 32 * 1024 * 1024, 256 * 1024 * 1024));
  const maxSnapshotBytes = number('MEMORY_SNAPSHOT_BYTES', 8 * 1024 * 1024, 64 * 1024 * 1024);
  const versions = demo
    ? await syntheticVersions()
    : localGit
      ? new LocalGitVersionStore({ dir: vault!, maxBytes, maxSnapshotBytes, cache: objects })
      : new GitHubVersionStore({
          owner: process.env.GITHUB_OWNER!, repo: process.env.GITHUB_REPO!,
          branch: process.env.GITHUB_BRANCH ?? 'main', token: process.env.GITHUB_TOKEN!, maxBytes, cache: objects,
          maxCacheBytes: number('MEMORY_GITHUB_CACHE_BYTES', 4 * 1024 * 1024, 64 * 1024 * 1024),
          maxSnapshotBytes,
        });
  const contentSearch = flag(process.env.MEMORY_CONTENT_SEARCH, true);
  const headTtlMs = number('MEMORY_HEAD_TTL_MS', 0, 300_000, 0);
  const runtime = new LocalRuntime(objects, versions, maxBytes, {
    contentSearch,
    headTtlMs,
    searchLimits: { inputBytes: 4 * 1024 * 1024, outputBytes: 8 * 1024 * 1024, blocks: 10000 },
  }, result => console.error(JSON.stringify({ result })));
  await runtime.initialize();
  if (check) {
    console.log(JSON.stringify({
      ready: true, synthetic: demo, ...(localGit ? { mode: 'local-git', vault: resolve(vault!) } : {}),
      read_verified: true, write_verified: false,
      note: localGit
        ? 'Local Git vault read verified; no commit performed during --check.'
        : 'No remote mutation performed; branch rules and actual write permission remain unverified.',
    }));
    return;
  }
  if (demo) console.error('Synthetic in-memory demo; no GitHub connection or persistent memory.');
  serveStdio(() => createServer(runtime.service, access), { onerror: () => console.error('MCP transport error.') });
}
main().catch(error => { console.error(JSON.stringify(safeError(error))); process.exitCode = 1; });
