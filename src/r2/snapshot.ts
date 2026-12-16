import { MemoryError } from '../domain/errors';
import type { MemoryObjectStore, PublishedSnapshot } from '../domain/types';
import { FILES } from '../domain/types';
import { topicSchema } from '../domain/schemas';

export const CURRENT_KEY = '_current.json';
const snapshotKey = /^_snapshots\/[0-9a-f-]{36}\.json$/;
export const emptySnapshot = (): PublishedSnapshot => ({ schema_version: 3, git_commit: '', generated_at: '', topics: [], metadata: {} });
export function blobKey(sha: string) { return '_blobs/' + sha; }
const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
function validSnapshot(snapshot: PublishedSnapshot): boolean {
  if (!record(snapshot) || snapshot.schema_version !== 3 || typeof snapshot.git_commit !== 'string' || !snapshot.git_commit
    || typeof snapshot.generated_at !== 'string' || !Array.isArray(snapshot.topics) || !record(snapshot.metadata)) return false;
  const ids = new Set<string>(), paths = new Set<string>();
  for (const entry of snapshot.topics) {
    if (!record(entry) || typeof entry.id !== 'string' || !entry.id || typeof entry.path !== 'string' || !entry.path
      || typeof entry.title !== 'string' || typeof entry.updated_at !== 'string'
      || !['active', 'paused', 'completed', 'archived'].includes(entry.status)
      || (entry.description !== undefined && typeof entry.description !== 'string')
      || !Array.isArray(entry.aliases) || !entry.aliases.every(value => typeof value === 'string')
      || !Array.isArray(entry.tags) || !entry.tags.every(value => typeof value === 'string')
      || ids.has(entry.id) || paths.has(entry.path)) return false;
    const id = topicSchema.safeParse(entry.id);
    if (!id.success || id.data !== entry.id) return false;
    ids.add(entry.id); paths.add(entry.path);
    const meta = snapshot.metadata[entry.id];
    if (!Object.hasOwn(snapshot.metadata, entry.id) || !record(meta) || meta.schema_version !== 3
      || meta.topic !== entry.id || meta.path !== entry.path || meta.git_commit !== snapshot.git_commit
      || typeof meta.published_at !== 'string' || !record(meta.files) || !Object.hasOwn(meta.files, 'CONTEXT.md')) return false;
    for (const [name, value] of Object.entries(meta.files)) {
      if (!FILES.includes(name as typeof FILES[number]) || !record(value)
        || typeof value.git_blob_sha !== 'string' || !value.git_blob_sha
        || !Number.isSafeInteger(value.size) || value.size < 0) return false;
    }
  }
  if (snapshot.skipped !== undefined && (!Array.isArray(snapshot.skipped)
    || !snapshot.skipped.every(entry => record(entry) && typeof entry.path === 'string' && typeof entry.reason === 'string'))) return false;
  return Object.keys(snapshot.metadata).length === ids.size;
}
export function parsePointer(content: string): string {
  try {
    const value = JSON.parse(content);
    if (value.schema_version !== 3 || typeof value.key !== 'string' || !snapshotKey.test(value.key)
      || typeof value.git_commit !== 'string' || !value.git_commit) throw new Error('pointer');
    return value.key;
  } catch { throw new MemoryError('PUBLISH_ERROR', 'Invalid snapshot pointer. Reconcile.'); }
}
export async function readSnapshot(objects: MemoryObjectStore, key?: string): Promise<{ key: string | null; snapshot: PublishedSnapshot }> {
  if (!key) {
    const current = await objects.get(CURRENT_KEY);
    if (!current) {
      if (await objects.get('_index.json')) throw new MemoryError('PUBLISH_ERROR', 'Reconcile to upgrade the serving snapshot.');
      return { key: null, snapshot: emptySnapshot() };
    }
    key = parsePointer(current.content);
  }
  if (!snapshotKey.test(key)) throw new MemoryError('INVALID_CONTENT', 'Invalid snapshot cursor.');
  const value = await objects.get(key);
  if (!value) throw new MemoryError('PUBLISH_ERROR', 'Snapshot is unavailable. Reconcile or restart pagination.');
  try {
    const snapshot: PublishedSnapshot = JSON.parse(value.content);
    if (!validSnapshot(snapshot)) throw new Error('manifest');
    return { key, snapshot };
  } catch { throw new MemoryError('PUBLISH_ERROR', 'Invalid serving snapshot. Reconcile.'); }
}
