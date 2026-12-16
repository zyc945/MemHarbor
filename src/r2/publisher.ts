import type { MemoryObjectStore, Snapshot, PublishedSnapshot, TopicMeta } from '../domain/types';
import { FILES } from '../domain/types';
import { validateContent } from '../memory/parser';
import { inspect } from '../memory/catalog';
import { mapConcurrent } from '../memory/concurrency';
import { blobKey, emptySnapshot, readSnapshot } from './snapshot';

// Reused blobs are rewritten after this age, so blobs in a snapshot being prepared stay newer than any GC cutoff.
export const BLOB_REFRESH_MS = 24 * 60 * 60 * 1000;

export class Publisher {
  constructor(private objects: MemoryObjectStore, private maxBytes: number) {}
  // Prepare immutable objects only. The service checks HEAD and swaps the pointer.
  // verify compares stored blob content; otherwise SHA metadata and age decide reuse.
  async prepare(snapshot: Snapshot, verify = false) {
    const { topics, skipped } = inspect(snapshot, this.maxBytes);
    let previous = emptySnapshot();
    try { previous = (await readSnapshot(this.objects)).snapshot; } catch { /* Disposable serving state can be repaired. */ }
    const now = new Date().toISOString();
    const manifest: PublishedSnapshot = { schema_version: 3, git_commit: snapshot.commit, generated_at: now, topics: [], metadata: {},
      ...(skipped.length ? { skipped } : {}) };
    const blobs = new Map<string, string>();
    for (const parsed of topics) {
      const meta: TopicMeta = { schema_version: 3, topic: parsed.id, path: parsed.path, git_commit: snapshot.commit, published_at: now, files: {} };
      for (const name of FILES) {
        const value = snapshot.files[parsed.path + '/' + name];
        if (!value) continue;
        validateContent(value.content, this.maxBytes);
        meta.files[name] = { git_blob_sha: value.revision, size: new TextEncoder().encode(value.content).byteLength };
        blobs.set(value.revision, value.content);
      }
      const oldMeta = previous.metadata[parsed.id];
      const unchanged = oldMeta?.path === parsed.path && JSON.stringify(oldMeta.files) === JSON.stringify(meta.files);
      manifest.topics.push({ ...parsed, updated_at: unchanged
        ? previous.topics.find(t => t.id === parsed.id)?.updated_at ?? snapshot.updatedAt : snapshot.updatedAt });
      manifest.metadata[parsed.id] = meta;
    }
    // No mutation occurs before validation finishes. Shared blobs have immutable content.
    const refreshCutoff = Date.now() - BLOB_REFRESH_MS;
    await mapConcurrent([...blobs.entries()], 16, async ([sha, content]) => {
      const key = blobKey(sha);
      const old = await this.objects.head(key);
      let reusable = old?.metadata?.git_blob_sha === sha && !(old.uploaded && Date.parse(old.uploaded) < refreshCutoff);
      if (reusable && verify) reusable = (await this.objects.get(key))?.content === content;
      if (!reusable) await this.objects.put(key, content, { git_blob_sha: sha });
    });
    const key = '_snapshots/' + crypto.randomUUID() + '.json';
    await this.objects.put(key, JSON.stringify(manifest));
    return key;
  }
}
