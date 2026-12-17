/*
 * The standalone app: a library page and a reading page. The reading page is nothing but the
 * <paper-reader> element, the same one other apps embed, so using this app tests the embed.
 */
// Excalidraw loads its fonts from here (served by this app, see vite.config.ts) before its CDN.
(window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = '/excalidraw/';
import '@paper-reader/reader';
import type { PaperMeta, ReadingStatus } from '@paper-reader/core';
import { showNoteView } from './note-view.js';
import { showNotesIndex } from './notes-index.js';

const main = document.getElementById('main')!;
const crumb = document.getElementById('crumb')!;
const serverEl = document.getElementById('server')!;

function setActiveNav(section: 'papers' | 'notes') {
  for (const link of document.querySelectorAll<HTMLAnchorElement>('.site-nav a[data-nav]')) {
    if (link.dataset.nav === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

async function checkServer() {
  try {
    const res = await fetch('/api/health');
    const h = await res.json();
    serverEl.textContent = `Library: ${h.library}`;
    serverEl.dataset.ok = 'true';
  } catch {
    serverEl.textContent = 'Server not running: start it with `npm run dev`';
    serverEl.dataset.ok = 'false';
  }
}

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/** Formats active reading seconds for the library row: "<1m read", "12m read", "1h 15m read". */
function fmtReadingTime(seconds: number): string {
  if (seconds < 60) return '<1m read';
  const totalMinutes = Math.round(seconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (!hours) return `${minutes}m read`;
  return minutes ? `${hours}h ${minutes}m read` : `${hours}h read`;
}

/** "2026-11" → "Nov 2026"; "2026" stays. */
function fmtPublished(p: string) {
  const [y, m] = p.split('-').map(Number);
  if (!m) return String(y);
  return new Date(Date.UTC(y!, m - 1, 1)).toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** Up to three names; more become "First et al." */
function fmtAuthors(a: string[]) {
  return a.length > 3 ? `${a[0]} et al.` : a.join(', ');
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const STATUS_ORDER: ReadingStatus[] = ['unread', 'reading', 'read'];
const STATUS_LABEL: Record<ReadingStatus, string> = { unread: 'Unread', reading: 'Reading', read: 'Read' };

function statusOf(meta: PaperMeta): ReadingStatus {
  return meta.status ?? 'unread';
}

interface PaperRowCallbacks {
  onUpdated: (next: PaperMeta) => void;
  onSelectTag: (tag: string) => void;
}

/** One paper in the list: its title, metadata, reading status pill, and custom tags. */
function paperRow(p: PaperMeta, cbs: PaperRowCallbacks): HTMLLIElement {
  const li = el('li', { className: 'paper' });
  let addingTag = false;

  const patchPaper = async (slug: string, patch: Record<string, unknown>): Promise<PaperMeta | null> => {
    const res = await fetch(`/api/papers/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }).catch(() => null);
    if (!res?.ok) return null;
    return (await res.json()) as PaperMeta;
  };

  const show = (meta: PaperMeta) => {
    const bits: (Node | string)[] = [];
    if (meta.authors?.length) bits.push(el('span', { textContent: fmtAuthors(meta.authors), title: meta.authors.join(', ') }));
    if (meta.affiliation) bits.push(el('span', { textContent: meta.affiliation }));
    if (meta.venue) bits.push(el('span', { className: 'venue', textContent: meta.venue }));
    if (meta.sourceUrl) bits.push(el('a', { className: 'src', href: meta.sourceUrl, target: '_blank', rel: 'noopener noreferrer', textContent: hostOf(meta.sourceUrl), title: meta.sourceUrl }));
    if (meta.published) bits.push(el('span', { textContent: fmtPublished(meta.published) }));
    if (!bits.length) bits.push(el('span', { textContent: `Added ${fmtDate(meta.addedAt)}` }));
    if (meta.readingSeconds && meta.readingSeconds > 0) {
      bits.push(
        el('span', {
          className: 'read-time',
          textContent: fmtReadingTime(meta.readingSeconds),
          ...(meta.lastReadAt ? { title: `Last read ${fmtDate(meta.lastReadAt)}` } : {}),
        }),
      );
    }
    const line = el('p', { className: 'm' });
    bits.forEach((b, i) => line.append(...(i ? [el('span', { className: 'dot', textContent: '·', ariaHidden: 'true' }), b] : [b])));

    // Status pill (click to cycle Unread -> Reading -> Read) + custom tags + inline "+ tag"
    const curStatus = statusOf(meta);
    const statusBtn = el('button', {
      type: 'button',
      className: `paper-status ${curStatus}`,
      textContent: STATUS_LABEL[curStatus],
      title: 'Click to change reading status (Unread → Reading → Read)',
    });
    statusBtn.addEventListener('click', async () => {
      const nextStatus = STATUS_ORDER[(STATUS_ORDER.indexOf(curStatus) + 1) % STATUS_ORDER.length]!;
      statusBtn.disabled = true;
      const updated = await patchPaper(meta.slug, { status: nextStatus });
      if (updated) cbs.onUpdated(updated);
      else statusBtn.disabled = false;
    });

    const tagsRow = el('div', { className: 'paper-tags-row' }, statusBtn);
    for (const tag of meta.tags ?? []) {
      const tagBtn = el('button', {
        type: 'button',
        className: 'paper-tag-name',
        textContent: tag,
        title: `Filter by "${tag}"`,
      });
      tagBtn.addEventListener('click', () => cbs.onSelectTag(tag));
      const rmBtn = el('button', {
        type: 'button',
        className: 'paper-tag-rm',
        textContent: '×',
        title: `Remove "${tag}"`,
      });
      rmBtn.addEventListener('click', async () => {
        const nextTags = (meta.tags ?? []).filter((t) => t !== tag);
        const updated = await patchPaper(meta.slug, { tags: nextTags });
        if (updated) cbs.onUpdated(updated);
      });
      tagsRow.append(el('span', { className: 'paper-tag' }, tagBtn, rmBtn));
    }

    if (addingTag) {
      const tagInput = el('input', {
        type: 'text',
        className: 'paper-tag-input',
        placeholder: 'Add tag…',
        maxLength: 40,
      });
      tagInput.setAttribute('list', 'library-tags-datalist');
      tagInput.setAttribute('aria-label', `Add tag to ${meta.title}`);
      let committed = false;
      const commit = async () => {
        if (committed) return;
        committed = true;
        const raw = tagInput.value.replace(/^#+/, '').trim();
        addingTag = false;
        if (!raw) {
          show(meta);
          return;
        }
        const nextTags = [...(meta.tags ?? []), ...raw.split(/\s*,\s*/).filter(Boolean)];
        const updated = await patchPaper(meta.slug, { tags: nextTags });
        if (updated) cbs.onUpdated(updated);
        else show(meta);
      };
      tagInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          void commit();
        } else if (e.key === 'Escape') {
          committed = true;
          addingTag = false;
          show(meta);
        }
      });
      tagInput.addEventListener('blur', () => void commit());
      tagsRow.append(tagInput);
      requestAnimationFrame(() => tagInput.focus());
    } else {
      const addBtn = el('button', { type: 'button', className: 'paper-tag-add', textContent: '+ tag' });
      addBtn.addEventListener('click', () => {
        addingTag = true;
        show(meta);
      });
      tagsRow.append(addBtn);
    }

    const edit = el('button', { type: 'button', className: 'edit', textContent: 'Edit' });
    edit.setAttribute('aria-label', `Edit the details of ${meta.title}`);
    edit.addEventListener('click', () => editRow(meta));
    li.replaceChildren(el('a', { className: 't', href: `?paper=${encodeURIComponent(meta.slug)}`, textContent: meta.title }), line, tagsRow, edit);
  };

  const editRow = (meta: PaperMeta) => {
    const field = (label: string, value: string, extra: Record<string, unknown> = {}) => {
      const input = el('input', { value, ...extra });
      return { input, row: el('label', {}, el('span', { textContent: label }), input) };
    };
    const title = field('Title', meta.title, { required: true, className: 'title-field' });
    const authors = field('Authors', (meta.authors ?? []).join(', '), { placeholder: 'Comma-separated' });
    const aff = field('Institution', meta.affiliation ?? '');
    const venue = field('Venue', meta.venue ?? '', { placeholder: 'ICLR 2026, Findings of EMNLP 2025, …' });
    const url = field('Link', meta.sourceUrl ?? '', { placeholder: 'https://arxiv.org/abs/…' });
    const date = field('Date', meta.published ?? '', { placeholder: '2026-11' });
    const statusSel = el(
      'select',
      {},
      ...STATUS_ORDER.map((s) => el('option', { value: s, textContent: STATUS_LABEL[s], selected: statusOf(meta) === s })),
    );
    const statusFieldRow = el('label', {}, el('span', { textContent: 'Status' }), statusSel);
    const tags = field('Tags', (meta.tags ?? []).join(', '), { placeholder: 'Comma-separated, e.g. steering, safety' });
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const save = el('button', { type: 'submit', className: 'primary', textContent: 'Save' });
    const cancel = el('button', { type: 'button', textContent: 'Cancel' });
    const form = el(
      'form',
      { className: 'edit-form' },
      title.row,
      authors.row,
      aff.row,
      venue.row,
      url.row,
      date.row,
      statusFieldRow,
      tags.row,
      err,
      el('div', { className: 'actions' }, save, cancel),
    );
    cancel.addEventListener('click', () => show(meta));
    form.addEventListener('keydown', (e) => e.key === 'Escape' && show(meta));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      // send only what changed, so the rest can still be filled in from the PDF
      const was = {
        title: meta.title,
        authors: (meta.authors ?? []).join(', '),
        affiliation: meta.affiliation ?? '',
        venue: meta.venue ?? '',
        sourceUrl: meta.sourceUrl ?? '',
        published: meta.published ?? '',
        status: statusOf(meta),
        tags: (meta.tags ?? []).join(', '),
      };
      const now = {
        title: title.input.value,
        authors: authors.input.value,
        affiliation: aff.input.value,
        venue: venue.input.value,
        sourceUrl: url.input.value,
        published: date.input.value.trim(),
        status: statusSel.value,
        tags: tags.input.value,
      };
      const patch = Object.fromEntries(Object.entries(now).filter(([k, v]) => v.trim() !== was[k as keyof typeof was].trim()));
      if (!Object.keys(patch).length) return show(meta);
      save.disabled = true;
      const res = await fetch(`/api/papers/${encodeURIComponent(meta.slug)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }).catch(() => null);
      const body = await res?.json().catch(() => ({}));
      save.disabled = false;
      if (!res?.ok) {
        err.textContent = body?.error ?? 'Could not save. Is the server running?';
        const inputs = { title, authors, affiliation: aff, venue, sourceUrl: url, published: date, tags } as const;
        const bad = (Object.keys(patch) as (keyof typeof inputs)[]).find((k) => k in inputs && (body?.error ?? '').includes(k === 'published' ? 'date' : k === 'sourceUrl' ? 'link' : k));
        const target = inputs[bad ?? 'title'];
        target.input.focus();
        return;
      }
      cbs.onUpdated(body as PaperMeta);
    });
    li.replaceChildren(form);
    title.input.focus();
  };

  show(p);
  return li;
}

async function upload(file: File, msg: HTMLElement): Promise<PaperMeta | null> {
  msg.dataset.kind = 'info';
  msg.textContent = `Adding ${file.name}…`;
  const res = await fetch('/api/papers', { method: 'POST', body: file, headers: { 'X-Filename': encodeURIComponent(file.name) } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    msg.dataset.kind = 'error';
    msg.textContent = body.error ?? `Could not add ${file.name}`;
    return null;
  }
  msg.textContent = res.status === 200 ? `${file.name} is already in your library.` : '';
  return body as PaperMeta;
}

/** Adds a paper from a link: the server downloads it. */
async function addLink(link: string, msg: HTMLElement): Promise<PaperMeta | null> {
  msg.dataset.kind = 'info';
  msg.textContent = 'Downloading the PDF…';
  const res = await fetch('/api/papers/from-url', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: link }) }).catch(() => null);
  const body = await res?.json().catch(() => ({}));
  if (!res?.ok) {
    msg.dataset.kind = 'error';
    const why: string = body?.error ?? 'is the server running?';
    msg.textContent = `Could not add that link: ${why}`;
    return null;
  }
  msg.textContent = res.status === 200 ? `“${(body as PaperMeta).title}” is already in your library.` : '';
  return body as PaperMeta;
}

async function showLibrary() {
  crumb.textContent = '';
  document.title = 'Paper reader';
  const msg = el('p', { className: 'msg' });
  msg.setAttribute('role', 'status');
  const input = el('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true, multiple: true });
  const pick = el('button', { type: 'button', className: 'upload' });
  pick.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4M6 10l6-6 6 6M4 20h16"/></svg>';
  pick.append('Upload PDF');
  pick.addEventListener('click', () => input.click());

  const linkInput = el('input', { type: 'text', inputMode: 'url', autocomplete: 'off', spellcheck: false, placeholder: 'Paste a link: arXiv, OpenReview, ACL Anthology or any PDF' });
  linkInput.setAttribute('aria-label', 'Link to a paper or a PDF');
  const linkAdd = el('button', { type: 'submit', textContent: 'Add' });
  const linkForm = el('form', { className: 'link-form' }, linkInput, linkAdd);
  const drop = el(
    'div',
    { className: 'drop' },
    el('div', { className: 'add-row' }, pick, el('span', { className: 'or', textContent: 'or' }), linkForm),
    el('span', { className: 'hint', textContent: 'You can also drop PDFs, or a link from another tab, here.' }),
    input,
  );
  const filterBar = el('div', { className: 'library-filters' });
  const listWrap = el('div', { className: 'papers-wrap' });
  const tagDatalist = el('datalist', { id: 'library-tags-datalist' });

  let allPapers: PaperMeta[] = [];
  let statusFilter: 'all' | ReadingStatus = 'all';
  let tagFilter: string | null = null;
  let groupByTag = false;
  const collapsedGroups = new Set<string>();

  const rowCbs: PaperRowCallbacks = {
    onUpdated: (next) => {
      allPapers = allPapers.map((p) => (p.slug === next.slug ? next : p));
      renderLibraryList();
    },
    onSelectTag: (tag) => {
      tagFilter = tagFilter?.toLowerCase() === tag.toLowerCase() ? null : tag;
      renderLibraryList();
    },
  };

  function renderLibraryList() {
    // Collect tag counts across all papers (case-insensitive grouping, preserving first casing)
    const tagMap = new Map<string, { name: string; count: number }>();
    const counts: Record<'all' | ReadingStatus, number> = { all: allPapers.length, unread: 0, reading: 0, read: 0 };
    for (const p of allPapers) {
      counts[statusOf(p)] += 1;
      for (const t of p.tags ?? []) {
        const key = t.toLowerCase();
        const entry = tagMap.get(key);
        if (entry) entry.count += 1;
        else tagMap.set(key, { name: t, count: 1 });
      }
    }
    const sortedTags = [...tagMap.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    tagDatalist.replaceChildren(...sortedTags.map((t) => el('option', { value: t.name })));

    if (tagFilter && !tagMap.has(tagFilter.toLowerCase())) tagFilter = null;

    // Status tabs + Group by tag toggle
    const statusRow = el('div', { className: 'status-filter-row' });
    const statusOptions: { id: 'all' | ReadingStatus; label: string }[] = [
      { id: 'all', label: 'All' },
      { id: 'unread', label: 'Unread' },
      { id: 'reading', label: 'Reading' },
      { id: 'read', label: 'Read' },
    ];
    for (const opt of statusOptions) {
      const btn = el(
        'button',
        { type: 'button', className: `filter-tab${statusFilter === opt.id ? ' active' : ''}` },
        el('span', { textContent: opt.label }),
        el('span', { className: 'filter-count', textContent: String(counts[opt.id]) }),
      );
      btn.addEventListener('click', () => {
        statusFilter = opt.id;
        renderLibraryList();
      });
      statusRow.append(btn);
    }

    const groupBtn = el('button', {
      type: 'button',
      className: `group-toggle-btn${groupByTag ? ' active' : ''}`,
      textContent: 'Group by tag',
    });
    groupBtn.setAttribute('aria-pressed', String(groupByTag));
    groupBtn.addEventListener('click', () => {
      groupByTag = !groupByTag;
      renderLibraryList();
    });
    statusRow.append(el('span', { className: 'filter-spacer' }), groupBtn);

    const filterKids: Node[] = [statusRow];
    if (sortedTags.length) {
      const tagsRow = el('div', { className: 'tag-filter-row' });
      const allTagsBtn = el('button', {
        type: 'button',
        className: `tag-filter-pill${tagFilter === null ? ' active' : ''}`,
        textContent: 'All tags',
      });
      allTagsBtn.addEventListener('click', () => {
        tagFilter = null;
        renderLibraryList();
      });
      tagsRow.append(allTagsBtn);

      for (const t of sortedTags) {
        const active = tagFilter?.toLowerCase() === t.name.toLowerCase();
        const pill = el(
          'button',
          { type: 'button', className: `tag-filter-pill${active ? ' active' : ''}` },
          el('span', { textContent: t.name }),
          el('span', { className: 'filter-count', textContent: String(t.count) }),
        );
        pill.addEventListener('click', () => {
          tagFilter = active ? null : t.name;
          renderLibraryList();
        });
        tagsRow.append(pill);
      }
      filterKids.push(tagsRow);
    }
    filterBar.hidden = allPapers.length === 0;
    filterBar.replaceChildren(...filterKids);

    // Filter papers
    const filtered = allPapers.filter((p) => {
      if (statusFilter !== 'all' && statusOf(p) !== statusFilter) return false;
      if (tagFilter && !(p.tags ?? []).some((t) => t.toLowerCase() === tagFilter!.toLowerCase())) return false;
      return true;
    });

    if (!filtered.length) {
      if (!allPapers.length) {
        listWrap.replaceChildren();
      } else {
        const clearBtn = el('button', { type: 'button', className: 'clear-filters-btn', textContent: 'Show all papers' });
        clearBtn.addEventListener('click', () => {
          statusFilter = 'all';
          tagFilter = null;
          renderLibraryList();
        });
        listWrap.replaceChildren(
          el('div', { className: 'papers-empty' }, el('span', { textContent: 'No papers match the current filter.' }), clearBtn),
        );
      }
      return;
    }

    if (!groupByTag) {
      listWrap.replaceChildren(el('ul', { className: 'papers' }, ...filtered.map((p) => paperRow(p, rowCbs))));
      return;
    }

    // Grouped by custom tag
    const groups = new Map<string, { label: string; papers: PaperMeta[] }>();
    const untagged: PaperMeta[] = [];
    for (const p of filtered) {
      const pTags = p.tags ?? [];
      if (!pTags.length) {
        untagged.push(p);
      } else {
        for (const t of pTags) {
          if (tagFilter && t.toLowerCase() !== tagFilter.toLowerCase()) continue;
          const key = t.toLowerCase();
          const g = groups.get(key);
          if (g) g.papers.push(p);
          else groups.set(key, { label: t, papers: [p] });
        }
      }
    }

    const orderedGroups = [...groups.entries()].sort((a, b) => b[1].papers.length - a[1].papers.length || a[1].label.localeCompare(b[1].label));
    if (untagged.length) orderedGroups.push(['__untagged__', { label: 'Untagged', papers: untagged }]);

    const sections = orderedGroups.map(([key, g]) => {
      const isCollapsed = collapsedGroups.has(key);
      const headingBtn = el(
        'button',
        { type: 'button', className: 'tag-group-heading' },
        el('span', { className: 'tag-group-caret', textContent: isCollapsed ? '▸' : '▾' }),
        el('span', { textContent: g.label }),
        el('span', { className: 'filter-count', textContent: String(g.papers.length) }),
      );
      headingBtn.setAttribute('aria-expanded', String(!isCollapsed));
      headingBtn.addEventListener('click', () => {
        if (collapsedGroups.has(key)) collapsedGroups.delete(key);
        else collapsedGroups.add(key);
        renderLibraryList();
      });
      return el(
        'section',
        { className: 'tag-group' },
        headingBtn,
        ...(isCollapsed ? [] : [el('ul', { className: 'papers' }, ...g.papers.map((p) => paperRow(p, rowCbs)))]),
      );
    });
    listWrap.replaceChildren(...sections);
  }

  const addFromLink = async (link: string) => {
    linkAdd.disabled = linkInput.disabled = pick.disabled = true;
    const meta = await addLink(link, msg);
    linkAdd.disabled = linkInput.disabled = pick.disabled = false;
    if (meta) location.search = `?paper=${encodeURIComponent(meta.slug)}`;
    else linkInput.focus();
  };
  linkForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (linkInput.value.trim()) void addFromLink(linkInput.value.trim());
    else linkInput.focus();
  });

  const addFiles = async (files: FileList | File[]) => {
    let last: PaperMeta | null = null;
    for (const f of Array.from(files)) last = (await upload(f, msg)) ?? last;
    await refresh();
    if (last && Array.from(files).length === 1) location.search = `?paper=${encodeURIComponent(last.slug)}`;
  };
  input.addEventListener('change', () => input.files && addFiles(input.files));
  drop.addEventListener('dragover', (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => {
    e.preventDefault();
    drop.classList.remove('over');
    if (e.dataTransfer?.files.length) void addFiles(e.dataTransfer.files);
    else {
      // a link dragged from another tab or the address bar
      const link = (e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '').split('\n').find((l) => l.trim() && !l.startsWith('#'));
      if (link) {
        linkInput.value = link.trim();
        void addFromLink(link.trim());
      }
    }
  });

  async function refresh() {
    allPapers = await fetch('/api/papers')
      .then((r) => r.json())
      .catch(() => []);
    renderLibraryList();
  }

  main.replaceChildren(
    el(
      'div',
      { className: 'library' },
      el('h1', { textContent: 'Your papers' }),
      el('p', { className: 'lede', textContent: 'Add a paper, from your computer or a link, to open it on a board: highlight it, write and draw around its pages, and ask Claude about any part of it. Everything is saved to your library folder.' }),
      drop,
      msg,
      filterBar,
      listWrap,
      tagDatalist,
    ),
  );
  await refresh();
}

function showReader(slug: string) {
  const reader = document.createElement('paper-reader');
  reader.setAttribute('paper', slug);
  // The board is the default; ?mode=ask opens the page-by-page reader (kept for tests and later use).
  const mode = new URLSearchParams(location.search).get('mode');
  if (mode) reader.setAttribute('mode', mode);
  const showTitle = (title: string) => {
    crumb.textContent = `/ ${title}`;
    document.title = `${title} · Paper reader`;
  };
  reader.addEventListener('paper-reader:ready', (e) => {
    const t = (e as CustomEvent<{ title?: string }>).detail?.title;
    showTitle(t || reader.shadowRoot?.querySelector('.title')?.textContent || slug);
  });
  reader.addEventListener('paper-reader:renamed', (e) => showTitle((e as CustomEvent<{ title: string }>).detail.title));
  main.replaceChildren(reader);
}

void checkServer();
const params = new URLSearchParams(location.search);
const slug = params.get('paper');
const noteSlug = params.get('note');
const view = params.get('view');

if (noteSlug) {
  setActiveNav('notes');
  void showNoteView(main, crumb, noteSlug);
} else if (view === 'notes') {
  setActiveNav('notes');
  void showNotesIndex(main, crumb);
} else if (slug) {
  setActiveNav('papers');
  showReader(slug);
} else {
  setActiveNav('papers');
  void showLibrary();
}
