import type { Skipped, Snapshot, Topic } from '../domain/types';
import { FILES } from '../domain/types';
import { memoryLocation } from '../domain/paths';
import { parseContext, validateContent } from './parser';

// Build from canonical Git data before every mutation and publication.
// An invalid topic is skipped and reported; it never blocks unrelated topics.
export function inspect(snapshot: Snapshot, maxBytes?: number): { topics: Topic[]; skipped: Skipped[] } {
  const paths = new Set<string>(), blocked = new Map<string, string>(), skipped = new Map<string, string>();
  for (const name of Object.keys(snapshot.files)) {
    const location = memoryLocation(name);
    if (!location) continue;
    if (location.reason) skipped.set(name, location.reason);
    else paths.add(location.path);
  }
  for (const entry of snapshot.invalid ?? []) {
    const location = memoryLocation(entry.path);
    if (location && !location.reason) blocked.set(location.path, entry.reason);
    else skipped.set(entry.path, location?.reason ?? entry.reason);
  }
  // A decomposed directory must not shadow or merge with its NFC twin.
  for (const name of skipped.keys()) {
    const location = memoryLocation(name);
    if (location?.reason === 'non_nfc') blocked.set(location.path.normalize('NFC'), 'nfc_collision');
  }
  const parsed: Topic[] = [];
  for (const path of [...new Set([...paths, ...blocked.keys()])].sort()) {
    const context = snapshot.files[path + '/CONTEXT.md'];
    const reason = blocked.get(path);
    if (reason) { if (paths.has(path) || reason !== 'nfc_collision') skipped.set(path, reason); continue; }
    if (!context) { skipped.set(path, 'missing_context'); continue; }
    if (maxBytes !== undefined && FILES.some(name => {
      const value = snapshot.files[path + '/' + name];
      try { if (value) validateContent(value.content, maxBytes); return false; } catch { return true; }
    })) { skipped.set(path, 'invalid_content'); continue; }
    try { parsed.push(parseContext(path, context.content)); }
    catch { skipped.set(path, 'invalid_context'); }
  }
  const counts = new Map<string, number>();
  for (const topic of parsed) counts.set(topic.id, (counts.get(topic.id) ?? 0) + 1);
  const topics = parsed.filter(topic => {
    if (counts.get(topic.id) === 1) return true;
    skipped.set(topic.path, 'duplicate_id'); return false;
  });
  return { topics, skipped: [...skipped].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([path, reason]) => ({ path, reason })) };
}
export function catalog(snapshot: Snapshot): Topic[] {
  return inspect(snapshot).topics;
}
// True when any canonical file, loaded or not, already exists at this directory.
export function occupied(snapshot: Snapshot, path: string) {
  const names = new Set(FILES.map(name => path + '/' + name));
  return [...Object.keys(snapshot.files), ...(snapshot.invalid ?? []).map(entry => entry.path)]
    .some(name => names.has(name.normalize('NFC')));
}
