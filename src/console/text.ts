// Pure, DOM-free text helpers shared by the Web Console UI and Node tests.

export type DiffRow = { kind: 'same' | 'add' | 'del'; text: string; oldLine?: number; newLine?: number };

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function stripFrontMatter(markdown: string): { frontMatter: string | null; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return { frontMatter: null, body: markdown };
  return { frontMatter: match[1], body: markdown.slice(match[0].length) };
}

// Compute a clean line-by-line unified diff with bounded memory for review dialogs.
export function diffLines(before: string, after: string): DiffRow[] {
  const a = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const b = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n');
  if (a.length * b.length > 400_000) {
    return [
      ...a.map((text, idx): DiffRow => ({ kind: 'del', text, oldLine: idx + 1 })),
      ...b.map((text, idx): DiffRow => ({ kind: 'add', text, newLine: idx + 1 })),
    ];
  }
  const m = a.length, n = b.length;
  const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      rows.push({ kind: 'same', text: a[i], oldLine: i + 1, newLine: j + 1 });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ kind: 'del', text: a[i], oldLine: i + 1 });
      i++;
    } else {
      rows.push({ kind: 'add', text: b[j], newLine: j + 1 });
      j++;
    }
  }
  while (i < m) { rows.push({ kind: 'del', text: a[i], oldLine: i + 1 }); i++; }
  while (j < n) { rows.push({ kind: 'add', text: b[j], newLine: j + 1 }); j++; }
  return rows;
}

// Rewrites core metadata fields in CONTEXT.md YAML front matter while preserving custom fields & body.
export function rewriteContextFrontMatter(
  original: string,
  updates: { title: string; status: string; description: string; aliases: string[]; tags: string[] },
): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(original);
  if (!match) return original;
  const eol = match[1].endsWith('\r\n') ? '\r\n' : '\n';
  const lines = match[2].split(/\r?\n/);
  const managed = new Set(['title', 'status', 'description', 'aliases', 'tags']);
  const preserved: string[] = [];
  let skipBlock = false;
  for (const line of lines) {
    const keyMatch = /^([A-Za-z_][A-Za-z0-9_-]*):/.exec(line);
    if (keyMatch) {
      skipBlock = managed.has(keyMatch[1]);
      if (!skipBlock) preserved.push(line);
    } else if (!skipBlock) {
      preserved.push(line);
    }
  }
  const out = [...preserved];
  out.push('title: ' + JSON.stringify(updates.title.trim()));
  out.push('status: ' + updates.status);
  if (updates.description.trim()) out.push('description: ' + JSON.stringify(updates.description.trim()));
  out.push('aliases: ' + JSON.stringify(updates.aliases));
  out.push('tags: ' + JSON.stringify(updates.tags));
  return match[1] + out.join(eol) + match[3] + original.slice(match[0].length);
}
