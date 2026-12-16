import { it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { LocalGitVersionStore, initLocalVault, EMPTY_COMMIT } from '../src/local/git-store';
import { LocalRuntime } from '../src/local/runtime';
import { LocalObjectStore } from '../src/store/local';
import { MemoryService } from '../src/memory/service';
import { GitHubVersionStore } from '../src/github/client';
import { parseContext, moveContext } from '../src/memory/parser';
import { searchKey, stem } from '../src/memory/content-search';
import { readSnapshot } from '../src/r2/snapshot';
import { fakeGitHub } from '../scripts/fake-github.mjs';
import { Objects, Versions } from './fakes';

function makeTempDir(prefix = 'memharbor-p0p1-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(dir: string, ...args: string[]) {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@local', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@local' },
  });
}

it('supports full LocalGitVersionStore lifecycle from unborn repo with working-tree sync and conflict safety', async () => {
  const dir = makeTempDir();
  try {
    const initialized = await initLocalVault(dir);
    expect(initialized.created).toBe(true);
    const store = new LocalGitVersionStore({ dir });
    expect(await store.head()).toBe(EMPTY_COMMIT);

    const objects = new LocalObjectStore();
    const runtime = new LocalRuntime(objects, store, 262144, { contentSearch: true });
    await runtime.initialize();
    expect((await runtime.service.listMemories()).total).toBe(0);

    // Keep an unrelated user file untouched throughout all mutations.
    writeFileSync(join(dir, 'README.md'), '# My Vault\n', 'utf8');

    const created = await runtime.service.createMemory({
      path: '工作/本地库',
      title: 'Local Git Memory',
      files: { 'CONTEXT.md': 'Persistent local memory.', 'STATE.md': '# State\n\nDeploying v1.' },
    });
    expect(created.published).toBe(true);
    expect(existsSync(join(dir, '工作/本地库/CONTEXT.md'))).toBe(true);
    expect(readFileSync(join(dir, '工作/本地库/STATE.md'), 'utf8')).toContain('Deploying v1.');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# My Vault\n');
    expect(git(dir, 'status', '--porcelain', '工作/本地库')).toBe('');

    // Uncommitted local modification to a target file must conflict rather than clobber.
    writeFileSync(join(dir, '工作/本地库/STATE.md'), '# State\n\nUncommitted hand edit', 'utf8');
    const current = await runtime.service.readMemoryFile({ topic: created.id, file: 'STATE.md' });
    await expect(runtime.service.updateMemory({
      topic: created.id, file: 'STATE.md', content: '# State\n\nAgent edit',
      expected_revision: current.revision, reason: 'conflict test',
    })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(readFileSync(join(dir, '工作/本地库/STATE.md'), 'utf8')).toContain('Uncommitted hand edit');

    // External git commit is picked up automatically on the next read.
    git(dir, 'add', '工作/本地库/STATE.md');
    git(dir, 'commit', '-m', 'external hand edit');
    const refreshed = await runtime.service.readMemoryFile({ topic: created.id, file: 'STATE.md' });
    expect(refreshed.content).toContain('Uncommitted hand edit');

    // Move and delete keep working tree and Git index clean.
    const moved = await runtime.service.moveMemory({
      topic: created.id, path: '工作/归档/本地库', expected_commit: refreshed.git_commit, reason: 'reorganize',
    });
    expect(moved.published).toBe(true);
    expect(existsSync(join(dir, '工作/本地库/CONTEXT.md'))).toBe(false);
    expect(existsSync(join(dir, '工作/归档/本地库/CONTEXT.md'))).toBe(true);

    const deleted = await runtime.service.deleteMemory(created.id, moved.git_commit);
    expect(deleted.published).toBe(true);
    expect(existsSync(join(dir, '工作/归档/本地库/CONTEXT.md'))).toBe(false);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('# My Vault\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('runs CLI init, doctor, --vault --check and persists across stdio MCP restarts without GitHub', async () => {
  const dir = join(makeTempDir(), 'vault');
  try {
    const init = spawnSync(process.execPath, ['dist/local/main.mjs', 'init', dir, '--client', 'codex'], {
      encoding: 'utf8', timeout: 15000,
    });
    expect(init.status).toBe(0);
    expect(init.stdout).toContain('[mcp_servers.memharbor]');
    expect(init.stdout).toContain('--vault');

    const check = spawnSync(process.execPath, ['dist/local/main.mjs', '--vault', dir, '--check'], {
      encoding: 'utf8', timeout: 15000,
    });
    expect(check.status).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({ ready: true, mode: 'local-git', read_verified: true });

    const connect = async () => {
      const client = new Client({ name: 'local-git-stdio-test', version: '1' });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/local/main.mjs', '--vault', dir],
        env: { PATH: process.env.PATH ?? '', MEMORY_ACCESS: 'write' },
        stderr: 'pipe',
      });
      await client.connect(transport);
      return { client, transport };
    };

    let topicId = '';
    const first = await connect();
    try {
      const created = await first.client.callTool({
        name: 'create_memory',
        arguments: { path: 'notes/setup', title: 'Setup Guide', template: 'note', initial_context: 'Deploying local vault works offline.' },
      });
      expect(created.isError).toBeFalsy();
      topicId = (created.structuredContent as { id: string }).id;
      // Default-on content search builds in background; wait briefly and search using stemmed term.
      let found;
      for (let i = 0; i < 20; i++) {
        found = await first.client.callTool({ name: 'search_memories', arguments: { query: 'deploy offline', scope: 'content' } });
        if (!found.isError) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(found?.isError).toBeFalsy();
      expect((found?.structuredContent as { total: number }).total).toBe(1);
    } finally {
      await first.client.close();
      await first.transport.close();
    }

    // Fresh process reads back the persisted commit and note template.
    const second = await connect();
    try {
      const loaded = await second.client.callTool({ name: 'load_context', arguments: { topic: topicId, mode: 'full' } });
      expect(loaded.isError).toBeFalsy();
      const body = loaded.structuredContent as { files: Record<string, string>; missing?: string[] };
      expect(Object.keys(body.files)).toEqual(['CONTEXT.md']);
      expect(body.missing).toEqual(['STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md']);
    } finally {
      await second.client.close();
      await second.transport.close();
    }

    const doctor = spawnSync(process.execPath, ['dist/local/main.mjs', 'doctor', '--vault', dir], {
      encoding: 'utf8', timeout: 15000,
    });
    expect(doctor.status).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true, mode: 'local-git', topics: 1, content_search: true, search_ready: true });
  } finally {
    rmSync(join(dir, '..'), { recursive: true, force: true });
  }
});

it('upgrades v3 content search with stemming, cross-block recall, quorum matching, status preference and ETag tamper checks', async () => {
  expect(stem('deploying')).toBe('deploy');
  expect(stem('decisions')).toBe('decision');
  expect(stem('retries')).toBe('retry');
  expect(stem('catap')).toBe('catap');

  const objects = new Objects(), versions = new Versions();
  const service = new MemoryService(objects, versions, 262144, undefined, { contentSearch: true });
  const active = await service.createMemory({
    path: 'infra/network',
    title: 'Network',
    status: 'active',
    files: {
      'CONTEXT.md': 'Deploying edge proxies across regions.',
      'DECISIONS.md': '# Decisions\n\nRetries use exponential backoff for timeout recovery.',
    },
  });
  const archived = await service.createMemory({
    path: 'infra/legacy-network',
    title: 'Legacy Network',
    status: 'archived',
    files: {
      'CONTEXT.md': 'Deploying edge proxies across regions.',
      'DECISIONS.md': '# Decisions\n\nRetries use exponential backoff for timeout recovery.',
    },
  });
  await service.buildSearchIndex();

  // Stemming + status preference (active beats archived on identical match).
  const stemmed = await service.searchMemories({ query: 'deploy proxy', scope: 'content' });
  expect(stemmed.topics.map(t => t.id)).toEqual([active.id, archived.id]);

  // Cross-block matching across CONTEXT.md and DECISIONS.md in the same topic.
  const cross = await service.searchMemories({ query: 'regions backoff', scope: 'content', include_archived: false });
  expect(cross.topics.map(t => t.id)).toEqual([active.id]);
  const crossMatches = (cross.topics[0] as { matches?: unknown[] }).matches;
  expect(crossMatches?.length).toBeGreaterThanOrEqual(2);

  // 3+ term quorum partial match (2 of 3 terms match) recalls the topic without matching 2-term noise.
  const partial = await service.searchMemories({ query: 'backoff timeout unrelated', scope: 'content', include_archived: false });
  expect(partial.topics.map(t => t.id)).toEqual([active.id]);
  expect((await service.searchMemories({ query: 'backoff unrelated', scope: 'content' })).total).toBe(0);

  // ETag-cached read still catches tampering when the stored index object is modified.
  const { snapshot } = await readSnapshot(objects);
  const key = searchKey(snapshot.git_commit);
  const corrupted = JSON.parse((await objects.get(key))!.content);
  corrupted.postings.backoff = [999, 1];
  await objects.put(key, JSON.stringify(corrupted));
  await expect(service.searchMemories({ query: 'backoff', scope: 'content' }))
    .rejects.toMatchObject({ code: 'PUBLISH_ERROR', details: { component: 'search_index' } });
});

it('reuses post-commit snapshot on GitHub writes without a second full tree fetch and respects headTtlMs', async () => {
  const github = fakeGitHub();
  let treeCalls = 0, headCalls = 0;
  const objects = new Objects();
  const versions = new GitHubVersionStore({
    owner: 'test-owner', repo: 'test-memory', branch: 'main', token: 'fake-github', cache: objects,
  }, (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path.includes('/git/trees/') && (!init?.method || init.method === 'GET')) treeCalls++;
    if (path.includes('/git/ref/')) headCalls++;
    return github.fetch(new Request(url, init));
  });
  const service = new MemoryService(objects, versions);
  const created = await service.createMemory({ path: 'fast/write', title: 'Fast Write' });
  expect(created.published).toBe(true);
  // createMemory reads the tree ONCE before commit; post-commit publication reuses the committed snapshot.
  expect(treeCalls).toBe(1);

  const state = await service.readMemoryFile({ topic: created.id, file: 'STATE.md' });
  treeCalls = 0;
  const updated = await service.updateMemory({
    topic: created.id, file: 'STATE.md', content: 'Updated fast', expected_revision: state.revision, reason: 'fast',
  });
  expect(updated.published).toBe(true);
  expect(treeCalls).toBe(1);
  expect((await service.loadContext({ topic: created.id })).files['STATE.md']).toBe('Updated fast');

  // LocalRuntime headTtlMs avoids repeated HEAD checks within the TTL window.
  const localObjects = new LocalObjectStore();
  const runtime = new LocalRuntime(localObjects, versions, 262144, { headTtlMs: 60_000 });
  await runtime.initialize();
  headCalls = 0;
  await runtime.service.listMemories();
  await runtime.service.listMemories();
  await runtime.service.resolveMemory({ path: 'fast/write' });
  expect(headCalls).toBe(1);
});

it('preserves custom Obsidian-style front matter fields across parse, publish, move and vault lint, and supports lean note template', async () => {
  const objects = new Objects(), versions = new Versions();
  const service = new MemoryService(objects, versions);
  const created = await service.createMemory({
    path: 'notes/obsidian',
    title: 'Obsidian Note',
    template: 'note',
    initial_context: 'Lean note body.',
  });
  expect(created.published).toBe(true);
  const loaded = await service.loadContext({ topic: created.id, mode: 'full' });
  expect(Object.keys(loaded.files)).toEqual(['CONTEXT.md']);
  expect(loaded.missing).toEqual(['STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md']);

  const withCustom = loaded.files['CONTEXT.md'].replace(
    'status: active\n',
    'status: active\ncreated: 2026-10-01\ncssclasses:\n  - memory-note\nauthor: alice\n',
  );
  expect(parseContext('notes/obsidian', withCustom)).toMatchObject({ id: created.id, title: 'Obsidian Note' });
  const updated = await service.updateMemory({
    topic: created.id, file: 'CONTEXT.md', content: withCustom,
    expected_revision: loaded.revisions['CONTEXT.md'], reason: 'Add custom front matter',
  });
  expect(updated.published).toBe(true);

  const moved = await service.moveMemory({
    topic: created.id, path: 'notes/moved', expected_commit: updated.git_commit, reason: 'Move note',
  });
  expect(moved.published).toBe(true);
  const movedContent = (await service.readMemoryFile({ topic: created.id, file: 'CONTEXT.md' })).content;
  expect(movedContent).toContain('created: 2026-10-01');
  expect(movedContent).toContain('author: alice');
  expect(moveContext(withCustom, 'notes/other')).toContain('cssclasses:');

  // Public index stays strictly whitelisted and never leaks custom fields.
  const pub = await service.publicIndex();
  expect(Object.keys(pub.topics[0]).sort()).toEqual(['aliases', 'path', 'status', 'tags', 'title', 'updated_at']);

  // Bundled vault.mjs lint warns on custom fields instead of failing the topic.
  const dir = makeTempDir();
  try {
    mkdirSync(join(dir, 'notes/moved'), { recursive: true });
    writeFileSync(join(dir, 'notes/moved/CONTEXT.md'), movedContent, 'utf8');
    const lint = JSON.parse(execFileSync(process.execPath, [
      join(__dirname, '../plugins/memharbor/skills/memharbor/scripts/vault.mjs'), 'lint', dir,
    ], { encoding: 'utf8' }));
    expect(lint.ok).toBe(true);
    expect(lint.topics).toBe(1);
    expect(lint.warnings).toEqual([{ path: 'notes/moved/CONTEXT.md', reason: 'custom_fields', fields: ['created', 'cssclasses', 'author'] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
