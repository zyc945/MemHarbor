import type { MemoryObjectStore } from '../domain/types';
import { MemoryError } from '../domain/errors';
export class R2Repository implements MemoryObjectStore {
  constructor(private bucket: R2Bucket) {}
  async get(key: string) {
    const object = await this.bucket.get(key);
    if (!object) return null;
    // Keep storage/stream failures separate from invalid stored text.
    const bytes = await object.arrayBuffer();
    let content: string;
    // Preserve BOM bytes so content continues to match its Git blob revision.
    try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new MemoryError('PUBLISH_ERROR', 'Stored object is not valid UTF-8. Reconcile.'); }
    return { content, etag: object.etag, metadata: object.customMetadata };
  }
  async head(key: string): Promise<{ etag: string; metadata?: Record<string, string>; uploaded?: string } | null> {
    const object = await this.bucket.head(key);
    return object ? { etag: object.etag, metadata: object.customMetadata, uploaded: object.uploaded.toISOString() } : null;
  }
  async put(key: string, content: string, metadata?: Record<string, string>) {
    await this.bucket.put(key, content, {
      customMetadata: metadata,
      httpMetadata: { contentType: key.endsWith('.json') ? 'application/json' : 'text/markdown; charset=utf-8' },
    });
  }
  async compareAndSwap(key: string, etag: string | null, content: string) {
    const result = await this.bucket.put(key, content, {
      onlyIf: etag === null ? { etagDoesNotMatch: '*' } : { etagMatches: etag },
      httpMetadata: { contentType: 'application/json' },
    });
    return result !== null;
  }
  async delete(key: string) { await this.bucket.delete(key); }
  async deleteMany(keys: string[]) {
    for (let i = 0; i < keys.length; i += 500) await this.bucket.delete(keys.slice(i, i + 500));
  }
  async list(prefix = '') {
    const objects: { key: string; uploaded?: string }[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor });
      objects.push(...page.objects.map(({ key, uploaded }) => ({ key, uploaded: uploaded.toISOString() })));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return objects;
  }
}
