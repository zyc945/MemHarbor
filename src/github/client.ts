import { MemoryError, conflict } from '../domain/errors';
import type { MemoryVersionStore, Snapshot, VersionedFile, MemoryObjectStore, Skipped } from '../domain/types';
import { blobSha } from './blob';
import { blobKey } from '../r2/snapshot';
import { memoryLocation } from '../domain/paths';
import { mapConcurrent } from '../memory/concurrency';
type Options = { owner: string; repo: string; branch: string; token: string; maxBytes?: number; cache?: MemoryObjectStore;
  maxCacheBytes?: number; maxSnapshotBytes?: number };
type TreeEntry = { path: string; type: string; sha: string; size?: number; mode: string };
export class GitHubVersionStore implements MemoryVersionStore {
  private blobs = new Map<string, string>();
  private blobBytes = 0;
  private privateChecked = false;
  private lastCommit: { commit: string; tree: string; updatedAt: string } | null = null;
  private base: string;
  private ref: string;
  constructor(private options: Options, private fetcher: typeof fetch = fetch) {
    this.base = 'https://api.github.com/repos/' + encodeURIComponent(options.owner) + '/' + encodeURIComponent(options.repo);
    this.ref = options.branch.split('/').map(encodeURIComponent).join('/');
  }
  private remember(sha: string, content: string) {
    if (this.blobs.has(sha)) return;
    const size = new TextEncoder().encode(content).length, limit = this.options.maxCacheBytes;
    if (limit !== undefined) {
      if (size > limit) return;
      while (this.blobBytes + size > limit && this.blobs.size) {
        const [key, value] = this.blobs.entries().next().value!;
        this.blobBytes -= new TextEncoder().encode(value).length; this.blobs.delete(key);
      }
    }
    this.blobs.set(sha, content); this.blobBytes += size;
  }
  private async api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    if (!this.options.token) throw new MemoryError('GITHUB_ERROR', 'GitHub credentials are not configured.');
    let response: Response;
    try {
      const fetcher = this.fetcher;
      response = await fetcher(this.base + path, {
        method, headers: {
          Authorization: 'Bearer ' + this.options.token,
          Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'memharbor', 'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch { throw new MemoryError('GITHUB_ERROR', 'GitHub request failed.'); }
    if (response.status === 409 || (response.status === 422 && method === 'PATCH'))
      conflict();
    if (!response.ok) throw new MemoryError('GITHUB_ERROR', 'GitHub request failed.', { status: response.status });
    try { return await response.json() as T; }
    catch { throw new MemoryError('GITHUB_ERROR', 'Invalid GitHub response.'); }
  }
  async head() {
    if (!this.privateChecked) {
      const repository = await this.api<{ private: boolean }>('');
      if (repository.private !== true) throw new MemoryError('GITHUB_ERROR', 'Memory data repository must be private.');
      this.privateChecked = true;
    }
    return (await this.api<{ object: { sha: string } }>('/git/ref/heads/' + this.ref)).object.sha;
  }
  async snapshot(): Promise<Snapshot> {
    const commit = await this.head();
    const info = await this.api<{ tree: { sha: string }; committer: { date: string } }>('/git/commits/' + commit);
    const tree = await this.api<{ tree: TreeEntry[]; truncated: boolean }>('/git/trees/' + info.tree.sha + '?recursive=1');
    if (tree.truncated) throw new MemoryError('GITHUB_ERROR', 'Repository tree is too large to reconcile safely.');
    const files: Record<string, VersionedFile> = {}, invalid: Skipped[] = [];
    const maxBytes = this.options.maxBytes ?? 262144, snapshotLimit = this.options.maxSnapshotBytes ?? Infinity;
    // Unusable canonical files are reported and skipped without downloading them.
    const entries = tree.tree.filter(entry => {
      const location = memoryLocation(entry.path);
      if (!location) return false;
      const reason = location.reason ?? (entry.type !== 'blob' || entry.mode !== '100644' ? 'not_regular_file'
        : (entry.size ?? 0) > maxBytes ? 'too_large' : undefined);
      if (reason) invalid.push({ path: entry.path, reason });
      return !reason;
    });
    const estimatedBytes = entries.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    if (estimatedBytes > snapshotLimit)
      throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');
    const tightCache = this.options.maxCacheBytes !== undefined && this.blobs.size > 0 && estimatedBytes > this.options.maxCacheBytes;
    const loaded = new Map<string, { content?: string; invalid?: boolean }>();
    const fetchBlob = async (sha: string): Promise<{ content?: string; invalid?: boolean }> => {
      if (this.options.cache) {
        const cached = await this.options.cache.get(blobKey(sha));
        if (cached && await blobSha(cached.content) === sha) return { content: cached.content };
      }
      const blob = await this.api<{ content: string; encoding: string }>('/git/blobs/' + sha);
      if (blob.encoding !== 'base64') throw new MemoryError('GITHUB_ERROR', 'Unsupported GitHub blob encoding.');
      try {
        const bytes = Uint8Array.from(atob(blob.content.replace(/\s/g, '')), c => c.charCodeAt(0));
        return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
      } catch { return { invalid: true }; }
    };
    if (!tightCache) {
      const missing: string[] = [];
      for (const entry of entries) {
        if (loaded.has(entry.sha)) continue;
        const cached = this.blobs.get(entry.sha);
        if (cached !== undefined) loaded.set(entry.sha, { content: cached });
        else { loaded.set(entry.sha, {}); missing.push(entry.sha); }
      }
      const fetched = await mapConcurrent(missing, 8, fetchBlob);
      missing.forEach((sha, i) => loaded.set(sha, fetched[i]));
    }
    const encoder = new TextEncoder();
    let snapshotBytes = 0;
    for (const entry of entries) {
      let item = tightCache ? undefined : loaded.get(entry.sha);
      if (!item) {
        const cached = this.blobs.get(entry.sha);
        item = cached !== undefined ? { content: cached } : await fetchBlob(entry.sha);
      }
      if (item.invalid || item.content === undefined) { invalid.push({ path: entry.path, reason: 'invalid_utf8' }); continue; }
      const content = item.content;
      const size = encoder.encode(content).length;
      if (size > maxBytes) { invalid.push({ path: entry.path, reason: 'too_large' }); continue; }
      snapshotBytes += size;
      if (snapshotBytes > snapshotLimit) throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');
      this.remember(entry.sha, content);
      files[entry.path] = { content, revision: entry.sha };
    }
    return { commit, tree: info.tree.sha, files, updatedAt: info.committer.date, ...(invalid.length ? { invalid } : {}) };
  }
  async commitFiles(base: Snapshot, changes: Record<string, string | null>, message: string) {
    const head = await this.head();
    if (head !== base.commit) conflict(head);
    if (this.options.maxSnapshotBytes !== undefined) {
      // Check the final snapshot before remote writes, including replacements and deletions.
      const encoder = new TextEncoder();
      let snapshotBytes = 0;
      for (const path of new Set([...Object.keys(base.files), ...Object.keys(changes)])) {
        const content = Object.hasOwn(changes, path) ? changes[path] : base.files[path].content;
        if (content !== null) snapshotBytes += encoder.encode(content).length;
      }
      if (snapshotBytes > this.options.maxSnapshotBytes)
        throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');
    }
    const tree = await this.api<{ sha: string }>('/git/trees', 'POST', {
      base_tree: base.tree,
      tree: Object.entries(changes).map(([path, content]) => ({
        path, mode: '100644', type: 'blob', ...(content === null ? { sha: null } : { content }),
      })),
    });
    const commit = await this.api<{ sha: string; committer?: { date?: string } }>('/git/commits', 'POST', {
      message, tree: tree.sha, parents: [base.commit],
    });
    await this.api('/git/refs/heads/' + this.ref, 'PATCH', { sha: commit.sha, force: false });
    this.lastCommit = { commit: commit.sha, tree: tree.sha, updatedAt: commit.committer?.date ?? new Date().toISOString() };
    for (const content of Object.values(changes))
      if (content !== null) this.remember(await blobSha(content), content);
    return commit.sha;
  }
  async commitSnapshot(base: Snapshot, changes: Record<string, string | null>, message: string): Promise<Snapshot> {
    const commit = await this.commitFiles(base, changes, message);
    if (this.lastCommit?.commit !== commit) return this.snapshot();
    const files: Record<string, VersionedFile> = { ...base.files };
    for (const [path, content] of Object.entries(changes)) {
      if (content === null) delete files[path];
      else files[path] = { content, revision: await blobSha(content) };
    }
    return { commit, tree: this.lastCommit.tree, files, updatedAt: this.lastCommit.updatedAt,
      ...(base.invalid?.length ? { invalid: [...base.invalid] } : {}) };
  }
}
