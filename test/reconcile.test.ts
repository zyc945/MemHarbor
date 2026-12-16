import { it, expect, vi } from 'vitest';
import { MemoryService } from '../src/memory/service';
import { makeContext } from '../src/memory/parser';
import { Objects, Versions, ID } from './fakes';
import { CURRENT_KEY } from '../src/r2/snapshot';
import { R2Repository } from '../src/r2/repository';
function fixture() {
  const objects = new Objects(), versions = new Versions(), service = new MemoryService(objects, versions);
  versions.state.files = {
    'topics/test/CONTEXT.md': { content: makeContext({ id: ID, path: 'topics/test', title: 'Test', status: 'active', aliases: [], tags: [] }, ''), revision: 'a' },
    'topics/test/STATE.md': { content: 'current', revision: 'b' },
  };
  return { objects, versions, service };
}
it('skips 100 unchanged checks without Git snapshots, blob reads or object writes', async () => {
  const { objects, versions, service } = fixture();
  expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled', published: true });
  const before = structuredClone(objects.data), reads = versions.reads, publications = service.publications;
  const get = vi.spyOn(objects, 'get'), put = vi.spyOn(objects, 'put'), cas = vi.spyOn(objects, 'compareAndSwap');
  const head = vi.spyOn(versions, 'head');
  for (let i = 0; i < 100; i++)
    expect(await service.reconcileIfChanged()).toEqual({ status: 'up_to_date', git_commit: versions.state.commit, published: true });
  expect(head).toHaveBeenCalledTimes(100);
  expect(get).toHaveBeenCalledTimes(200);
  expect(get.mock.calls.every(([key]) => key === CURRENT_KEY || key.startsWith('_snapshots/'))).toBe(true);
  expect(versions.reads).toBe(reads); expect(service.publications).toBe(publications);
  expect(put).not.toHaveBeenCalled(); expect(cas).not.toHaveBeenCalled();
  expect(objects.data).toEqual(before);
});
it('accepts a published empty repository but never treats absent serving state as published', async () => {
  const objects = new Objects(), service = new MemoryService(objects, new Versions());
  expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled' });
  expect(await service.reconcileIfChanged()).toMatchObject({ status: 'up_to_date' });
  expect(service.publications).toBe(1);
});
it.each(['missing', 'json', 'null', 'schema', 'key', 'key_type', 'commit', 'commit_type'])(
  'repairs an invalid pointer with unchanged HEAD: %s', async damage => {
    const { objects, service } = fixture();
    await service.reconcileAll();
    const pointer = JSON.parse((await objects.get(CURRENT_KEY))!.content);
    if (damage === 'missing') await objects.delete(CURRENT_KEY);
    else {
      if (damage === 'schema') pointer.schema_version = 2;
      if (damage === 'key') pointer.key = '../outside.json';
      if (damage === 'key_type') pointer.key = [pointer.key];
      if (damage === 'commit') pointer.git_commit = 'other';
      if (damage === 'commit_type') delete pointer.git_commit;
      await objects.put(CURRENT_KEY, damage === 'json' ? '{broken' : damage === 'null' ? 'null' : JSON.stringify(pointer));
    }
    expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled', published: true });
    expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('current');
  });
it.each(['missing', 'json', 'null', 'schema', 'commit', 'metadata', 'topic', 'identity', 'duplicate_id', 'duplicate_path', 'files', 'revision', 'size'])(
  'repairs an invalid manifest with unchanged HEAD: %s', async damage => {
    const { objects, service } = fixture();
    await service.reconcileAll();
    const { key } = JSON.parse((await objects.get(CURRENT_KEY))!.content);
    const manifest = JSON.parse((await objects.get(key))!.content);
    if (damage === 'missing') await objects.delete(key);
    else {
      if (damage === 'schema') manifest.schema_version = 2;
      if (damage === 'commit') manifest.git_commit = 'other';
      if (damage === 'metadata') manifest.metadata = [];
      if (damage === 'topic') manifest.topics[0].aliases = null;
      if (damage === 'identity') manifest.metadata[ID].topic = 'other';
      if (damage === 'duplicate_id') manifest.topics.push({ ...manifest.topics[0], path: 'other' });
      if (damage === 'duplicate_path') manifest.topics.push({ ...manifest.topics[0], id: 'other' });
      if (damage === 'files') delete manifest.metadata[ID].files['CONTEXT.md'];
      if (damage === 'revision') manifest.metadata[ID].files['STATE.md'].git_blob_sha = '';
      if (damage === 'size') manifest.metadata[ID].files['STATE.md'].size = -1;
      await objects.put(key, damage === 'json' ? '{broken' : damage === 'null' ? 'null' : JSON.stringify(manifest));
    }
    expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled', published: true });
    expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('current');
  });
it('checks HEAD after reading the manifest and publishes a concurrent Git change', async () => {
  const { objects, versions, service } = fixture();
  await service.reconcileAll();
  const get = objects.get.bind(objects); let changed = false;
  objects.get = async key => {
    const object = await get(key);
    if (!changed && key.startsWith('_snapshots/')) {
      changed = true;
      await versions.commitFiles(await versions.snapshot(), { 'topics/test/STATE.md': 'concurrent' });
    }
    return object;
  };
  const result = await service.reconcileIfChanged();
  expect(result).toMatchObject({ status: 'reconciled', git_commit: versions.state.commit });
  expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('concurrent');
});
it.each([
  { damage: 'encoding', changed: false }, { damage: 'encoding', changed: true },
  { damage: 'get', changed: false }, { damage: 'body', changed: false },
])('repairs non-UTF-8 manifests but propagates storage failures: $damage, changed HEAD=$changed', async ({ damage, changed }) => {
  const { objects, versions, service } = fixture();
  await service.reconcileAll();
  const { key: damagedKey } = JSON.parse((await objects.get(CURRENT_KEY))!.content);
  if (changed) await versions.commitFiles(await versions.snapshot(), { 'topics/test/STATE.md': 'updated' });
  const before = structuredClone(objects.data), reads = versions.reads, get = objects.get.bind(objects);
  const failure = new TypeError('Storage read failed');
  const repository = new R2Repository({
    async get(key: string) {
      if (key === damagedKey && damage === 'get') throw failure;
      const object = await get(key);
      return object ? { etag: object.etag, customMetadata: object.metadata, async arrayBuffer() {
        if (key === damagedKey && damage === 'body') throw failure;
        return key === damagedKey && damage === 'encoding'
          ? new Uint8Array([0xff]).buffer : new TextEncoder().encode(object.content).buffer;
      } } : null;
    },
  } as unknown as R2Bucket);
  vi.spyOn(objects, 'get').mockImplementation(key => repository.get(key));
  if (damage !== 'encoding') {
    await expect(service.reconcileIfChanged()).rejects.toBe(failure);
    expect(versions.reads).toBe(reads); expect(objects.data).toEqual(before);
    return;
  }
  await expect(service.listMemories()).rejects.toMatchObject({ code: 'PUBLISH_ERROR' });
  expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled', git_commit: versions.state.commit, published: true });
  expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe(changed ? 'updated' : 'current');
});
it.each(['not-a-uuid', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'])(
  'repairs a manifest with an invalid or noncanonical UUID even when its metadata agrees: %s', async invalidId => {
    const { objects, service } = fixture();
    await service.reconcileAll();
    const { key } = JSON.parse((await objects.get(CURRENT_KEY))!.content);
    const manifest = JSON.parse((await objects.get(key))!.content), meta = manifest.metadata[ID];
    delete manifest.metadata[ID];
    manifest.topics[0].id = invalidId; meta.topic = invalidId; manifest.metadata[invalidId] = meta;
    await objects.put(key, JSON.stringify(manifest));
    await expect(service.listMemories()).rejects.toMatchObject({ code: 'PUBLISH_ERROR' });
    expect(await service.reconcileIfChanged()).toMatchObject({ status: 'reconciled', published: true });
    const listed = await service.listMemories();
    expect(listed.topics[0].id).toBe(ID);
    expect((await service.readMemoryFile({ topic: listed.topics[0].id, file: 'STATE.md' })).content).toBe('current');
  });
it('propagates Git and storage errors without attempting publication', async () => {
  const { objects, versions, service } = fixture();
  await service.reconcileAll();
  const before = structuredClone(objects.data), reads = versions.reads;
  const head = vi.spyOn(versions, 'head').mockRejectedValueOnce(new Error('Git unavailable'));
  await expect(service.reconcileIfChanged()).rejects.toThrow('Git unavailable');
  const get = objects.get.bind(objects);
  vi.spyOn(objects, 'get').mockImplementation(async key => {
    if (key.startsWith('_snapshots/')) throw new Error('Storage unavailable');
    return get(key);
  });
  await expect(service.reconcileIfChanged()).rejects.toThrow('Storage unavailable');
  expect(head).toHaveBeenCalledTimes(1);
  expect(versions.reads).toBe(reads); expect(objects.data).toEqual(before);
});
it.each(['missing', 'metadata', 'content'])('retains force repair for blob damage skipped by normal sync: %s', async damage => {
  const { objects, service } = fixture();
  await service.reconcileAll();
  if (damage === 'missing') await objects.delete('_blobs/b');
  else await objects.put('_blobs/b', damage === 'content' ? 'damaged' : 'current', { git_blob_sha: damage === 'metadata' ? 'wrong' : 'b' });
  expect(await service.reconcileIfChanged()).toMatchObject({ status: 'up_to_date' });
  if (damage !== 'content') await expect(service.loadContext({ topic: ID })).rejects.toMatchObject({ code: 'PUBLISH_ERROR' });
  expect(await service.reconcileAll(true)).toMatchObject({ status: 'reconciled' });
  expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('current');
});
it('does not republish a successful write when the client retries identical content', async () => {
  const { objects, versions, service } = fixture();
  const input = { topic: ID, file: 'STATE.md', content: 'updated', expected_revision: 'b', reason: 'Retry test' };
  expect(await service.updateMemory(input)).toMatchObject({ status: 'updated', published: true });
  const before = structuredClone(objects.data), publications = service.publications;
  expect(await service.updateMemory(input)).toMatchObject({ status: 'noop', published: true });
  expect(versions.commits).toBe(1); expect(service.publications).toBe(publications);
  expect(objects.data).toEqual(before);
});
it('bootstraps empty R2 and repairs missing blobs and retains old and unrelated objects', async () => {
  const { objects, service } = fixture();
  await service.reconcileAll();
  await objects.delete('_blobs/b');
  await objects.put('topics/test/CONTEXT.md', 'stale');
  await objects.put('topics/test/_meta.json', '{broken');
  await objects.put('_index.json', '{broken');
  await objects.put('topics/deleted/STATE.md', 'stale');
  await objects.put('topics/test/EXTRA.md', 'stale');
  await service.reconcileTopic(ID);
  expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('current');
  expect((await service.listMemories()).topics).toHaveLength(1);
  expect(await objects.list('topics/deleted/')).toHaveLength(1);
  expect((await objects.get('topics/test/EXTRA.md'))?.content).toBe('stale');
});
it('rechecks HEAD and repairs a concurrent commit during publication', async () => {
  const { objects, versions, service } = fixture();
  const put = objects.put.bind(objects);
  let changed = false;
  objects.put = async (...args) => {
    await put(...args);
    if (!changed) {
      changed = true;
      await versions.commitFiles(await versions.snapshot(), { 'topics/test/STATE.md': 'concurrent' });
    }
  };
  await service.reconcileAll();
  expect((await service.loadContext({ topic: ID })).files['STATE.md']).toBe('concurrent');
});
it('skips and reports a topic with invalid canonical content instead of failing the repository', async () => {
  const { versions, service } = fixture();
  await service.reconcileAll();
  versions.state.files['topics/test/CONTEXT.md'].content = 'invalid front matter';
  versions.state.commit = 'broken';
  expect(await service.reconcileAll()).toMatchObject({ status: 'reconciled', skipped: [{ path: 'topics/test', reason: 'invalid_context' }] });
  expect(await service.listMemories()).toMatchObject({ total: 0, skipped_topics: 1 });
  await expect(service.loadContext({ topic: ID })).rejects.toMatchObject({ code: 'NOT_FOUND' });
});
