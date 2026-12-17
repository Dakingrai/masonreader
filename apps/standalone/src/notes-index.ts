/*
 * The Notes index page (/?view=notes): lists your cross-paper synthesis notes and lets you
 * start a new one, optionally pre-linking papers from your library as A, B, C...
 */
import { newBlockId, nextPaperBadge, type NoteBlock, type NotePaperLink, type NoteSummary, type PaperMeta } from '@paper-reader/core';

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...kids);
  return e;
}

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function paperLinkFromMeta(p: PaperMeta, existing: NotePaperLink[]): NotePaperLink {
  const { label, color } = nextPaperBadge(existing);
  return {
    slug: p.slug,
    label,
    color,
    title: p.title,
    ...(p.authors?.length ? { authors: p.authors } : {}),
    ...(p.venue ? { venue: p.venue } : {}),
    ...(p.published ? { published: p.published } : {}),
  };
}

function sampleNotePayload(libraryPapers: PaperMeta[]): {
  kicker: string;
  title: string;
  lede: string;
  papers: NotePaperLink[];
  blocks: NoteBlock[];
} {
  const linked: NotePaperLink[] = [];
  for (const p of libraryPapers.slice(0, 3)) {
    linked.push(paperLinkFromMeta(p, linked));
  }
  const a = linked[0];
  const b = linked[1];
  const c = linked[2];
  return {
    kicker: 'Question',
    title: 'Where does the model decide which name to copy?',
    lede: 'Two papers point to a few attention heads in layers 8–10 that move the name to the last token. A third sees the effect spread across whole layers, but never patched single heads, so that may not be a real disagreement yet.',
    papers: linked,
    blocks: [
      { id: newBlockId(), type: 'section', heading: 'Heads in layers 8–10 move the name' },
      {
        id: newBlockId(),
        type: 'text',
        text: "A small set of heads carries the other person's name to the final token. A finds them by patching, B by looking at where they attend.",
      },
      {
        id: newBlockId(),
        type: 'clip',
        quote: 'Patching the outputs of three heads in layer 9 restores most of the clean logit difference.',
        ...(a ? { paperSlug: a.slug, paperLabel: a.label } : { paperLabel: 'A' }),
        page: 5,
        section: '§4.1',
        color: 'yellow',
      },
      {
        id: newBlockId(),
        type: 'clip',
        quote: 'These heads attend from the final position to the earlier mention of the name.',
        ...(b ? { paperSlug: b.slug, paperLabel: b.label } : { paperLabel: 'B' }),
        page: 7,
        section: '§3',
        color: 'green',
      },
      { id: newBlockId(), type: 'section', heading: 'Or spread across layers?', badge: 'tension' },
      {
        id: newBlockId(),
        type: 'clip',
        quote: 'We patch the residual stream at each layer rather than individual head outputs, because head-level patching underestimates effects that are spread across several heads.',
        ...(c ? { paperSlug: c.slug, paperLabel: c.label } : { paperLabel: 'C' }),
        page: 4,
        section: '§3.2',
        color: 'yellow',
      },
      {
        id: newBlockId(),
        type: 'text',
        text: "C patched whole layers and A patched heads, so they may be measuring different things. C's own §4 narrows it to a few heads later, which would settle it if they are the same ones.",
      },
      { id: newBlockId(), type: 'section', heading: 'How the papers set it up' },
      {
        id: newBlockId(),
        type: 'table',
        columns: ['Paper', 'Model', 'Patched', 'Finding'],
        rows: [
          ['A', 'GPT-2 Small', 'Single heads', '3 heads in L9'],
          ['B', 'GPT-2 Medium', 'Attention patterns', 'Same heads attend to the name'],
          ['C', 'GPT-2 Small', 'Whole layers', 'Spread over L4–L8, peak L6'],
        ],
      },
      { id: newBlockId(), type: 'section', heading: 'Open questions' },
      {
        id: newBlockId(),
        type: 'list',
        items: ["Are A's three heads the ones C finds in §4?", 'Do A and C number layers the same way?'],
      },
    ],
  };
}

export async function showNotesIndex(main: HTMLElement, crumb: HTMLElement): Promise<void> {
  crumb.textContent = '';
  document.title = 'Notes · Paper reader';

  const msg = el('p', { className: 'msg' });
  msg.setAttribute('role', 'status');

  const titleInput = el('input', {
    type: 'text',
    placeholder: 'Start with a question or synthesis title…',
    autocomplete: 'off',
  });
  titleInput.setAttribute('aria-label', 'Note title');

  const createBtn = el('button', { type: 'submit', className: 'note-create-btn', textContent: 'New note' });

  let allPapers: PaperMeta[] = [];

  const createForm = el(
    'form',
    { className: 'note-create-card' },
    el('div', { className: 'note-create-row' }, titleInput, createBtn),
  );

  const list = el('ul', { className: 'notes-list' });
  const emptyWrap = el('div', { className: 'notes-empty', hidden: true });

  const createAndOpen = async (payload: Record<string, unknown>) => {
    createBtn.disabled = true;
    msg.dataset.kind = 'info';
    msg.textContent = 'Creating note…';
    const res = await fetch('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    createBtn.disabled = false;
    if (!res?.ok) {
      msg.dataset.kind = 'error';
      msg.textContent = body?.error ?? 'Could not create note. Is the server running?';
      return;
    }
    location.search = `?note=${encodeURIComponent(body.slug as string)}`;
  };

  createForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const title = titleInput.value.trim() || 'Untitled note';
    void createAndOpen({ title });
  });

  function renderRow(note: NoteSummary, onDeleted: () => void): HTMLLIElement {
    const badges = el('span', { className: 'note-row-badges' });
    for (const p of note.papers) {
      const b = el('span', { className: 'paper-badge sm', textContent: p.label, title: p.title });
      b.style.background = p.color;
      badges.append(b);
    }

    const metaBits: (Node | string)[] = [];
    if (note.papers.length) metaBits.push(badges);
    metaBits.push(el('span', { textContent: `Updated ${fmtDate(note.updatedAt)}` }));

    const del = el('button', { type: 'button', className: 'note-row-del', textContent: 'Delete' });
    del.setAttribute('aria-label', `Delete ${note.title}`);
    del.addEventListener('click', async () => {
      if (del.dataset.confirm !== 'true') {
        del.dataset.confirm = 'true';
        del.textContent = 'Confirm?';
        window.setTimeout(() => {
          if (del.isConnected && del.dataset.confirm === 'true') {
            delete del.dataset.confirm;
            del.textContent = 'Delete';
          }
        }, 3000);
        return;
      }
      del.disabled = true;
      const res = await fetch(`/api/notes/${encodeURIComponent(note.slug)}`, { method: 'DELETE' }).catch(() => null);
      if (res?.ok) onDeleted();
      else {
        del.disabled = false;
        del.textContent = 'Delete';
        delete del.dataset.confirm;
      }
    });

    const row = el(
      'li',
      { className: 'note-row' },
      ...(note.kicker.trim() ? [el('span', { className: 'note-row-kicker', textContent: note.kicker })] : []),
      el('a', { className: 'note-row-title', href: `?note=${encodeURIComponent(note.slug)}`, textContent: note.title || 'Untitled note' }),
      ...(note.lede.trim() ? [el('p', { className: 'note-row-lede', textContent: note.lede })] : []),
      el('div', { className: 'note-row-meta' }, ...metaBits),
      del,
    );
    return row;
  }

  async function refresh() {
    const [notes, papers] = await Promise.all([
      fetch('/api/notes').then((r) => (r.ok ? r.json() : [])).catch(() => []) as Promise<NoteSummary[]>,
      fetch('/api/papers').then((r) => (r.ok ? r.json() : [])).catch(() => []) as Promise<PaperMeta[]>,
    ]);
    allPapers = papers;

    if (notes.length) {
      emptyWrap.hidden = true;
      list.hidden = false;
      list.replaceChildren(...notes.map((n) => renderRow(n, () => void refresh())));
    } else {
      list.hidden = true;
      emptyWrap.hidden = false;
      const sampleBtn = el('button', { type: 'button', className: 'notes-sample-btn', textContent: 'Create an example note' });
      sampleBtn.addEventListener('click', () => void createAndOpen(sampleNotePayload(allPapers)));
      emptyWrap.replaceChildren(
        el('span', { textContent: 'No cross-paper notes yet. Type a question above to start one, or:' }),
        sampleBtn,
      );
    }
  }

  main.replaceChildren(
    el(
      'div',
      { className: 'notes-index' },
      createForm,
      msg,
      list,
      emptyWrap,
    ),
  );

  await refresh();
}
