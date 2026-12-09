/*
 * The standalone app: a library page and a reading page. The reading page is nothing but the
 * <paper-reader> element, the same one other apps embed, so using this app tests the embed.
 */
// Excalidraw loads its fonts from here (served by this app, see vite.config.ts) before its CDN.
(window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = '/excalidraw/';
import '@paper-reader/reader';
import type { PaperMeta } from '@paper-reader/core';

const main = document.getElementById('main')!;
const crumb = document.getElementById('crumb')!;
const serverEl = document.getElementById('server')!;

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

/** One paper in the list: its title, then authors · institution · link · date. */
function paperRow(p: PaperMeta): HTMLLIElement {
  const li = el('li', { className: 'paper' });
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
    const edit = el('button', { type: 'button', className: 'edit', textContent: 'Edit' });
    edit.setAttribute('aria-label', `Edit the details of ${meta.title}`);
    edit.addEventListener('click', () => editRow(meta));
    li.replaceChildren(el('a', { className: 't', href: `?paper=${encodeURIComponent(meta.slug)}`, textContent: meta.title }), line, edit);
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
    const err = el('p', { className: 'err' });
    err.setAttribute('role', 'alert');
    const save = el('button', { type: 'submit', className: 'primary', textContent: 'Save' });
    const cancel = el('button', { type: 'button', textContent: 'Cancel' });
    const form = el('form', { className: 'edit-form' }, title.row, authors.row, aff.row, venue.row, url.row, date.row, err, el('div', { className: 'actions' }, save, cancel));
    cancel.addEventListener('click', () => show(meta));
    form.addEventListener('keydown', (e) => e.key === 'Escape' && show(meta));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      // send only what changed, so the rest can still be filled in from the PDF
      const was = { title: meta.title, authors: (meta.authors ?? []).join(', '), affiliation: meta.affiliation ?? '', venue: meta.venue ?? '', sourceUrl: meta.sourceUrl ?? '', published: meta.published ?? '' };
      const now = { title: title.input.value, authors: authors.input.value, affiliation: aff.input.value, venue: venue.input.value, sourceUrl: url.input.value, published: date.input.value.trim() };
      const patch = Object.fromEntries(Object.entries(now).filter(([k, v]) => v.trim() !== was[k as keyof typeof was].trim()));
      if (!Object.keys(patch).length) return show(meta);
      save.disabled = true;
      const res = await fetch(`/api/papers/${encodeURIComponent(meta.slug)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }).catch(() => null);
      const body = await res?.json().catch(() => ({}));
      save.disabled = false;
      if (!res?.ok) {
        err.textContent = body?.error ?? 'Could not save. Is the server running?';
        // back to the field that was refused (Save lost the focus while it was disabled)
        const inputs = { title, authors, affiliation: aff, venue, sourceUrl: url, published: date } as const;
        const bad = (Object.keys(patch) as (keyof typeof inputs)[]).find((k) => (body?.error ?? '').includes(k === 'published' ? 'date' : k === 'sourceUrl' ? 'link' : k));
        inputs[bad ?? (Object.keys(patch)[0] as keyof typeof inputs)].input.focus();
        return;
      }
      show(body as PaperMeta);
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
  const list = el('ul', { className: 'papers' });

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
    const papers: PaperMeta[] = await fetch('/api/papers')
      .then((r) => r.json())
      .catch(() => []);
    list.replaceChildren(...papers.map((p) => paperRow(p)));
  }

  main.replaceChildren(
    el(
      'div',
      { className: 'library' },
      el('h1', { textContent: 'Your papers' }),
      el('p', { className: 'lede', textContent: 'Add a paper, from your computer or a link, to open it on a board: highlight it, write and draw around its pages, and ask Claude about any part of it. Everything is saved to your library folder.' }),
      drop,
      msg,
      list,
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
const slug = new URLSearchParams(location.search).get('paper');
if (slug) showReader(slug);
else void showLibrary();
