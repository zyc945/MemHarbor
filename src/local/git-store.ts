import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { MemoryError, conflict } from '../domain/errors';
import type { MemoryObjectStore, MemoryVersionStore, Skipped, Snapshot, VersionedFile } from '../domain/types';
import { memoryLocation } from '../domain/paths';
import { blobSha } from '../github/blob';

const execFileAsync = promisify(execFile);
export const EMPTY_COMMIT = '0'.repeat(40);
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

type LocalGitOptions = {
  dir: string;
  maxBytes?: number;
  maxSnapshotBytes?: number;
  cache?: MemoryObjectStore;
};

type ExecResult = { stdout: Buffer; stderr: Buffer };

function runGitBuffer(dir: string, args: string[], options: { input?: Buffer; env?: Record<string, string | undefined> } = {}): Promise<ExecResult> {
  return new Promise((resolvePromise, reject) => {
    const child = execFile('git', ['-C', dir, ...args], {
      encoding: 'buffer',
      maxBuffer: 128 * 1024 * 1024,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolvePromise({ stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    } else {
      child.stdin?.end();
    }
  });
}

async function runGitText(dir: string, args: string[], options: { input?: Buffer; env?: Record<string, string | undefined> } = {}): Promise<string> {
  const { stdout } = await runGitBuffer(dir, args, options);
  return stdout.toString('utf8');
}

function parseCatFileBatch(buffer: Buffer, shas: string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let offset = 0;
  for (const expectedSha of shas) {
    const nl = buffer.indexOf(0x0a, offset);
    if (nl < 0) throw new MemoryError('INTERNAL_ERROR', 'Unexpected git cat-file output.');
    const header = buffer.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    const parts = header.split(' ');
    if (parts.length < 3 || parts[0] !== expectedSha || parts[1] !== 'blob')
      throw new MemoryError('INTERNAL_ERROR', 'Missing local Git blob object.');
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > buffer.length)
      throw new MemoryError('INTERNAL_ERROR', 'Corrupt local Git blob size.');
    out.set(expectedSha, buffer.subarray(offset, offset + size));
    offset += size;
    if (buffer[offset] === 0x0a) offset += 1;
  }
  return out;
}

function pruneEmptyParents(root: string, filePath: string) {
  let current = dirname(resolve(root, filePath));
  while (current !== root && current.startsWith(root)) {
    try {
      if (readdirSync(current).length > 0) break;
      rmSync(current, { recursive: false });
      current = dirname(current);
    } catch { break; }
  }
}

export class LocalGitVersionStore implements MemoryVersionStore {
  readonly dir: string;
  private repoChecked = false;
  private maxBytes: number;
  private maxSnapshotBytes: number;

  constructor(options: LocalGitOptions) {
    this.dir = resolve(options.dir);
    this.maxBytes = options.maxBytes ?? 262144;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? Infinity;
  }

  private async ensureRepo() {
    if (this.repoChecked) return;
    if (!existsSync(this.dir)) throw new MemoryError('INVALID_CONTENT', 'Local Git vault directory does not exist.');
    let toplevel: string;
    try {
      toplevel = resolve((await runGitText(this.dir, ['rev-parse', '--show-toplevel'])).trim());
    } catch {
      throw new MemoryError('INVALID_CONTENT', 'Local vault must be an initialized Git repository.');
    }
    if (toplevel !== this.dir)
      throw new MemoryError('INVALID_CONTENT', 'Vault path must be the root of its own Git repository.');
    this.repoChecked = true;
  }

  async head(): Promise<string> {
    await this.ensureRepo();
    try {
      const sha = (await runGitText(this.dir, ['rev-parse', '--verify', 'HEAD'])).trim();
      if (/^[0-9a-f]{40,64}$/.test(sha)) return sha;
    } catch {
      // Newly initialized repository with an unborn HEAD is valid and empty.
      try {
        await runGitText(this.dir, ['symbolic-ref', '--short', 'HEAD']);
        return EMPTY_COMMIT;
      } catch {
        throw new MemoryError('INTERNAL_ERROR', 'Unable to inspect local Git HEAD.');
      }
    }
    throw new MemoryError('INTERNAL_ERROR', 'Invalid local Git HEAD commit.');
  }

  async snapshot(): Promise<Snapshot> {
    const commit = await this.head();
    if (commit === EMPTY_COMMIT) {
      return { commit: EMPTY_COMMIT, tree: EMPTY_TREE, files: {}, updatedAt: new Date(0).toISOString() };
    }
    const info = (await runGitText(this.dir, ['show', '-s', '--format=%T%n%cI', commit])).trim().split('\n');
    const tree = info[0]?.trim();
    const updatedAt = info[1]?.trim() || new Date().toISOString();
    if (!tree) throw new MemoryError('INTERNAL_ERROR', 'Unable to inspect local Git commit tree.');

    const rawTree = await runGitText(this.dir, ['ls-tree', '-r', '-l', '-z', tree]);
    const records = rawTree ? rawTree.split('\0').filter(Boolean) : [];
    const entries: { path: string; sha: string; size: number }[] = [];
    const invalid: Skipped[] = [];

    for (const line of records) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const meta = line.slice(0, tab).trim().split(/\s+/);
      const path = line.slice(tab + 1);
      const mode = meta[0], type = meta[1], sha = meta[2], size = Number(meta[3]);
      const location = memoryLocation(path);
      if (!location) continue;
      const reason = location.reason
        ?? (type !== 'blob' || mode !== '100644' ? 'not_regular_file'
          : !Number.isFinite(size) || size > this.maxBytes ? 'too_large' : undefined);
      if (reason) { invalid.push({ path, reason }); continue; }
      entries.push({ path, sha, size });
    }

    if (entries.reduce((sum, entry) => sum + entry.size, 0) > this.maxSnapshotBytes)
      throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');

    const uniqueShas = [...new Set(entries.map(e => e.sha))];
    const blobs = uniqueShas.length
      ? parseCatFileBatch((await runGitBuffer(this.dir, ['cat-file', '--batch'], { input: Buffer.from(uniqueShas.join('\n') + '\n', 'utf8') })).stdout, uniqueShas)
      : new Map<string, Buffer>();

    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const files: Record<string, VersionedFile> = {};
    let snapshotBytes = 0;

    for (const entry of entries) {
      const raw = blobs.get(entry.sha);
      if (!raw) throw new MemoryError('INTERNAL_ERROR', 'Missing local Git blob.');
      let content: string;
      try { content = decoder.decode(raw); }
      catch { invalid.push({ path: entry.path, reason: 'invalid_utf8' }); continue; }
      if (raw.byteLength > this.maxBytes) { invalid.push({ path: entry.path, reason: 'too_large' }); continue; }
      snapshotBytes += raw.byteLength;
      if (snapshotBytes > this.maxSnapshotBytes)
        throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');
      files[entry.path] = { content, revision: entry.sha };
    }

    return { commit, tree, files, updatedAt, ...(invalid.length ? { invalid } : {}) };
  }

  private async ensureCleanTargets(paths: string[]) {
    if (!paths.length) return;
    const status = await runGitText(this.dir, ['status', '--porcelain', '-z', '--', ...paths]);
    if (status.length > 0) {
      throw new MemoryError('CONFLICT', 'Local vault working tree has uncommitted changes to target memory files.', {
        action: 'Commit or discard local working tree changes before saving through MemHarbor.',
      });
    }
  }

  private async commitEnv(): Promise<Record<string, string | undefined>> {
    const env: Record<string, string | undefined> = {};
    const readConfig = async (key: string) => {
      try { return (await runGitText(this.dir, ['config', '--get', key])).trim(); }
      catch { return ''; }
    };
    const [name, email] = await Promise.all([readConfig('user.name'), readConfig('user.email')]);
    if (!name) { env.GIT_AUTHOR_NAME = 'MemHarbor'; env.GIT_COMMITTER_NAME = 'MemHarbor'; }
    if (!email) { env.GIT_AUTHOR_EMAIL = 'memharbor@local'; env.GIT_COMMITTER_EMAIL = 'memharbor@local'; }
    return env;
  }

  async commitSnapshot(base: Snapshot, changes: Record<string, string | null>, message: string): Promise<Snapshot> {
    const head = await this.head();
    if (head !== base.commit) conflict(head);
    const paths = Object.keys(changes);
    if (this.maxSnapshotBytes !== Infinity) {
      const encoder = new TextEncoder();
      let total = 0;
      for (const path of new Set([...Object.keys(base.files), ...paths])) {
        const content = Object.hasOwn(changes, path) ? changes[path] : base.files[path].content;
        if (content !== null) total += encoder.encode(content).length;
      }
      if (total > this.maxSnapshotBytes)
        throw new MemoryError('CONTENT_TOO_LARGE', 'Local snapshot capacity exceeded.');
    }

    let branchRef: string;
    try { branchRef = (await runGitText(this.dir, ['symbolic-ref', 'HEAD'])).trim(); }
    catch { throw new MemoryError('CONFLICT', 'Local vault HEAD is detached. Check out a branch before saving.'); }

    await this.ensureCleanTargets(paths);

    const tempDir = mkdtempSync(join(tmpdir(), 'memharbor-git-'));
    const tempIndex = join(tempDir, 'index');
    const indexEnv = { GIT_INDEX_FILE: tempIndex };
    const writtenShas = new Map<string, string>();
    try {
      if (base.commit !== EMPTY_COMMIT) {
        await runGitText(this.dir, ['read-tree', base.tree], { env: indexEnv });
      }
      for (const [path, content] of Object.entries(changes)) {
        if (content === null) {
          await runGitText(this.dir, ['update-index', '--force-remove', '--', path], { env: indexEnv });
        } else {
          const sha = (await runGitText(this.dir, ['hash-object', '-w', '--stdin'], { input: Buffer.from(content, 'utf8') })).trim();
          writtenShas.set(path, sha);
          await runGitText(this.dir, ['update-index', '--add', '--cacheinfo', `100644,${sha},${path}`], { env: indexEnv });
        }
      }
      const newTree = (await runGitText(this.dir, ['write-tree'], { env: indexEnv })).trim();
      const authorEnv = await this.commitEnv();
      const commitArgs = ['commit-tree', newTree, ...(base.commit === EMPTY_COMMIT ? [] : ['-p', base.commit]), '-m', message];
      const newCommit = (await runGitText(this.dir, commitArgs, { env: authorEnv })).trim();
      try {
        // Atomic non-forced compare-and-swap on the branch ref.
        await runGitText(this.dir, ['update-ref', branchRef, newCommit, base.commit]);
      } catch {
        conflict(await this.head());
      }
      // Sync only the committed paths into the main index and working tree so users see files immediately.
      for (const [path, content] of Object.entries(changes)) {
        const full = resolve(this.dir, path);
        if (content === null) {
          await runGitText(this.dir, ['update-index', '--force-remove', '--', path]);
          rmSync(full, { force: true });
          pruneEmptyParents(this.dir, path);
        } else {
          const sha = writtenShas.get(path)!;
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content, 'utf8');
          await runGitText(this.dir, ['update-index', '--add', '--cacheinfo', `100644,${sha},${path}`]);
        }
      }
      const updatedAt = (await runGitText(this.dir, ['show', '-s', '--format=%cI', newCommit])).trim() || new Date().toISOString();
      const files: Record<string, VersionedFile> = { ...base.files };
      for (const [path, content] of Object.entries(changes)) {
        if (content === null) delete files[path];
        else files[path] = { content, revision: writtenShas.get(path) ?? await blobSha(content) };
      }
      return { commit: newCommit, tree: newTree, files, updatedAt, ...(base.invalid?.length ? { invalid: [...base.invalid] } : {}) };
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  async commitFiles(base: Snapshot, changes: Record<string, string | null>, message: string): Promise<string> {
    return (await this.commitSnapshot(base, changes, message)).commit;
  }
}

export async function initLocalVault(dir: string, branch = 'main'): Promise<{ dir: string; created: boolean; branch: string }> {
  const target = resolve(dir);
  const existed = existsSync(join(target, '.git'));
  if (!existed) {
    mkdirSync(target, { recursive: true });
    await execFileAsync('git', ['init', '-b', branch, target]);
  }
  const activeBranch = (await runGitText(target, ['symbolic-ref', '--short', 'HEAD']).catch(() => branch)).trim() || branch;
  return { dir: target, created: !existed, branch: activeBranch };
}
