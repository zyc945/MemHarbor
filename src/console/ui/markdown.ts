// Safe programmatic DOM Markdown renderer.
// Never uses innerHTML or eval; treats all memory content as untrusted data.
import { stripFrontMatter } from '../text';
export { diffLines, rewriteContextFrontMatter, stripFrontMatter, utf8Bytes, type DiffRow } from '../text';

function safeHref(raw: string): { href: string; memoryTarget?: { topic: string; file?: string } } | null {
  const trimmed = raw.trim();
  const mem = /^memory:\/\/topics\/([0-9a-f-]{36})(?:\/([A-Z]+\.md))?$/i.exec(trimmed);
  if (mem) return { href: trimmed, memoryTarget: { topic: mem[1].toLowerCase(), file: mem[2] } };
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'https:' || url.protocol === 'http:') return { href: url.href };
  } catch { /* reject relative/javascript/data URLs */ }
  return null;
}

function renderInline(text: string, onMemoryLink?: (topic: string, file?: string) => void): DocumentFragment {
  const frag = document.createDocumentFragment();
  const pattern = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\n]+)\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) frag.appendChild(document.createTextNode(text.slice(last, match.index)));
    if (match[1] !== undefined) {
      const code = document.createElement('code');
      code.textContent = match[1];
      frag.appendChild(code);
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const parsed = safeHref(match[3]);
      if (parsed) {
        const a = document.createElement('a');
        a.textContent = match[2];
        if (parsed.memoryTarget && onMemoryLink) {
          a.href = '#topic/' + parsed.memoryTarget.topic;
          a.className = 'memory-link';
          const target = parsed.memoryTarget;
          a.addEventListener('click', (e) => { e.preventDefault(); onMemoryLink(target.topic, target.file); });
        } else {
          a.href = parsed.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        frag.appendChild(a);
      } else {
        frag.appendChild(document.createTextNode(match[0]));
      }
    } else if (match[4] !== undefined) {
      const strong = document.createElement('strong');
      strong.textContent = match[4];
      frag.appendChild(strong);
    } else if (match[5] !== undefined) {
      const del = document.createElement('del');
      del.textContent = match[5];
      frag.appendChild(del);
    } else if (match[6] !== undefined) {
      const em = document.createElement('em');
      em.textContent = match[6];
      frag.appendChild(em);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
  return frag;
}

export function renderMarkdown(
  container: HTMLElement,
  markdown: string,
  options: { isContext?: boolean; onMemoryLink?: (topic: string, file?: string) => void } = {},
) {
  const frag = document.createDocumentFragment();
  const { body } = options.isContext ? stripFrontMatter(markdown) : { body: markdown };
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // Fenced code block
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const marker = fence[1][0], len = fence[1].length, lang = fence[2].trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
        if (close && close[1][0] === marker && close[1].length >= len) { i++; break; }
        codeLines.push(lines[i]);
        i++;
      }
      const wrap = document.createElement('div');
      wrap.className = 'md-code-wrap';
      if (lang) {
        const label = document.createElement('div');
        label.className = 'md-code-lang';
        label.textContent = lang;
        wrap.appendChild(label);
      }
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      wrap.appendChild(pre);
      frag.appendChild(wrap);
      continue;
    }

    // Heading
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const h = document.createElement('h' + heading[1].length);
      h.appendChild(renderInline(heading[2], options.onMemoryLink));
      frag.appendChild(h);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(line)) {
      frag.appendChild(document.createElement('hr'));
      i++;
      continue;
    }

    // Blockquote
    if (/^ {0,3}>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^ {0,3}>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^ {0,3}>\s?/, ''));
        i++;
      }
      const bq = document.createElement('blockquote');
      const p = document.createElement('p');
      p.appendChild(renderInline(quoteLines.join(' '), options.onMemoryLink));
      bq.appendChild(p);
      frag.appendChild(bq);
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (row: string) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
      const headers = parseRow(line);
      i += 2;
      const tableWrap = document.createElement('div');
      tableWrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const headTr = document.createElement('tr');
      for (const cell of headers) {
        const th = document.createElement('th');
        th.appendChild(renderInline(cell, options.onMemoryLink));
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const tr = document.createElement('tr');
        for (const cell of parseRow(lines[i])) {
          const td = document.createElement('td');
          td.appendChild(renderInline(cell, options.onMemoryLink));
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
        i++;
      }
      table.appendChild(tbody);
      tableWrap.appendChild(table);
      frag.appendChild(tableWrap);
      continue;
    }

    // List (unordered / ordered / task list)
    const listMatch = /^ {0,3}([-+*]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (listMatch) {
      const ordered = /^\d/.test(listMatch[1]);
      const listEl = document.createElement(ordered ? 'ol' : 'ul');
      while (i < lines.length) {
        const item = /^ {0,3}([-+*]|\d{1,9}[.)])\s+(.*)$/.exec(lines[i]);
        if (!item || (/^\d/.test(item[1]) !== ordered)) break;
        const li = document.createElement('li');
        const task = /^\[([ xX])\]\s+(.*)$/.exec(item[2]);
        if (task) {
          li.className = 'md-task';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = task[1].toLowerCase() === 'x';
          cb.disabled = true;
          cb.setAttribute('aria-label', cb.checked ? 'Completed task' : 'Open task');
          li.appendChild(cb);
          li.appendChild(document.createTextNode(' '));
          li.appendChild(renderInline(task[2], options.onMemoryLink));
        } else {
          li.appendChild(renderInline(item[2], options.onMemoryLink));
        }
        listEl.appendChild(li);
        i++;
      }
      frag.appendChild(listEl);
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim()
      && !/^ {0,3}(#{1,6}\s+|`{3,}|~{3,}|>\s?|[-+*]\s+|\d{1,9}[.)]\s+|(?:[-*_]\s*){3,}$)/.test(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    const p = document.createElement('p');
    for (let k = 0; k < paraLines.length; k++) {
      if (k > 0) p.appendChild(document.createElement('br'));
      p.appendChild(renderInline(paraLines[k], options.onMemoryLink));
    }
    frag.appendChild(p);
  }

  if (!frag.childNodes.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = '（内容为空）';
    frag.appendChild(empty);
  }
  container.replaceChildren(frag);
}
