#!/usr/bin/env node
// MemHarbor T0 vault helper. Zero dependencies; Node.js 18+.
//   node vault.mjs lint <vault> [--standalone]
//   node vault.mjs index <vault> [--check]
//   node vault.mjs new <vault> <path> --title <title> [--description <text>] [--alias <a>]... [--tag <t>]...
// Never commits, pushes or prints memory bodies. Output is one JSON object; exit code 1 means action needed.
import { lstatSync, readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const FILES = ['CONTEXT.md', 'STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md'];
const KEYS = new Set(['id', 'path', 'title', 'status', 'description', 'aliases', 'tags']);
const STATUS = new Set(['active', 'paused', 'completed', 'archived']);
const SEGMENT = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}_-]{0,63}$/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MARKER = '<!-- memharbor-index:v1 -->';
const MAX_BYTES = 262144;

export function validPath(path) {
  return typeof path === 'string' && path.length <= 1024 && path === path.normalize('NFC')
    && path.split('/').every(segment => SEGMENT.test(segment));
}

// Parses the YAML subset MemHarbor writes. Anything else is reported, not guessed.
export function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { error: 'missing_front_matter' };
  // Collect raw scalars first so folded continuation lines (long values) join before parsing.
  const entries = [];
  let last = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const item = /^\s*-\s+(.*)$/.exec(line), entry = entries.at(-1);
    if (item && entry && !entry.raw) { (entry.items ??= []).push(last = { raw: item[1] }); continue; }
    const pair = /^([A-Za-z_]+):(?:\s+(.*))?$/.exec(line);
    if (!pair && /^\s/.test(line) && last?.raw) { last.raw = last.raw.endsWith('\\') ? last.raw.slice(0, -1) + line.trim() : last.raw + ' ' + line.trim(); continue; }
    if (!pair) return { error: 'unsupported_yaml' };
    entries.push(last = { key: pair[1], raw: (pair[2] ?? '').trim() });
  }
  const fields = {};
  for (const entry of entries) {
    if (Object.hasOwn(fields, entry.key)) return { error: 'duplicate_key' };
    // A key with no value is YAML null unless block items follow.
    const value = entry.items ? entry.items.map(item => scalar(item.raw)) : entry.raw ? scalar(entry.raw) : null;
    if (value === undefined || (Array.isArray(value) && entry.items && value.includes(undefined))) return { error: 'unsupported_yaml' };
    fields[entry.key] = value;
  }
  return { fields };
}
function scalar(raw) {
  if (!/^["'\[]/.test(raw)) raw = raw.replace(/\s+#.*$/, '');
  if (raw.startsWith('"')) { try { return JSON.parse(raw); } catch { return undefined; } }
  if (raw.startsWith("'")) return /^'((?:[^']|'')*)'$/.test(raw) ? raw.slice(1, -1).replace(/''/g, "'") : undefined;
  if (raw.startsWith('[')) { try { const value = JSON.parse(raw); return Array.isArray(value) ? value : undefined; } catch { return undefined; } }
  if (/^[|>&*!{%@`]/.test(raw)) return undefined;
  if (/^(~|null|Null|NULL)$/.test(raw)) return null;
  if (/^(true|True|TRUE|false|False|FALSE)$/.test(raw)) return raw.toLowerCase() === 'true';
  if (/^[-+]?(\d[\d_]*(\.\d*)?|\.\d+)([eE][-+]?\d+)?$|^0x[0-9a-fA-F]+$|^0o[0-7]+$|^[-+]?\.(inf|Inf|INF)$|^\.(nan|NaN|NAN)$/.test(raw)) return Number(raw.replace(/_/g, ''));
  return raw;
}

function walk(root) {
  const found = [];
  const visit = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(full);
      else if (FILES.includes(entry.name)) found.push(relative(root, full).split(sep).join('/'));
    }
  };
  visit(root);
  return found.sort();
}

export function lint(root, { standalone = false } = {}) {
  const errors = [], warnings = [], topics = [], dirs = new Map();
  const fail = (path, reason) => errors.push({ path, reason });
  for (const file of walk(root)) {
    const slash = file.lastIndexOf('/'), dir = slash < 0 ? '' : file.slice(0, slash);
    if (!validPath(dir)) { fail(file, dir.normalize('NFC') !== dir ? 'non_nfc' : 'invalid_directory'); continue; }
    const stat = lstatSync(join(root, file));
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o111)) { fail(file, 'not_regular_file'); continue; }
    if (stat.size > MAX_BYTES) { fail(file, 'too_large'); continue; }
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(join(root, file))); }
    catch { fail(file, 'invalid_utf8'); continue; }
    if (text.includes('\0')) { fail(file, 'nul_character'); continue; }
    if (!dirs.has(dir)) dirs.set(dir, {});
    dirs.get(dir)[file.slice(slash + 1)] = text;
  }
  for (const [dir, files] of dirs) {
    const context = files['CONTEXT.md'];
    if (context === undefined) { fail(dir, 'missing_context'); continue; }
    if (context.startsWith('﻿')) { fail(dir + '/CONTEXT.md', 'bom'); continue; }
    const { fields, error } = frontMatter(context);
    if (error) { fail(dir + '/CONTEXT.md', error); continue; }
    const bad = reason => fail(dir + '/CONTEXT.md', reason);
    const unknown = Object.keys(fields).filter(key => !KEYS.has(key));
    if (unknown.length) warnings.push({ path: dir + '/CONTEXT.md', reason: 'custom_fields', fields: unknown });
    if (fields.id === undefined || fields.id === null || fields.id === '') { if (!standalone) { bad('missing_id'); continue; } }
    else if (typeof fields.id !== 'string' || !UUID.test(fields.id)) { bad('invalid_id'); continue; }
    if (fields.path !== dir) { bad('path_mismatch'); continue; }
    if (typeof fields.title !== 'string' || !fields.title.trim() || /[\r\n]/.test(fields.title)) { bad('invalid_title'); continue; }
    if (!STATUS.has(fields.status)) { bad('invalid_status'); continue; }
    if (fields.description !== undefined && typeof fields.description !== 'string') { bad('invalid_description'); continue; }
    if (['aliases', 'tags'].some(key => fields[key] !== undefined && !(Array.isArray(fields[key]) && fields[key].every(v => typeof v === 'string'))))
    { bad('invalid_list'); continue; }
    topics.push({ path: dir, id: fields.id || null, title: fields.title, status: fields.status, aliases: fields.aliases ?? [], tags: fields.tags ?? [] });
  }
  const ids = new Map();
  for (const topic of topics) if (topic.id) ids.set(topic.id, [...(ids.get(topic.id) ?? []), topic.path]);
  for (const paths of ids.values()) if (paths.length > 1) for (const path of paths) fail(path, 'duplicate_id');
  const index = join(root, 'INDEX.md');
  if (existsSync(index)) {
    const current = readFileSync(index, 'utf8');
    if (!current.includes(MARKER)) warnings.push({ path: 'INDEX.md', reason: 'unmanaged_index' });
    else if (!errors.length && current !== render(topics)) warnings.push({ path: 'INDEX.md', reason: 'stale_index' });
  }
  return { ok: !errors.length, topics: topics.length, errors, warnings, rows: topics };
}

const cell = value => value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
export function render(topics) {
  const rows = [...topics].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    .map(t => '| ' + [t.path, t.title, t.status, JSON.stringify(t.aliases), JSON.stringify(t.tags)].map(cell).join(' | ') + ' |');
  return ['# Memory Index', '', MARKER, '', '| path | title | status | aliases | tags |', '| --- | --- | --- | --- | --- |', ...rows, ''].join('\n');
}

function writeIndex(root, check) {
  const result = lint(root, { standalone: true });
  const index = join(root, 'INDEX.md');
  if (!result.ok) return { ok: false, reason: 'lint_errors', errors: result.errors };
  if (existsSync(index) && !readFileSync(index, 'utf8').includes(MARKER)) return { ok: false, reason: 'unmanaged_index' };
  const content = render(result.rows);
  const current = existsSync(index) ? readFileSync(index, 'utf8') : null;
  if (check) return { ok: current === content, reason: current === content ? 'current' : 'stale_index' };
  if (current !== content) writeFileSync(index, content);
  return { ok: true, written: current !== content, topics: result.rows.length };
}

function create(root, path, options) {
  path = path.normalize('NFC');
  const title = (options.title ?? '').trim();
  if (!validPath(path)) return { ok: false, reason: 'invalid_path' };
  if (!title || title.length > 500 || /[\r\n]/.test(title)) return { ok: false, reason: 'invalid_title' };
  if (FILES.some(name => existsSync(join(root, ...path.split('/'), name)))) return { ok: false, reason: 'already_exists' };
  const id = randomUUID();
  const lines = ['---', 'id: ' + id, 'path: ' + JSON.stringify(path), 'title: ' + JSON.stringify(title), 'status: active',
    ...(options.description ? ['description: ' + JSON.stringify(options.description)] : []),
    'aliases: ' + JSON.stringify(options.alias), 'tags: ' + JSON.stringify(options.tag), '---', '', '# ' + title, ''];
  mkdirSync(join(root, ...path.split('/')), { recursive: true });
  writeFileSync(join(root, ...path.split('/'), 'CONTEXT.md'), lines.join('\n'), { flag: 'wx' });
  const index = join(root, 'INDEX.md');
  const indexed = existsSync(index) && readFileSync(index, 'utf8').includes(MARKER) ? writeIndex(root, false) : undefined;
  return { ok: true, id, path, file: path + '/CONTEXT.md', ...(indexed ? { index: indexed } : {}) };
}

function main(argv) {
  const [command, root, ...rest] = argv;
  if (!command || !root || !existsSync(root)) return { ok: false, reason: 'usage', usage: 'lint|index|new <vault> ...' };
  if (command === 'lint') { const { rows: _rows, ...result } = lint(root, { standalone: rest.includes('--standalone') }); return result; }
  if (command === 'index') return writeIndex(root, rest.includes('--check'));
  if (command === 'new') {
    const [path, ...flags] = rest, options = { alias: [], tag: [] };
    for (let i = 0; i < flags.length; i += 2) {
      const key = flags[i]?.replace(/^--/, ''), value = flags[i + 1];
      if (!['title', 'description', 'alias', 'tag'].includes(key) || value === undefined) return { ok: false, reason: 'usage' };
      if (Array.isArray(options[key])) options[key].push(value); else options[key] = value;
    }
    return path ? create(root, path, options) : { ok: false, reason: 'usage' };
  }
  return { ok: false, reason: 'usage' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = main(process.argv.slice(2));
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
