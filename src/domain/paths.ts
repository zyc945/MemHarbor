import { fileSchema, pathSchema } from './schemas';
import type { MemoryFile } from './types';

// Canonical filenames in unusable directories are reported, never fatal for the whole repository.
export type MemoryLocation = { path: string; file: MemoryFile; reason?: 'invalid_directory' | 'non_nfc' };
export function memoryLocation(path: string): MemoryLocation | null {
  const slash = path.lastIndexOf('/');
  const name = fileSchema.safeParse(path.slice(slash + 1));
  if (!name.success) return null;
  const directory = slash < 0 ? '' : path.slice(0, slash);
  if (slash < 1 || !pathSchema.safeParse(directory).success) return { path: directory, file: name.data, reason: 'invalid_directory' };
  if (directory !== directory.normalize('NFC')) return { path: directory, file: name.data, reason: 'non_nfc' };
  return { path: directory, file: name.data };
}

export function isMemoryObject(key: string): boolean {
  return memoryLocation(key) !== null
    || (key.endsWith('/_meta.json') && memoryLocation(key.slice(0, -10) + 'CONTEXT.md') !== null);
}
