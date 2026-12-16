import { it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext, parseContext } from '../src/memory/parser';
// @ts-expect-error The bundled Skill helper is plain JavaScript without declarations.
import { frontMatter } from '../plugins/memharbor/skills/memharbor/scripts/vault.mjs';
const script = join(__dirname, '../plugins/memharbor/skills/memharbor/scripts/vault.mjs');
function run(...args: string[]) {
  try { return { code: 0, result: JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' })) }; }
  catch (error) { const e = error as { status: number; stdout: string }; return { code: e.status, result: JSON.parse(e.stdout) }; }
}
function vault(build: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'memharbor-vault-'));
  try { build(root); return root; } catch (error) { rmSync(root, { recursive: true, force: true }); throw error; }
}
it('parses front matter written by the service YAML library', () => {
  const values = [
    { title: '网络: 配置 # 1', description: 'x'.repeat(200) + ' long folded description with "quotes" and \'apostrophes\'', aliases: ['a: b', '2024', 'yes'], tags: [] },
    { title: '2024', aliases: [], tags: ['- dash', '#hash'] },
  ];
  for (const value of values) {
    const content = makeContext({ id: '11111111-1111-4111-8111-111111111111', path: '工作/网络', status: 'active', ...value }, 'Body');
    const expected = parseContext('工作/网络', content);
    const { fields, error } = frontMatter(content);
    expect(error).toBeUndefined();
    expect({ ...fields, aliases: fields.aliases ?? [], tags: fields.tags ?? [] }).toEqual(expected);
  }
  expect(frontMatter('---\ntitle: |\n  block\n---\n').error).toBe('unsupported_yaml');
  expect(frontMatter('---\ntitle: 2024\n---\n').fields.title).toBe(2024);
});
it('creates topics, lints the vault and maintains INDEX.md', () => {
  const root = vault(() => {});
  try {
    expect(run('lint', root)).toMatchObject({ code: 0, result: { ok: true, topics: 0 } });
    const created = run('new', root, '工作/网络', '--title', '网络|基础', '--alias', '网络配置', '--tag', '网络');
    expect(created).toMatchObject({ code: 0, result: { ok: true, path: '工作/网络' } });
    expect(created.result.id).toMatch(/^[0-9a-f-]{36}$/);
    const context = readFileSync(join(root, '工作/网络/CONTEXT.md'), 'utf8');
    expect(parseContext('工作/网络', context)).toMatchObject({ id: created.result.id, title: '网络|基础', aliases: ['网络配置'] });
    expect(run('new', root, '工作/网络', '--title', 'Again').result.reason).toBe('already_exists');
    expect(run('new', root, 'bad name', '--title', 'X').result.reason).toBe('invalid_path');
    expect(run('index', root, '--check')).toMatchObject({ code: 1, result: { reason: 'stale_index' } });
    expect(run('index', root)).toMatchObject({ code: 0, result: { written: true, topics: 1 } });
    expect(readFileSync(join(root, 'INDEX.md'), 'utf8')).toContain('| 工作/网络 | 网络\\|基础 | active | ["网络配置"] | ["网络"] |');
    // An enabled index is regenerated with each new topic.
    expect(run('new', root, '个人', '--title', 'Personal').result.index).toMatchObject({ ok: true, written: true });
    expect(run('index', root, '--check').code).toBe(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it('reports the canonical files that would be skipped by the service', () => {
  const root = vault(root => {
    writeFileSync(join(root, 'TODO.md'), 'root notes');
    mkdirSync(join(root, 'notes')); writeFileSync(join(root, 'notes/STATE.md'), 'stray');
    mkdirSync(join(root, 'bad name')); writeFileSync(join(root, 'bad name/CONTEXT.md'), 'x');
    mkdirSync(join(root, 'exec')); writeFileSync(join(root, 'exec/STATE.md'), 'x'); chmodSync(join(root, 'exec/STATE.md'), 0o755);
    mkdirSync(join(root, 'noid')); writeFileSync(join(root, 'noid/CONTEXT.md'), '---\npath: noid\ntitle: No ID\nstatus: active\n---\n');
    writeFileSync(join(root, 'INDEX.md'), '# Hand-written index\n');
  });
  try {
    const { code, result } = run('lint', root);
    expect(code).toBe(1);
    expect(result.errors).toEqual(expect.arrayContaining([{ path: 'TODO.md', reason: 'invalid_directory' },
      { path: 'notes', reason: 'missing_context' }, { path: 'bad name/CONTEXT.md', reason: 'invalid_directory' },
      { path: 'exec/STATE.md', reason: 'not_regular_file' }, { path: 'noid/CONTEXT.md', reason: 'missing_id' }]));
    expect(result.warnings).toEqual([{ path: 'INDEX.md', reason: 'unmanaged_index' }]);
    expect(run('lint', root, '--standalone').result.errors).not.toContainEqual({ path: 'noid/CONTEXT.md', reason: 'missing_id' });
    expect(run('index', root).result.reason).toBe('lint_errors');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
