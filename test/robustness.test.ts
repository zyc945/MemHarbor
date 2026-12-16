import { it, expect } from 'vitest';
import { MemoryService } from '../src/memory/service';
import { Objects, Versions } from './fakes';
function setup() {
  const objects = new Objects(), versions = new Versions();
  return { objects, versions, service: new MemoryService(objects, versions) };
}
it('rejects multi-line titles before writing', async () => {
  const { service, versions } = setup();
  await expect(service.createMemory({ path: 'a', title: 'T\n## injected' })).rejects.toMatchObject({ code: 'INVALID_CONTENT' });
  expect(versions.commits).toBe(0);
});
it('keeps CRLF line endings when moving a memory', async () => {
  const { service, versions } = setup();
  const created = await service.createMemory({ path: 'a', title: 'A' });
  const current = await service.readMemoryFile({ topic: created.id, file: 'CONTEXT.md' });
  const crlf = current.content.replace(/\n/g, '\r\n');
  await service.updateMemory({ topic: created.id, file: 'CONTEXT.md', content: crlf, reason: 'crlf', expected_revision: current.revision });
  await service.moveMemory({ topic: created.id, path: 'z', reason: 'move', expected_commit: versions.state.commit });
  expect(versions.state.files['z/CONTEXT.md'].content).toBe(crlf.replace('path: a', 'path: z'));
});
it('loads lean topics and reports missing optional files', async () => {
  const { service, versions } = setup();
  const created = await service.createMemory({ path: 'lean', title: 'Lean' });
  for (const name of ['STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md']) delete versions.state.files['lean/' + name];
  versions.state.commit = 'lean';
  await service.reconcileAll();
  const context = await service.loadContext({ topic: created.id });
  expect(Object.keys(context.files)).toEqual(['CONTEXT.md']);
  expect(context.missing).toEqual(['STATE.md']);
  expect((await service.loadContext({ topic: created.id, mode: 'full' })).missing).toEqual(['STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md']);
  expect((await service.loadContext({ topic: created.id, max_bytes: 4096 })).missing).toEqual(['STATE.md']);
  await expect(service.readMemoryFile({ topic: created.id, file: 'STATE.md' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
it('checkpoints with per-file revisions despite unrelated commits and rejects stale files', async () => {
  const { service, versions } = setup();
  const a = await service.createMemory({ path: 'a', title: 'A' });
  const read = await service.loadContext({ topic: a.id, mode: 'full' });
  await service.createMemory({ path: 'b', title: 'B' });
  expect(await service.checkpointMemory({ topic: a.id, reason: 'old style', expected_commit: read.git_commit,
    files: { 'STATE.md': 'x' } }).catch(e => e.code)).toBe('CONFLICT');
  const ok = await service.checkpointMemory({ topic: a.id, reason: 'per file', files: { 'STATE.md': 'next', 'TODO.md': '- [ ] t' },
    expected_revisions: { 'STATE.md': read.revisions['STATE.md'], 'TODO.md': read.revisions['TODO.md'] } });
  expect(ok).toMatchObject({ status: 'checkpointed', published: true });
  await expect(service.checkpointMemory({ topic: a.id, reason: 'stale', files: { 'STATE.md': 'stale' },
    expected_revisions: { 'STATE.md': read.revisions['STATE.md'] } })).rejects.toMatchObject({ code: 'CONFLICT',
    details: { current_revisions: { 'STATE.md': versions.state.files['a/STATE.md'].revision } } });
  for (const bad of [{ expected_commit: 'c', expected_revisions: { 'STATE.md': 'r' } }, {}, { expected_revisions: { 'TODO.md': 'r' } }])
    await expect(service.checkpointMemory({ topic: a.id, reason: 'bad', files: { 'STATE.md': 'y' }, ...bad }))
      .rejects.toMatchObject({ code: 'INVALID_CONTENT' });
});
it('retries a ref race for revision-guarded writes but never for whole-commit checkpoints', async () => {
  const { service, versions } = setup();
  const a = await service.createMemory({ path: 'a', title: 'A' });
  const state = await service.readMemoryFile({ topic: a.id, file: 'STATE.md' });
  const commitFiles = versions.commitFiles.bind(versions);
  let races = 1;
  versions.commitFiles = async (base, changes) => {
    // Another writer commits unrelated content between our snapshot and ref update.
    if (races-- > 0) { versions.state.files['other/notes.txt'] = { content: 'x', revision: 'x' }; versions.state.commit = 'race'; }
    return commitFiles(base, changes);
  };
  expect(await service.updateMemory({ topic: a.id, file: 'STATE.md', content: 'v1', reason: 'r', expected_revision: state.revision }))
    .toMatchObject({ status: 'updated' });
  races = 1;
  await expect(service.checkpointMemory({ topic: a.id, reason: 'r', files: { 'TODO.md': 'v2' }, expected_commit: versions.state.commit }))
    .rejects.toMatchObject({ code: 'CONFLICT' });
});
it('collects old unreferenced snapshots, blobs and indexes while keeping current and recent state', async () => {
  const { service, objects } = setup();
  const a = await service.createMemory({ path: 'a', title: 'A' });
  const state = await service.readMemoryFile({ topic: a.id, file: 'STATE.md' });
  await service.updateMemory({ topic: a.id, file: 'STATE.md', content: 'deleted later', reason: 'r', expected_revision: state.revision });
  const second = await service.readMemoryFile({ topic: a.id, file: 'STATE.md' });
  await objects.put('_search/v2/ancient.json', '{}');
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  for (const key of objects.data.keys()) objects.uploaded.set(key, old);
  await service.updateMemory({ topic: a.id, file: 'STATE.md', content: 'current', reason: 'r', expected_revision: second.revision });
  expect(await service.collectGarbage(1).catch(e => e.code)).toBe('INVALID_CONTENT');
  const result = await service.collectGarbage(7);
  expect(result).toMatchObject({ status: 'collected', deleted: { snapshots: 2, search: 1 } });
  expect(result.deleted.blobs).toBeGreaterThanOrEqual(2);
  expect(await objects.get('_blobs/' + second.revision)).toBeNull();
  const context = await service.loadContext({ topic: a.id, mode: 'full' });
  expect(context.files['STATE.md']).toBe('current');
  expect((await service.collectGarbage(7)).deleted).toEqual({ snapshots: 0, blobs: 0, search: 0 });
});
it('refreshes reused blobs older than the refresh window during publication', async () => {
  const { service, objects, versions } = setup();
  const a = await service.createMemory({ path: 'a', title: 'A' });
  const key = '_blobs/' + versions.state.files['a/TODO.md'].revision;
  objects.uploaded.set(key, new Date(Date.now() - 3 * 86_400_000).toISOString());
  const state = await service.readMemoryFile({ topic: a.id, file: 'STATE.md' });
  await service.updateMemory({ topic: a.id, file: 'STATE.md', content: 'x', reason: 'r', expected_revision: state.revision });
  expect(Date.parse(objects.uploaded.get(key)!)).toBeGreaterThan(Date.now() - 60_000);
});
