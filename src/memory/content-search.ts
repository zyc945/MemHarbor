import { MemoryError } from '../domain/errors';
import { FILES, type IndexEntry, type MemoryFile, type MemoryObjectStore, type PublishedSnapshot } from '../domain/types';
import { blobKey } from '../r2/snapshot';
import { blocks, bytes, clip, pause } from './blocks';
import { mapConcurrent } from './concurrency';
import { search } from './search';

export const SEARCH_VERSION = 3;
export const SEARCH_LIMITS = { inputBytes: 8 * 1024 * 1024, outputBytes: 16 * 1024 * 1024, blocks: 20000 };
type Source = { topic: string; path: string; file: MemoryFile; revision: string };
type IndexedBlock = Source & {
  heading_path: string[]; block_id: string; start_line: number; end_line: number; content: string; len: number;
};
type ContentIndex = {
  version: typeof SEARCH_VERSION;
  git_commit: string;
  sources: Source[];
  blocks: IndexedBlock[];
  // Compact inverted index: normalized term -> flat [blockIdx, tf, blockIdx, tf, ...]
  postings: Record<string, number[]>;
  avg_len: number;
};
type StoredIndex = ContentIndex & { integrity: { block_count: number; sha256: string } };
type Limits = typeof SEARCH_LIMITS;

const STATUS_WEIGHT: Record<IndexEntry['status'], number> = { active: 3, paused: 2, completed: 1, archived: 0 };
const FILE_SET = new Set<string>(FILES);
const HEX64 = /^[0-9a-f]{64}$/;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validCache = new WeakMap<MemoryObjectStore, Map<string, { etag: string; index: ContentIndex }>>();

export function indexError(reason: string): never {
  throw new MemoryError('PUBLISH_ERROR', 'Content search index is unavailable.', { component: 'search_index', reason, index_version: SEARCH_VERSION });
}
export const searchKey = (commit: string) => '_search/v' + SEARCH_VERSION + '/' + encodeURIComponent(commit) + '.json';

function sources(snapshot: PublishedSnapshot): Source[] {
  return snapshot.topics.flatMap(t => FILES.flatMap(file => {
    const revision = snapshot.metadata[t.id]?.files[file]?.git_blob_sha;
    return revision ? [{ topic: t.id, path: t.path, file, revision }] : [];
  })).sort((a, b) => a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : FILES.indexOf(a.file) - FILES.indexOf(b.file));
}

function sameSources(a: Source[], b: Source[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (a[i].topic !== b[i].topic || a[i].path !== b[i].path || a[i].file !== b[i].file || a[i].revision !== b[i].revision) return false;
  return true;
}

async function integrity(index: ContentIndex) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(index)));
  return { block_count: index.blocks.length, sha256: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('') };
}

const normalize = (value: string) => value.normalize('NFC').toLowerCase().trim();
const cjk = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;
const asciiWord = /^[a-z]+$/;

// Lightweight, deterministic English suffix stemmer (shared between Worker and Node).
export function stem(word: string): string {
  if (!asciiWord.test(word) || word.length < 4) return word;
  if (word.length >= 5 && word.endsWith('ies')) return word.slice(0, -3) + 'y';
  if (word.length >= 6 && word.endsWith('ing')) {
    const base = word.slice(0, -3);
    return /([bcdfghjklmnpqrstvwxz])\1$/.test(base) && base.length >= 4 ? base.slice(0, -1) : base;
  }
  if (word.length >= 5 && word.endsWith('ed')) {
    const base = word.slice(0, -2);
    return /([bcdfghjklmnpqrstvwxz])\1$/.test(base) && base.length >= 4 ? base.slice(0, -1) : base;
  }
  if (word.length >= 5 && /(sh|ch|x|z|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !/(ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

function tokenize(text: string): string[] {
  const tokens = normalize(text).match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[\p{L}\p{N}_-]+/gu) ?? [];
  const out: string[] = [];
  for (const word of tokens) {
    if (cjk.test(word)) {
      const points = [...word];
      if (points.length === 1) out.push(word);
      else for (let i = 1; i < points.length; i++) out.push(points[i - 1] + points[i]);
    } else {
      out.push(stem(word));
    }
  }
  return out;
}

function validSource(value: unknown): value is Source {
  return record(value) && Object.keys(value).length === 4
    && typeof value.topic === 'string' && typeof value.path === 'string'
    && typeof value.file === 'string' && FILE_SET.has(value.file) && typeof value.revision === 'string';
}

function validBlock(value: unknown): value is IndexedBlock {
  return record(value) && Object.keys(value).length === 10
    && typeof value.topic === 'string' && typeof value.path === 'string'
    && typeof value.file === 'string' && FILE_SET.has(value.file) && typeof value.revision === 'string'
    && Array.isArray(value.heading_path) && value.heading_path.every(h => typeof h === 'string')
    && typeof value.block_id === 'string'
    && Number.isInteger(value.start_line) && (value.start_line as number) > 0
    && Number.isInteger(value.end_line) && (value.end_line as number) > 0
    && typeof value.content === 'string'
    && Number.isInteger(value.len) && (value.len as number) >= 0;
}

export async function validateIndex(content: string, snapshot: PublishedSnapshot, limits = SEARCH_LIMITS): Promise<ContentIndex> {
  if (bytes(content) > limits.outputBytes) return indexError('capacity');
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { return indexError('corrupt'); }
  if (!record(raw) || Object.keys(raw).length !== 7) return indexError('source_mismatch');
  if (raw.version !== SEARCH_VERSION || raw.git_commit !== snapshot.git_commit
    || !Array.isArray(raw.sources) || !raw.sources.every(validSource)
    || !Array.isArray(raw.blocks) || !record(raw.postings)
    || typeof raw.avg_len !== 'number' || !Number.isFinite(raw.avg_len) || raw.avg_len < 0
    || !record(raw.integrity) || Object.keys(raw.integrity).length !== 2
    || !Number.isInteger(raw.integrity.block_count) || (raw.integrity.block_count as number) < 0
    || typeof raw.integrity.sha256 !== 'string' || !HEX64.test(raw.integrity.sha256)) {
    return indexError('source_mismatch');
  }
  const expectedSources = sources(snapshot);
  if (!sameSources(raw.sources, expectedSources)) return indexError('source_mismatch');
  const expectedIntegrity = raw.integrity as StoredIndex['integrity'];
  if (raw.blocks.length > limits.blocks) return indexError('capacity');
  if (raw.blocks.length !== expectedIntegrity.block_count) return indexError('integrity_mismatch');
  const valid = new Map(expectedSources.map((s, i) => [s.topic + '\0' + s.path + '\0' + s.file + '\0' + s.revision, i]));
  let source = -1, block = 0, endLine = 0;
  for (let i = 0; i < raw.blocks.length; i++) {
    const row = raw.blocks[i];
    if (!validBlock(row)) return indexError('invalid_blocks');
    const position = valid.get(row.topic + '\0' + row.path + '\0' + row.file + '\0' + row.revision);
    if (position === undefined || position < source) return indexError('invalid_blocks');
    if (position !== source) { source = position; block = 0; endLine = 0; }
    if (row.block_id !== 'b' + block++ || row.start_line <= endLine || row.end_line < row.start_line
      || row.end_line - row.start_line + 1 !== row.content.split('\n').length) return indexError('invalid_blocks');
    endLine = row.end_line;
  }
  const blockCount = raw.blocks.length;
  for (const list of Object.values(raw.postings)) {
    if (!Array.isArray(list) || list.length % 2 !== 0) return indexError('invalid_blocks');
    for (let i = 0; i < list.length; i += 2) {
      const idx = list[i], tf = list[i + 1];
      if (!Number.isInteger(idx) || idx < 0 || idx >= blockCount || !Number.isInteger(tf) || tf <= 0)
        return indexError('invalid_blocks');
    }
  }
  const index: ContentIndex = {
    version: SEARCH_VERSION,
    git_commit: raw.git_commit as string,
    sources: raw.sources as Source[],
    blocks: raw.blocks as IndexedBlock[],
    postings: raw.postings as Record<string, number[]>,
    avg_len: raw.avg_len as number,
  };
  if ((await integrity(index)).sha256 !== expectedIntegrity.sha256) return indexError('integrity_mismatch');
  return index;
}

export async function loadIndex(objects: MemoryObjectStore, snapshot: PublishedSnapshot, limits = SEARCH_LIMITS): Promise<ContentIndex> {
  if (!snapshot.git_commit) return { version: SEARCH_VERSION, git_commit: '', sources: [], blocks: [], postings: {}, avg_len: 0 };
  const key = searchKey(snapshot.git_commit);
  try {
    const object = await objects.get(key);
    if (!object) return indexError('missing');
    if (object.etag) {
      const storeCache = validCache.get(objects);
      const cached = storeCache?.get(key);
      if (cached && cached.etag === object.etag && cached.index.git_commit === snapshot.git_commit
        && sameSources(cached.index.sources, sources(snapshot))
        && cached.index.blocks.length <= limits.blocks && bytes(object.content) <= limits.outputBytes) {
        return cached.index;
      }
    }
    const index = await validateIndex(object.content, snapshot, limits);
    if (object.etag) {
      let storeCache = validCache.get(objects);
      if (!storeCache) { storeCache = new Map(); validCache.set(objects, storeCache); }
      if (storeCache.size >= 8) storeCache.delete(storeCache.keys().next().value!);
      storeCache.set(key, { etag: object.etag, index });
    }
    return index;
  } catch (error) { if (error instanceof MemoryError) throw error; return indexError('corrupt'); }
}

export async function buildIndex(objects: MemoryObjectStore, snapshot: PublishedSnapshot, limits: Limits = SEARCH_LIMITS, signal?: AbortSignal) {
  if (!snapshot.git_commit) return;
  signal?.throwIfAborted();
  const key = searchKey(snapshot.git_commit), old = await objects.get(key);
  if (old) {
    try { await validateIndex(old.content, snapshot, limits); return; }
    catch { /* Rebuild corrupt sidecars, but never replace a valid same-version object. */ }
  }
  let input = 0, output = 0, totalLen = 0;
  const sourceList = sources(snapshot);
  const index: ContentIndex = { version: SEARCH_VERSION, git_commit: snapshot.git_commit, sources: sourceList, blocks: [], postings: {}, avg_len: 0 };
  if (sourceList.length > limits.blocks || bytes(JSON.stringify(sourceList)) > limits.outputBytes) indexError('capacity');
  for (const source of sourceList) {
    signal?.throwIfAborted();
    input += snapshot.metadata[source.topic].files[source.file]!.size;
    if (input > limits.inputBytes) indexError('capacity');
  }
  // Fetch source blobs with bounded concurrency, preserving deterministic source order.
  const loaded = await mapConcurrent(sourceList, 16, async source => {
    signal?.throwIfAborted();
    const object = await objects.get(blobKey(source.revision));
    if (!object || object.metadata?.git_blob_sha !== source.revision) indexError('missing_blob');
    if (bytes(object.content) !== snapshot.metadata[source.topic].files[source.file]!.size) indexError('source_mismatch');
    return object.content;
  });
  for (let s = 0; s < sourceList.length; s++) {
    signal?.throwIfAborted();
    const source = sourceList[s];
    const parsed = await blocks(loaded[s], source.file === 'CONTEXT.md', limits.blocks - index.blocks.length);
    for (const block of parsed) {
      const tokens = tokenize(block.heading_path.join('\n') + '\n' + block.content);
      const blockIdx = index.blocks.length;
      const row: IndexedBlock = { ...source, ...block, len: tokens.length };
      output += bytes(JSON.stringify(row));
      if (output > limits.outputBytes) indexError('capacity');
      index.blocks.push(row);
      totalLen += tokens.length;
      const tf = new Map<string, number>();
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
      for (const [term, count] of tf) {
        let list = index.postings[term];
        if (!list) { list = []; index.postings[term] = list; }
        list.push(blockIdx, count);
      }
    }
    await pause();
  }
  index.avg_len = index.blocks.length ? Math.round((totalLen / index.blocks.length) * 1000) / 1000 : 0;
  signal?.throwIfAborted();
  const content = JSON.stringify({ ...index, integrity: await integrity(index) });
  signal?.throwIfAborted();
  if (bytes(content) > limits.outputBytes) indexError('capacity');
  if (!await objects.compareAndSwap(key, old?.etag ?? null, content)) {
    const winner = await objects.get(key);
    if (winner?.content !== content) indexError('immutable_conflict');
  }
}

export async function contentSearch(topics: IndexEntry[], query: string, scope: 'content' | 'all', index: ContentIndex) {
  const q = normalize(query), queryTerms = [...new Set(tokenize(query))];
  const allowed = new Set(topics.map(t => t.id));
  const statusById = new Map(topics.map(t => [t.id, t.status]));
  type Match = Omit<IndexedBlock, 'topic' | 'path' | 'content' | 'len'> & { excerpt: string; truncated: boolean; uri: string };
  type BlockHit = { idx: number; terms: Set<number>; bm25: number; phrase: boolean };
  const blockHits = new Map<number, BlockHit>();
  const N = Math.max(1, index.blocks.length);
  const avgLen = Math.max(1, index.avg_len || 1);
  const k1 = 1.2, b = 0.75;

  if (q && queryTerms.length && index.blocks.length) {
    let postingKeys: string[] | undefined;
    for (let ti = 0; ti < queryTerms.length; ti++) {
      const term = queryTerms[ti];
      const singleCjk = cjk.test(term) && [...term].length === 1;
      const termCounts = new Map<number, number>();
      if (singleCjk) {
        postingKeys ??= Object.keys(index.postings);
        for (const key of postingKeys) {
          if (!key.includes(term)) continue;
          const list = index.postings[key];
          for (let i = 0; i < list.length; i += 2) {
            const idx = list[i], tf = list[i + 1];
            if (allowed.has(index.blocks[idx].topic)) termCounts.set(idx, (termCounts.get(idx) ?? 0) + tf);
          }
        }
      } else {
        const list = index.postings[term];
        if (list) {
          for (let i = 0; i < list.length; i += 2) {
            const idx = list[i], tf = list[i + 1];
            if (allowed.has(index.blocks[idx].topic)) termCounts.set(idx, tf);
          }
        }
      }
      if (!termCounts.size) continue;
      const df = termCounts.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [idx, tf] of termCounts) {
        const len = Math.max(1, index.blocks[idx].len);
        const contrib = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (len / avgLen))));
        let hit = blockHits.get(idx);
        if (!hit) { hit = { idx, terms: new Set(), bm25: 0, phrase: false }; blockHits.set(idx, hit); }
        hit.terms.add(ti);
        hit.bm25 += contrib;
      }
    }
  }

  const byTopic = new Map<string, BlockHit[]>();
  for (const hit of blockHits.values()) {
    const block = index.blocks[hit.idx];
    if (hit.terms.size === queryTerms.length) {
      const text = normalize(block.heading_path.join('\n') + '\n' + block.content);
      hit.phrase = text.includes(q);
    }
    let list = byTopic.get(block.topic);
    if (!list) { list = []; byTopic.set(block.topic, list); }
    list.push(hit);
  }

  const matches = new Map<string, { rank: number; termCount: number; score: number; items: Match[] }>();
  const quorum = queryTerms.length >= 3 ? Math.ceil(queryTerms.length * 0.6) : queryTerms.length;

  for (const [topicId, hits] of byTopic) {
    const topicTerms = new Set<number>();
    let bestSingleTerms = 0, hasPhrase = false, totalScore = 0;
    for (const hit of hits) {
      for (const ti of hit.terms) topicTerms.add(ti);
      if (hit.terms.size > bestSingleTerms) bestSingleTerms = hit.terms.size;
      if (hit.phrase) hasPhrase = true;
    }
    if (topicTerms.size < quorum) continue;
    const rank = hasPhrase ? 3 : bestSingleTerms === queryTerms.length ? 2 : topicTerms.size === queryTerms.length ? 1.5 : 1;
    // Order candidate blocks by match quality; for multi-block matches prefer blocks covering new terms.
    hits.sort((a, b) => Number(b.phrase) - Number(a.phrase) || b.terms.size - a.terms.size
      || b.bm25 - a.bm25 || a.idx - b.idx);
    const chosen: BlockHit[] = [];
    const covered = new Set<number>();
    for (const hit of hits) {
      if (chosen.length >= 3) break;
      if (rank >= 2 && (hit.terms.size < queryTerms.length || (hasPhrase && !hit.phrase))) continue;
      if (rank < 2 && chosen.length > 0 && [...hit.terms].every(t => covered.has(t))) continue;
      chosen.push(hit);
      for (const t of hit.terms) covered.add(t);
    }
    for (const hit of hits) {
      if (chosen.length >= 3) break;
      if (rank >= 2 && (hit.terms.size < queryTerms.length || (hasPhrase && !hit.phrase))) continue;
      if (!chosen.includes(hit)) chosen.push(hit);
    }
    totalScore = chosen.reduce((sum, hit) => sum + hit.bm25, 0);
    const items: Match[] = chosen.map(hit => {
      const { topic: _topic, path: _path, content, len: _len, ...location } = index.blocks[hit.idx];
      return { ...location, ...clip(content, 1024), uri: 'memory://topics/' + topicId + '/' + location.file };
    });
    matches.set(topicId, { rank, termCount: topicTerms.size, score: totalScore, items });
  }

  const metadata = scope === 'all' ? search(topics, query, topics.length) : [];
  const seen = new Set(metadata.map(t => t.id));
  const body = topics.filter(t => matches.has(t.id) && !seen.has(t.id)).sort((a, b) => {
    const x = matches.get(a.id)!, y = matches.get(b.id)!;
    if (y.rank !== x.rank) return y.rank - x.rank;
    if (y.termCount !== x.termCount) return y.termCount - x.termCount;
    if (Math.abs(y.score - x.score) > 1e-6) return y.score - x.score;
    const sw = STATUS_WEIGHT[statusById.get(b.id) ?? 'archived'] - STATUS_WEIGHT[statusById.get(a.id) ?? 'archived'];
    if (sw !== 0) return sw;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return [...metadata, ...body].map(t => ({ ...t, ...(matches.has(t.id) ? { matches: matches.get(t.id)!.items } : {}) }));
}
