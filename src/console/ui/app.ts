import { diffLines, renderMarkdown, rewriteContextFrontMatter, utf8Bytes } from './markdown';

const FILES = ['CONTEXT.md', 'STATE.md', 'DECISIONS.md', 'TODO.md', 'SOURCES.md'] as const;
type MemoryFile = typeof FILES[number];
type SearchMatch = { file: MemoryFile; heading_path: string[]; start_line: number; end_line: number; excerpt: string; truncated: boolean };
type TopicEntry = {
  id: string; path: string; title: string; description?: string;
  aliases: string[]; tags: string[]; status: 'active' | 'paused' | 'completed' | 'archived';
  updated_at: string; matches?: SearchMatch[];
};
type ListResponse = { topics: TopicEntry[]; total: number; next_cursor: string | null; git_commit: string; skipped_topics?: number; search_scope?: string };
type FullTopic = { id: string; topic: string; path: string; git_commit: string; files: Record<string, string>; revisions: Record<string, string>; missing?: string[] };
type SessionInfo = { access: 'read' | 'write'; content_search: boolean; max_file_bytes: number; mode?: string; label?: string; legacy?: boolean };

const state = {
  token: '',
  isLocal: false,
  session: null as SessionInfo | null,
  topics: [] as TopicEntry[],
  total: 0,
  nextCursor: null as string | null,
  gitCommit: '',
  skippedTopics: 0,
  searchQuery: '',
  selectedId: null as string | null,
  selectedMeta: null as TopicEntry | null,
  loaded: null as FullTopic | null,
  activeFile: 'CONTEXT.md' as MemoryFile,
  viewMode: 'preview' as 'preview' | 'split' | 'edit',
  drafts: new Map<string, string>(),
  newFiles: new Set<string>(),
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function showToast(message: string) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout((showToast as unknown as { t?: number }).t);
  (showToast as unknown as { t?: number }).t = window.setTimeout(() => { el.hidden = true; }, 3200);
}

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (state.token) headers.set('Authorization', 'Bearer ' + state.token);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const res = await fetch(path, { ...init, headers });
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof data.error === 'string' ? data.error : 'INTERNAL_ERROR',
      typeof data.message === 'string' ? data.message : `HTTP ${res.status}`,
      data.details && typeof data.details === 'object' ? data.details as Record<string, unknown> : {},
    );
  }
  return data as T;
}

function setTheme(value: string) {
  const root = document.documentElement;
  if (value === 'light' || value === 'dark') root.setAttribute('data-theme', value);
  else root.removeAttribute('data-theme');
  try { localStorage.setItem('memharbor_theme', value); } catch { /* ignore */ }
}

function initTheme() {
  const select = $<HTMLSelectElement>('theme-select');
  let saved = 'system';
  try { saved = localStorage.getItem('memharbor_theme') || 'system'; } catch { /* ignore */ }
  select.value = ['system', 'light', 'dark'].includes(saved) ? saved : 'system';
  setTheme(select.value);
  select.addEventListener('change', () => setTheme(select.value));
}

// Progressive enhancement fallback for closedby="any" on browsers lacking HTMLDialogElement.closedBy.
function initDialogHelpers() {
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('close', () => { dialog.returnValue = ''; });
  }
  for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-close]')) {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.close!) as HTMLDialogElement | null;
      target?.close();
    });
  }
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e: PointerEvent, dialog: HTMLDialogElement) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[closedby="any"]')) {
      let pressedOutside = false;
      dialog.addEventListener('pointerdown', e => { pressedOutside = outside(e, dialog); });
      dialog.addEventListener('pointerup', e => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
    }
  }
}

function canWrite(): boolean {
  return state.session?.access === 'write';
}

function applySessionUI() {
  const s = state.session;
  const modeBadge = $('mode-badge');
  const accessBadge = $('access-badge');
  if (!s) {
    modeBadge.textContent = '未连接';
    accessBadge.hidden = true;
    $('btn-new').hidden = true;
    $('btn-admin').hidden = true;
    $('btn-auth').hidden = false;
    return;
  }
  const modeLabels: Record<string, string> = { 'local-git': 'Local Git', github: 'Local GitHub', demo: 'Demo', worker: 'Remote T2', remote: 'Remote Gateway' };
  modeBadge.textContent = s.label ? `${modeLabels[s.mode ?? ''] ?? 'MemHarbor'} · ${s.label}` : (modeLabels[s.mode ?? ''] ?? 'Remote T2');
  accessBadge.textContent = s.access === 'write' ? '读写权限' : '只读权限';
  accessBadge.hidden = false;
  $('btn-new').hidden = !canWrite();
  $('btn-admin').hidden = !canWrite();
  $('btn-auth').hidden = state.isLocal;

  const templateSelect = $<HTMLSelectElement>('create-template');
  for (const opt of templateSelect.options) {
    if (opt.value === 'note') opt.disabled = Boolean(s.legacy);
  }
  if (s.legacy) templateSelect.value = 'project';
  $<HTMLButtonElement>('btn-admin-index').disabled = Boolean(s.legacy || !s.content_search);
  $<HTMLButtonElement>('btn-admin-gc').disabled = Boolean(s.legacy);

  const scopeSelect = $<HTMLSelectElement>('scope-select');
  for (const opt of scopeSelect.options) {
    if (opt.value !== 'metadata') opt.disabled = !s.content_search;
  }
  if (!s.content_search) scopeSelect.value = 'metadata';

  for (const btn of document.querySelectorAll<HTMLButtonElement>('.seg')) {
    if (btn.dataset.view !== 'preview') btn.hidden = !canWrite();
  }
  if (!canWrite()) setViewMode('preview');
  updateTopicActionButtons();
}

function updateTopicActionButtons() {
  const writable = canWrite() && Boolean(state.loaded);
  $('btn-edit-meta').hidden = !writable;
  $('btn-move').hidden = !writable;
  $('btn-delete').hidden = !writable;
  updateDirtyState();
}

function hasUnsavedChanges(): boolean {
  return state.drafts.size > 0;
}

function updateDirtyState() {
  const dirty = hasUnsavedChanges();
  $('btn-save').hidden = !(canWrite() && dirty);
  $('btn-discard').hidden = !(canWrite() && dirty);
  const indicator = $('dirty-indicator');
  indicator.textContent = dirty ? `未保存更改：${[...state.drafts.keys()].join(', ')}` : '';
  const editor = $<HTMLTextAreaElement>('file-editor');
  const limit = state.session?.max_file_bytes ?? 262144;
  const used = utf8Bytes(editor.value);
  const counter = $('byte-counter');
  counter.textContent = `${used.toLocaleString()} / ${limit.toLocaleString()} B`;
  counter.style.color = used > limit ? 'var(--danger)' : '';
  renderFileTabs();
}

function setViewMode(mode: 'preview' | 'split' | 'edit') {
  state.viewMode = canWrite() ? mode : 'preview';
  const panes = $('editor-panes');
  panes.className = 'editor-panes view-' + state.viewMode;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.seg')) {
    btn.classList.toggle('active', btn.dataset.view === state.viewMode);
  }
  if (state.viewMode !== 'edit') renderPreview();
}

function currentFileContent(file: MemoryFile): string | null {
  if (state.drafts.has(file)) return state.drafts.get(file)!;
  if (state.loaded && Object.prototype.hasOwnProperty.call(state.loaded.files, file)) return state.loaded.files[file];
  return null;
}

function renderPreview() {
  const content = currentFileContent(state.activeFile);
  const preview = $('preview-col');
  if (content === null) {
    preview.replaceChildren();
    return;
  }
  renderMarkdown(preview, content, {
    isContext: state.activeFile === 'CONTEXT.md',
    onMemoryLink: (topicId, file) => {
      void selectTopic(topicId, (file && (FILES as readonly string[]).includes(file) ? file as MemoryFile : undefined));
    },
  });
}

function renderFileTabs() {
  const tabs = $('file-tabs');
  tabs.replaceChildren();
  if (!state.loaded) return;
  for (const file of FILES) {
    const exists = Object.prototype.hasOwnProperty.call(state.loaded.files, file) || state.newFiles.has(file);
    const dirty = state.drafts.has(file);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    btn.className = 'file-tab' + (state.activeFile === file ? ' active' : '') + (!exists ? ' missing' : '');
    btn.setAttribute('aria-selected', String(state.activeFile === file));
    btn.appendChild(document.createTextNode(file));
    if (dirty) {
      const dot = document.createElement('span');
      dot.className = 'dirty-dot';
      dot.title = '有未保存修改';
      btn.appendChild(dot);
    }
    btn.addEventListener('click', () => selectFile(file));
    tabs.appendChild(btn);
  }
}

function selectFile(file: MemoryFile) {
  state.activeFile = file;
  renderFileTabs();
  const content = currentFileContent(file);
  const missingBar = $('missing-file-bar');
  const panes = $('editor-panes');
  if (content === null) {
    missingBar.hidden = false;
    $('missing-file-text').textContent = `当前精简主题尚未创建可选文件 ${file}。`;
    $('btn-init-file').hidden = !canWrite();
    panes.hidden = true;
    return;
  }
  missingBar.hidden = true;
  panes.hidden = false;
  const editor = $<HTMLTextAreaElement>('file-editor');
  editor.value = content;
  editor.readOnly = !canWrite();
  renderPreview();
  updateDirtyState();
}

type TreeNode = { name: string; children: Map<string, TreeNode>; topics: TopicEntry[] };

function renderTopicButton(topic: TopicEntry, showFullPath: boolean): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'topic-item' + (state.selectedId === topic.id ? ' active' : '');
  const top = document.createElement('div');
  top.className = 'topic-item-top';
  const title = document.createElement('span');
  title.className = 'topic-item-title';
  title.textContent = topic.title;
  const dot = document.createElement('span');
  dot.className = 'status-dot status-' + topic.status;
  dot.title = topic.status;
  top.append(title, dot);
  btn.appendChild(top);
  if (showFullPath) {
    const p = document.createElement('div');
    p.className = 'topic-item-path mono';
    p.textContent = topic.path;
    btn.appendChild(p);
  }
  if (topic.matches?.length) {
    for (const m of topic.matches.slice(0, 2)) {
      const ex = document.createElement('div');
      ex.className = 'topic-item-excerpt';
      ex.textContent = `${m.file}:${m.start_line} — ${m.excerpt.slice(0, 140)}${m.excerpt.length > 140 ? '…' : ''}`;
      ex.addEventListener('click', (e) => {
        e.stopPropagation();
        void selectTopic(topic.id, m.file);
      });
      btn.appendChild(ex);
    }
  }
  btn.addEventListener('click', () => { void selectTopic(topic.id); });
  return btn;
}

function renderTreeNode(node: TreeNode, parent: HTMLElement) {
  for (const child of [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const details = document.createElement('details');
    details.className = 'tree-folder';
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = child.name;
    details.appendChild(summary);
    const wrap = document.createElement('div');
    wrap.className = 'tree-children';
    renderTreeNode(child, wrap);
    details.appendChild(wrap);
    parent.appendChild(details);
  }
  for (const topic of node.topics) {
    parent.appendChild(renderTopicButton(topic, false));
  }
}

function renderSidebar() {
  const tree = $('topic-tree');
  tree.replaceChildren();
  $('topic-count').textContent = state.searchQuery
    ? `命中 ${state.total} 条`
    : `共 ${state.total} 条记忆`;
  $('commit-short').textContent = state.gitCommit ? state.gitCommit.slice(0, 8) : '';

  const skipped = $('skipped-banner');
  if (state.skippedTopics > 0) {
    skipped.textContent = `注意：有 ${state.skippedTopics} 个主题因格式/校验问题被跳过，可在“运维 → Reconcile”中查看详情。`;
    skipped.hidden = false;
  } else {
    skipped.hidden = true;
  }

  $('load-more-wrap').hidden = !state.nextCursor;

  if (!state.topics.length) {
    const empty = document.createElement('p');
    empty.className = 'muted tiny-text';
    empty.style.padding = '12px';
    empty.textContent = state.searchQuery ? '没有匹配的记忆。' : '当前记忆库为空，点击右上角“新建记忆”开始。';
    tree.appendChild(empty);
    return;
  }

  if (state.searchQuery) {
    for (const topic of state.topics) tree.appendChild(renderTopicButton(topic, true));
    return;
  }

  const root: TreeNode = { name: '', children: new Map(), topics: [] };
  for (const topic of [...state.topics].sort((a, b) => a.path.localeCompare(b.path))) {
    const parts = topic.path.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = cur.children.get(parts[i]);
      if (!next) { next = { name: parts[i], children: new Map(), topics: [] }; cur.children.set(parts[i], next); }
      cur = next;
    }
    cur.topics.push(topic);
  }
  renderTreeNode(root, tree);
}

async function loadTopics(append = false) {
  if (!state.session) return;
  const query = $<HTMLInputElement>('search-input').value.trim();
  const status = $<HTMLSelectElement>('status-select').value;
  const scope = $<HTMLSelectElement>('scope-select').value;
  const includeArchived = $<HTMLInputElement>('include-archived').checked;

  const params = new URLSearchParams();
  params.set('limit', '100');
  if (append && state.nextCursor) params.set('cursor', state.nextCursor);
  if (query) {
    params.set('q', query);
    if (!state.session.legacy) {
      params.set('scope', state.session.content_search ? scope : 'metadata');
      if (status) params.set('status', status);
      params.set('include_archived', String(status === 'archived' ? true : includeArchived));
    }
  } else if (status) {
    params.set('status', status);
  }

  try {
    const res = await api<ListResponse>('/api/v1/topics?' + params.toString());
    state.searchQuery = query;
    state.topics = append ? [...state.topics, ...res.topics] : res.topics;
    state.total = res.total;
    state.nextCursor = res.next_cursor;
    state.gitCommit = res.git_commit;
    state.skippedTopics = res.skipped_topics ?? 0;
    if (state.selectedId) {
      const updated = state.topics.find(t => t.id === state.selectedId);
      if (updated) state.selectedMeta = updated;
    }
    renderSidebar();
  } catch (err) {
    if (err instanceof ApiError && err.code === 'PUBLISH_ERROR' && err.details.component === 'search_index') {
      showToast('正文索引尚未就绪，已切换为元数据搜索（可在“运维”中重建索引）。');
      $<HTMLSelectElement>('scope-select').value = 'metadata';
      if (!append) await loadTopics(false);
      return;
    }
    if (err instanceof ApiError && err.status === 401) {
      openAuthDialog('令牌已失效，请重新输入。');
      return;
    }
    showToast(err instanceof Error ? err.message : '加载失败');
  }
}

async function selectTopic(id: string, preferredFile?: MemoryFile, force = false) {
  if (!force && hasUnsavedChanges() && state.selectedId !== id) {
    if (!window.confirm('当前主题还有未保存更改，确定切换并放弃更改吗？')) return;
  }
  try {
    const full = await api<FullTopic>('/api/v1/topics/' + encodeURIComponent(id) + '?mode=full');
    state.selectedId = id;
    state.loaded = full;
    state.selectedMeta = state.topics.find(t => t.id === id) ?? {
      id, path: full.path, title: full.path.split('/').at(-1) ?? full.path,
      status: 'active', aliases: [], tags: [], updated_at: '',
    };
    state.drafts.clear();
    state.newFiles.clear();
    $('conflict-banner').hidden = true;
    $('empty-state').hidden = true;
    $('topic-view').hidden = false;

    renderTopicHeader();
    renderSidebar();
    updateTopicActionButtons();
    selectFile(preferredFile ?? 'CONTEXT.md');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '读取主题失败');
  }
}

function renderTopicHeader() {
  const m = state.selectedMeta;
  const full = state.loaded;
  if (!m || !full) return;
  $('topic-path').textContent = full.path;
  $('topic-title').textContent = m.title;
  const pill = $('topic-status');
  pill.textContent = m.status;
  pill.className = 'status-pill';
  const desc = $('topic-desc');
  if (m.description) { desc.textContent = m.description; desc.hidden = false; }
  else desc.hidden = true;
  $('topic-id-wrap').textContent = full.id;
  $('topic-updated').textContent = m.updated_at ? `更新于 ${m.updated_at.slice(0, 19).replace('T', ' ')}` : '';
  const tagsWrap = $('topic-tags');
  tagsWrap.replaceChildren();
  for (const alias of m.aliases ?? []) {
    const span = document.createElement('span');
    span.className = 'tag';
    span.textContent = '别名: ' + alias;
    tagsWrap.appendChild(span);
  }
  for (const tag of m.tags ?? []) {
    const span = document.createElement('span');
    span.className = 'tag';
    span.textContent = '#' + tag;
    tagsWrap.appendChild(span);
  }
}

function openSaveDialog() {
  if (!state.loaded || !hasUnsavedChanges()) return;
  const diffBox = $('save-diff');
  diffBox.replaceChildren();
  const changedFiles = [...state.drafts.keys()];
  $('save-summary').textContent = `将原子提交 ${changedFiles.length} 个文件到 ${state.loaded.path}：${changedFiles.join(', ')}`;

  for (const file of changedFiles) {
    const header = document.createElement('div');
    header.className = 'diff-file-header';
    header.textContent = file + (state.newFiles.has(file) ? ' (新建可选文件)' : '');
    diffBox.appendChild(header);

    const before = state.loaded.files[file] ?? '';
    const after = state.drafts.get(file)!;
    const rows = diffLines(before, after);
    let shown = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const nearChange = r.kind !== 'same'
        || rows.slice(Math.max(0, i - 2), Math.min(rows.length, i + 3)).some(x => x.kind !== 'same');
      if (!nearChange) continue;
      const line = document.createElement('div');
      line.className = 'diff-line diff-' + r.kind;
      line.textContent = (r.kind === 'add' ? '+ ' : r.kind === 'del' ? '- ' : '  ') + r.text;
      diffBox.appendChild(line);
      shown++;
    }
    if (!shown) {
      const none = document.createElement('div');
      none.className = 'diff-line diff-same';
      none.textContent = '（内容无变化）';
      diffBox.appendChild(none);
    }
  }
  $('save-error').textContent = '';
  $<HTMLInputElement>('save-reason').value = '';
  $<HTMLDialogElement>('dialog-save').showModal();
}

async function submitSave(e: SubmitEvent) {
  e.preventDefault();
  if (!state.loaded || !hasUnsavedChanges()) return;
  const reason = $<HTMLInputElement>('save-reason').value.trim();
  if (!reason) { $('save-error').textContent = '请填写提交理由。'; return; }
  const changed = [...state.drafts.entries()];
  const errEl = $('save-error');
  errEl.textContent = '';

  try {
    if (changed.length === 1 && !state.newFiles.has(changed[0][0])) {
      const [file, content] = changed[0];
      await api('/api/v1/topics/' + encodeURIComponent(state.loaded.id) + '/' + encodeURIComponent(file), {
        method: 'PUT',
        body: JSON.stringify({ content, reason, expected_revision: state.loaded.revisions[file] }),
      });
    } else {
      const files: Record<string, string> = {};
      const expected_revisions: Record<string, string | null> = {};
      for (const [file, content] of changed) {
        files[file] = content;
        expected_revisions[file] = state.loaded.revisions[file] ?? null;
      }
      await api('/api/v1/topics/' + encodeURIComponent(state.loaded.id) + '/checkpoint', {
        method: 'POST',
        body: JSON.stringify(state.session?.legacy
          ? { files, reason, expected_commit: state.loaded.git_commit }
          : { files, reason, expected_revisions }),
      });
    }
    $<HTMLDialogElement>('dialog-save').close();
    showToast('已提交并发布变更');
    const keepFile = state.activeFile;
    await loadTopics(false);
    await selectTopic(state.loaded.id, keepFile, true);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'CONFLICT') {
      $<HTMLDialogElement>('dialog-save').close();
      const banner = $('conflict-banner');
      banner.replaceChildren();
      const msg = document.createElement('span');
      msg.textContent = '保存冲突：该记忆在你读取后已被其他操作更新。你的草稿仍保留在编辑器中。';
      const reloadBtn = document.createElement('button');
      reloadBtn.type = 'button';
      reloadBtn.className = 'btn tiny';
      reloadBtn.textContent = '放弃草稿并加载最新版本';
      reloadBtn.addEventListener('click', () => { if (state.selectedId) void selectTopic(state.selectedId, state.activeFile, true); });
      banner.append(msg, reloadBtn);
      banner.hidden = false;
      return;
    }
    errEl.textContent = err instanceof Error ? err.message : '提交失败';
  }
}

function splitCsv(raw: string): string[] {
  return raw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
}

async function submitCreate(e: SubmitEvent) {
  e.preventDefault();
  const errEl = $('create-error');
  errEl.textContent = '';
  const path = $<HTMLInputElement>('create-path').value.trim();
  const title = $<HTMLInputElement>('create-heading').value.trim();
  const template = $<HTMLSelectElement>('create-template').value as 'project' | 'note';
  const status = $<HTMLSelectElement>('create-status').value;
  const description = $<HTMLInputElement>('create-desc').value.trim();
  const aliases = splitCsv($<HTMLInputElement>('create-aliases').value);
  const tags = splitCsv($<HTMLInputElement>('create-tags').value);
  const initial_context = $<HTMLTextAreaElement>('create-context').value;

  try {
    const res = await api<{ id: string; path: string }>('/api/v1/topics', {
      method: 'POST',
      body: JSON.stringify({
        path, title, status, aliases, tags, initial_context,
        ...(!state.session?.legacy && template === 'note' ? { template } : {}),
        ...(description ? { description } : {}),
      }),
    });
    $<HTMLDialogElement>('dialog-create').close();
    $<HTMLFormElement>('form-create').reset();
    showToast(`已创建主题 ${res.path}`);
    await loadTopics(false);
    await selectTopic(res.id, 'CONTEXT.md', true);
  } catch (err) {
    errEl.textContent = err instanceof Error ? err.message : '创建失败';
  }
}

function openMetaDialog() {
  if (!state.selectedMeta || !state.loaded) return;
  $<HTMLInputElement>('meta-heading').value = state.selectedMeta.title;
  $<HTMLSelectElement>('meta-status').value = state.selectedMeta.status;
  $<HTMLInputElement>('meta-desc').value = state.selectedMeta.description ?? '';
  $<HTMLInputElement>('meta-aliases').value = (state.selectedMeta.aliases ?? []).join(', ');
  $<HTMLInputElement>('meta-tags').value = (state.selectedMeta.tags ?? []).join(', ');
  $('meta-error').textContent = '';
  $<HTMLDialogElement>('dialog-meta').showModal();
}

function submitMeta(e: SubmitEvent) {
  e.preventDefault();
  if (!state.loaded) return;
  const title = $<HTMLInputElement>('meta-heading').value.trim();
  if (!title || /[\r\n]/.test(title)) { $('meta-error').textContent = '标题不能为空且必须为单行。'; return; }
  const currentContext = currentFileContent('CONTEXT.md') ?? '';
  const updated = rewriteContextFrontMatter(currentContext, {
    title,
    status: $<HTMLSelectElement>('meta-status').value,
    description: $<HTMLInputElement>('meta-desc').value,
    aliases: splitCsv($<HTMLInputElement>('meta-aliases').value),
    tags: splitCsv($<HTMLInputElement>('meta-tags').value),
  });
  if (updated === state.loaded.files['CONTEXT.md']) {
    $<HTMLDialogElement>('dialog-meta').close();
    showToast('元数据无变化');
    return;
  }
  state.drafts.set('CONTEXT.md', updated);
  $<HTMLDialogElement>('dialog-meta').close();
  selectFile('CONTEXT.md');
  openSaveDialog();
}

function openMoveDialog() {
  if (!state.loaded) return;
  $<HTMLInputElement>('move-path').value = state.loaded.path;
  $<HTMLInputElement>('move-reason').value = '';
  $('move-error').textContent = '';
  $<HTMLDialogElement>('dialog-move').showModal();
}

async function submitMove(e: SubmitEvent) {
  e.preventDefault();
  if (!state.loaded) return;
  const errEl = $('move-error');
  errEl.textContent = '';
  try {
    const res = await api<{ id: string; path: string }>('/api/v1/topics/' + encodeURIComponent(state.loaded.id) + '/move', {
      method: 'POST',
      body: JSON.stringify({
        path: $<HTMLInputElement>('move-path').value.trim(),
        reason: $<HTMLInputElement>('move-reason').value.trim(),
        expected_commit: state.loaded.git_commit,
      }),
    });
    $<HTMLDialogElement>('dialog-move').close();
    showToast(`已移动到 ${res.path}`);
    await loadTopics(false);
    await selectTopic(res.id, state.activeFile, true);
  } catch (err) {
    errEl.textContent = err instanceof Error ? err.message : '移动失败';
  }
}

function openDeleteDialog() {
  if (!state.loaded) return;
  $('delete-warning').textContent = `将从当前分支移除主题 ${state.loaded.path} 的直属规范文件（子主题保留；Git 历史不作物理擦除）。`;
  $<HTMLInputElement>('delete-confirm-path').value = '';
  $<HTMLInputElement>('delete-confirm-path').placeholder = state.loaded.path;
  $('delete-error').textContent = '';
  $<HTMLDialogElement>('dialog-delete').showModal();
}

async function submitDelete(e: SubmitEvent) {
  e.preventDefault();
  if (!state.loaded) return;
  const typed = $<HTMLInputElement>('delete-confirm-path').value.trim();
  if (typed !== state.loaded.path) {
    $('delete-error').textContent = '输入的路径不匹配，未执行删除。';
    return;
  }
  try {
    await api('/api/v1/topics/' + encodeURIComponent(state.loaded.id), {
      method: 'DELETE',
      body: JSON.stringify({ expected_commit: state.loaded.git_commit }),
    });
    $<HTMLDialogElement>('dialog-delete').close();
    state.selectedId = null;
    state.selectedMeta = null;
    state.loaded = null;
    state.drafts.clear();
    $('topic-view').hidden = true;
    $('empty-state').hidden = false;
    showToast('已删除该主题');
    await loadTopics(false);
  } catch (err) {
    $('delete-error').textContent = err instanceof Error ? err.message : '删除失败';
  }
}

async function runAdmin(endpoint: string, body: object) {
  const out = $('admin-output');
  out.hidden = false;
  out.textContent = '执行中…';
  try {
    const res = await api<object>(endpoint, { method: 'POST', body: JSON.stringify(body) });
    out.textContent = JSON.stringify(res, null, 2);
    await loadTopics(false);
  } catch (err) {
    out.textContent = JSON.stringify({ error: err instanceof ApiError ? err.code : 'ERROR', message: err instanceof Error ? err.message : String(err) }, null, 2);
  }
}

function openAuthDialog(errorText = '') {
  $('auth-error').textContent = errorText;
  $<HTMLInputElement>('input-token').value = '';
  $<HTMLDialogElement>('dialog-auth').showModal();
}

async function connectWithToken(token: string, remember: boolean): Promise<boolean> {
  state.token = token;
  try {
    state.session = await api<SessionInfo>('/api/v1/session');
    if (remember) {
      try { sessionStorage.setItem('memharbor_token', token); } catch { /* ignore */ }
    } else {
      try { sessionStorage.removeItem('memharbor_token'); } catch { /* ignore */ }
    }
    applySessionUI();
    await loadTopics(false);
    return true;
  } catch (err) {
    state.token = '';
    state.session = null;
    applySessionUI();
    $('auth-error').textContent = err instanceof Error ? err.message : '认证失败';
    return false;
  }
}

async function bootstrap() {
  // In Local T1 (`memharbor ui`), /console/bootstrap returns an ephemeral localhost session token.
  try {
    const res = await fetch('/console/bootstrap', { method: 'POST', headers: { 'X-MemHarbor-Console': '1' } });
    if (res.ok) {
      const data = await res.json() as SessionInfo & { token: string };
      state.isLocal = true;
      state.token = data.token;
      state.session = data;
      applySessionUI();
      await loadTopics(false);
      return;
    }
  } catch { /* fall through to remote token sign-in */ }

  let saved = '';
  try { saved = sessionStorage.getItem('memharbor_token') || ''; } catch { /* ignore */ }
  if (saved && await connectWithToken(saved, true)) return;
  openAuthDialog();
}

function wireEvents() {
  const searchInput = $<HTMLInputElement>('search-input');
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.isComposing || e.keyCode === 229)) e.preventDefault();
  });
  $('search-form').addEventListener('submit', (e) => { e.preventDefault(); void loadTopics(false); });
  $('scope-select').addEventListener('change', () => { if (searchInput.value.trim()) void loadTopics(false); });
  $('status-select').addEventListener('change', () => { void loadTopics(false); });
  $('include-archived').addEventListener('change', () => { if (searchInput.value.trim()) void loadTopics(false); });
  $('btn-load-more').addEventListener('click', () => { void loadTopics(true); });
  $('btn-refresh').addEventListener('click', () => {
    void loadTopics(false);
    if (state.selectedId && !hasUnsavedChanges()) void selectTopic(state.selectedId, state.activeFile, true);
  });

  $('btn-auth').addEventListener('click', () => openAuthDialog());
  $('btn-auth-cancel').addEventListener('click', () => $<HTMLDialogElement>('dialog-auth').close());
  $('form-auth').addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $<HTMLInputElement>('input-token').value.trim();
    const remember = $<HTMLInputElement>('input-remember-tab').checked;
    if (!token) return;
    if (await connectWithToken(token, remember)) $<HTMLDialogElement>('dialog-auth').close();
  });

  $('btn-new').addEventListener('click', () => { $('create-error').textContent = ''; $<HTMLDialogElement>('dialog-create').showModal(); });
  $('form-create').addEventListener('submit', (e) => { void submitCreate(e); });

  $('btn-edit-meta').addEventListener('click', openMetaDialog);
  $('form-meta').addEventListener('submit', submitMeta);
  $('btn-move').addEventListener('click', openMoveDialog);
  $('form-move').addEventListener('submit', (e) => { void submitMove(e); });
  $('btn-delete').addEventListener('click', openDeleteDialog);
  $('form-delete').addEventListener('submit', (e) => { void submitDelete(e); });

  $('btn-copy-uri').addEventListener('click', async () => {
    if (!state.loaded) return;
    const uri = `memory://topics/${state.loaded.id}/${state.activeFile}`;
    try { await navigator.clipboard.writeText(uri); showToast('已复制 ' + uri); }
    catch { showToast(uri); }
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>('.seg')) {
    btn.addEventListener('click', () => setViewMode(btn.dataset.view as 'preview' | 'split' | 'edit'));
  }

  $('btn-init-file').addEventListener('click', () => {
    if (!canWrite() || !state.loaded) return;
    const defaults: Record<MemoryFile, string> = {
      'CONTEXT.md': '',
      'STATE.md': '# Current State\n\n## Current Status\n\n',
      'DECISIONS.md': '# Decisions\n\n',
      'TODO.md': '# TODO\n\n- [ ] ',
      'SOURCES.md': '# Sources\n\n',
    };
    state.newFiles.add(state.activeFile);
    state.drafts.set(state.activeFile, defaults[state.activeFile]);
    setViewMode('split');
    selectFile(state.activeFile);
  });

  const editor = $<HTMLTextAreaElement>('file-editor');
  editor.addEventListener('input', () => {
    if (!state.loaded || !canWrite()) return;
    const original = state.loaded.files[state.activeFile];
    if (original !== undefined && editor.value === original) state.drafts.delete(state.activeFile);
    else state.drafts.set(state.activeFile, editor.value);
    if (state.viewMode === 'split') renderPreview();
    updateDirtyState();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      if (canWrite() && hasUnsavedChanges()) { e.preventDefault(); openSaveDialog(); }
    }
  });

  $('btn-discard').addEventListener('click', () => {
    if (!state.loaded) return;
    state.drafts.clear();
    state.newFiles.clear();
    $('conflict-banner').hidden = true;
    selectFile(state.activeFile);
    showToast('已放弃未保存更改');
  });
  $('btn-save').addEventListener('click', openSaveDialog);
  $('form-save').addEventListener('submit', (e) => { void submitSave(e); });

  $('btn-admin').addEventListener('click', () => {
    $('admin-output').hidden = true;
    $<HTMLDialogElement>('dialog-admin').showModal();
  });
  $('btn-admin-reconcile').addEventListener('click', () => { void runAdmin('/api/v1/admin/reconcile', { all: true }); });
  $('btn-admin-index').addEventListener('click', () => { void runAdmin('/api/v1/admin/search-index', {}); });
  $('btn-admin-gc').addEventListener('click', () => {
    const days = Number($<HTMLInputElement>('gc-days').value);
    void runAdmin('/api/v1/admin/gc', { retain_days: days });
  });
}

initTheme();
initDialogHelpers();
wireEvents();
void bootstrap();
