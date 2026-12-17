/*
 * Cross-paper synthesis notes, schema version 1.
 *
 * Each note lives in <library>/_notes/<slug>/ alongside a Markdown mirror (note.md),
 * a companion Excalidraw board (board.excalidraw), and any cropped figure images (artifacts/).
 */
import { isValidSlug } from './doc.js';

export const NOTE_SCHEMA_VERSION = 1 as const;

export const PAPER_BADGE_COLORS = [
  '#2F5BEA',
  '#B4530B',
  '#0F6B5C',
  '#7A3EC8',
  '#B42318',
  '#1971C2',
  '#2F9E44',
  '#8A3B00',
] as const;

export type ClipHighlightColor = 'yellow' | 'green' | 'pink' | 'blue';
export type SectionBadge = 'tension' | 'claim' | 'settled';

export interface NotePaperLink {
  slug: string;
  /** Single-letter badge shown beside quotes and in comparison tables: A, B, C... */
  label: string;
  color: string;
  title: string;
  authors?: string[];
  venue?: string;
  published?: string;
}

const SURNAME_SUFFIXES = new Set(['jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv', 'v', 'phd', 'ph.d.', 'md', 'm.d.']);
const SURNAME_PARTICLES = new Set([
  'al', 'bin', 'da', 'de', 'del', 'della', 'den', 'der', 'des', 'di', 'du',
  'el', 'la', 'le', 'st', 'st.', 'ten', 'ter', 'van', 'von',
]);

function extractSurname(author: string): string {
  const trimmed = author.trim();
  if (!trimmed) return '';
  if (trimmed.includes(',')) {
    return (trimmed.split(',')[0] ?? '').trim();
  }
  const parts = trimmed.split(/\s+/);
  while (parts.length > 1) {
    const tail = parts[parts.length - 1];
    if (tail && SURNAME_SUFFIXES.has(tail.toLowerCase())) parts.pop();
    else break;
  }
  const last = parts[parts.length - 1] ?? '';
  if (parts.length <= 1) return last;
  const surnameParts = [last];
  for (let i = parts.length - 2; i >= 1; i -= 1) {
    const part = parts[i];
    if (part && SURNAME_PARTICLES.has(part.toLowerCase())) {
      surnameParts.unshift(part);
    } else {
      break;
    }
  }
  return surnameParts.join(' ');
}

function extractYear(published?: string, venue?: string): string {
  const fromPub = published?.match(/\b((?:19|20)\d{2})\b/)?.[1];
  if (fromPub) return fromPub;
  return venue?.match(/\b((?:19|20)\d{2})\b/)?.[1] ?? '';
}

/**
 * Formats a compact academic-style citation for a paper tag, e.g.
 * "Chen et al., 2025", "Hewitt & Chen, 2025", "Hewitt, 2025", or a short title fallback.
 */
export function formatPaperCitation(paper: {
  title: string;
  authors?: string[];
  published?: string;
  venue?: string;
}): string {
  const surnames = (paper.authors ?? []).map(extractSurname).filter(Boolean);
  const first = surnames[0];
  if (first) {
    let authorPart: string;
    if (surnames.length === 1) authorPart = first;
    else if (surnames.length === 2) authorPart = `${first} & ${surnames[1]}`;
    else authorPart = `${first} et al.`;
    const year = extractYear(paper.published, paper.venue);
    return year ? `${authorPart}, ${year}` : authorPart;
  }
  const title = paper.title.trim();
  return title.length > 28 ? `${title.slice(0, 28).trimEnd()}…` : title;
}

interface BlockBase {
  id: string;
  /** When true, the block (or for a section, its child blocks) is collapsed in the editor. */
  collapsed?: boolean;
  /** When true, the block is hidden from the main essay & exports and kept in the Archived tray. */
  archived?: boolean;
  /** Linked paper slugs tagged onto this block (e.g. by dragging a paper from the rail). */
  paperTags?: string[];
}

export interface TextBlock extends BlockBase {
  type: 'text';
  text: string;
}

export interface SectionBlock extends BlockBase {
  type: 'section';
  heading: string;
  /** 1 = main header (default), 2 = subheader nested under the preceding header. */
  level?: 1 | 2;
  badge?: SectionBadge;
}

export interface ClipBlock extends BlockBase {
  type: 'clip';
  quote: string;
  paperSlug?: string;
  paperLabel?: string;
  page?: number;
  section?: string;
  annotationId?: string;
  color?: ClipHighlightColor;
  note?: string;
}

export interface TableBlock extends BlockBase {
  type: 'table';
  columns: string[];
  rows: string[][];
}

export interface ListBlock extends BlockBase {
  type: 'list';
  items: string[];
}

export interface FigureBlock extends BlockBase {
  type: 'figure';
  artifactId?: string;
  caption: string;
  paperSlug?: string;
  paperLabel?: string;
  page?: number;
}

export interface EquationBlock extends BlockBase {
  type: 'equation';
  latex: string;
  caption?: string;
}

export type NoteBlock =
  | TextBlock
  | SectionBlock
  | ClipBlock
  | TableBlock
  | ListBlock
  | FigureBlock
  | EquationBlock;

export interface NoteDoc {
  schemaVersion: typeof NOTE_SCHEMA_VERSION;
  slug: string;
  kicker: string;
  title: string;
  lede: string;
  papers: NotePaperLink[];
  blocks: NoteBlock[];
  createdAt: string;
  updatedAt: string;
}

export interface NoteSummary {
  slug: string;
  kicker: string;
  title: string;
  lede: string;
  papers: NotePaperLink[];
  createdAt: string;
  updatedAt: string;
}

export function newBlockId(): string {
  return 'blk_' + crypto.randomUUID().slice(0, 12);
}

/** Picks the next unused letter badge (A..Z, then A1..) and a paired accent color. */
export function nextPaperBadge(existing: readonly NotePaperLink[]): { label: string; color: string } {
  const used = new Set(existing.map((p) => p.label));
  for (let i = 0; i < 26; i++) {
    const label = String.fromCharCode(65 + i);
    if (!used.has(label)) {
      return { label, color: PAPER_BADGE_COLORS[i % PAPER_BADGE_COLORS.length]! };
    }
  }
  const idx = existing.length;
  return { label: `P${idx + 1}`, color: PAPER_BADGE_COLORS[idx % PAPER_BADGE_COLORS.length]! };
}

export function emptyNote(
  slug: string,
  opts: { kicker?: string; title?: string; lede?: string; papers?: NotePaperLink[]; blocks?: NoteBlock[] } = {},
): NoteDoc {
  const now = new Date().toISOString();
  return {
    schemaVersion: NOTE_SCHEMA_VERSION,
    slug,
    kicker: opts.kicker ?? '',
    title: opts.title ?? 'Untitled note',
    lede: opts.lede ?? '',
    papers: opts.papers ?? [],
    blocks: opts.blocks ?? [{ id: newBlockId(), type: 'text', text: '' }],
    createdAt: now,
    updatedAt: now,
  };
}

export function summarizeNote(note: NoteDoc): NoteSummary {
  return {
    slug: note.slug,
    kicker: note.kicker,
    title: note.title,
    lede: note.lede,
    papers: note.papers,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

const VALID_BLOCK_TYPES = new Set(['text', 'section', 'clip', 'table', 'list', 'figure', 'equation']);
const VALID_BADGES = new Set(['tension', 'claim', 'settled']);
const VALID_CLIP_COLORS = new Set(['yellow', 'green', 'pink', 'blue']);

export function validateNote(raw: unknown): string[] {
  const errs: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['note must be an object'];
  const n = raw as Record<string, unknown>;
  if (n.schemaVersion !== NOTE_SCHEMA_VERSION) errs.push(`schemaVersion must be ${NOTE_SCHEMA_VERSION}`);
  if (typeof n.slug !== 'string' || !isValidSlug(n.slug)) errs.push('slug is invalid');
  if (typeof n.kicker !== 'string') errs.push('kicker must be a string');
  if (typeof n.title !== 'string') errs.push('title must be a string');
  if (typeof n.lede !== 'string') errs.push('lede must be a string');
  if (!Array.isArray(n.papers)) errs.push('papers must be an array');
  else {
    for (const [i, p] of n.papers.entries()) {
      if (!p || typeof p !== 'object') {
        errs.push(`papers[${i}] must be an object`);
        continue;
      }
      const pr = p as Record<string, unknown>;
      if (typeof pr.slug !== 'string' || !isValidSlug(pr.slug)) errs.push(`papers[${i}].slug is invalid`);
      if (typeof pr.label !== 'string' || !pr.label.trim()) errs.push(`papers[${i}].label is required`);
      if (typeof pr.color !== 'string' || !pr.color.trim()) errs.push(`papers[${i}].color is required`);
      if (typeof pr.title !== 'string') errs.push(`papers[${i}].title must be a string`);
    }
  }
  if (!Array.isArray(n.blocks)) errs.push('blocks must be an array');
  else {
    for (const [i, b] of n.blocks.entries()) {
      if (!b || typeof b !== 'object') {
        errs.push(`blocks[${i}] must be an object`);
        continue;
      }
      const br = b as Record<string, unknown>;
      if (typeof br.id !== 'string' || !br.id) errs.push(`blocks[${i}].id is required`);
      if (br.collapsed !== undefined && typeof br.collapsed !== 'boolean') errs.push(`blocks[${i}].collapsed must be a boolean`);
      if (br.archived !== undefined && typeof br.archived !== 'boolean') errs.push(`blocks[${i}].archived must be a boolean`);
      if (
        br.paperTags !== undefined &&
        (!Array.isArray(br.paperTags) || !br.paperTags.every((s) => typeof s === 'string' && isValidSlug(s)))
      ) {
        errs.push(`blocks[${i}].paperTags must be valid paper slugs`);
      }
      if (typeof br.type !== 'string' || !VALID_BLOCK_TYPES.has(br.type)) {
        errs.push(`blocks[${i}].type is invalid`);
        continue;
      }
      if (br.type === 'text' && typeof br.text !== 'string') errs.push(`blocks[${i}].text must be a string`);
      if (br.type === 'section') {
        if (typeof br.heading !== 'string') errs.push(`blocks[${i}].heading must be a string`);
        if (br.level !== undefined && br.level !== 1 && br.level !== 2) {
          errs.push(`blocks[${i}].level must be 1 or 2`);
        }
        if (br.badge !== undefined && (typeof br.badge !== 'string' || !VALID_BADGES.has(br.badge))) {
          errs.push(`blocks[${i}].badge is invalid`);
        }
      }
      if (br.type === 'clip') {
        if (typeof br.quote !== 'string') errs.push(`blocks[${i}].quote must be a string`);
        if (br.color !== undefined && (typeof br.color !== 'string' || !VALID_CLIP_COLORS.has(br.color))) {
          errs.push(`blocks[${i}].color is invalid`);
        }
      }
      if (br.type === 'table') {
        if (!Array.isArray(br.columns) || !br.columns.every((c) => typeof c === 'string')) {
          errs.push(`blocks[${i}].columns must be string[]`);
        }
        if (!Array.isArray(br.rows) || !br.rows.every((r) => Array.isArray(r) && r.every((c) => typeof c === 'string'))) {
          errs.push(`blocks[${i}].rows must be string[][]`);
        }
      }
      if (br.type === 'list') {
        if (!Array.isArray(br.items) || !br.items.every((it) => typeof it === 'string')) {
          errs.push(`blocks[${i}].items must be string[]`);
        }
      }
      if (br.type === 'figure' && typeof br.caption !== 'string') {
        errs.push(`blocks[${i}].caption must be a string`);
      }
      if (br.type === 'equation' && typeof br.latex !== 'string') {
        errs.push(`blocks[${i}].latex must be a string`);
      }
    }
  }
  return errs;
}

function escapeMdCell(cell: string): string {
  return cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function fmtVenueYear(p: NotePaperLink): string {
  const parts: string[] = [];
  if (p.venue) parts.push(p.venue);
  else if (p.published) parts.push(p.published.slice(0, 4));
  return parts.join(' · ');
}

/** Renders a synthesis note into clean, git-friendly Markdown. */
export function noteToMarkdown(note: NoteDoc): string {
  const lines: string[] = [];
  if (note.kicker.trim()) lines.push(`*${note.kicker.trim()}*`, '');
  lines.push(`# ${note.title.trim() || 'Untitled note'}`, '');
  if (note.lede.trim()) lines.push(note.lede.trim(), '');

  if (note.papers.length) {
    lines.push('**Papers**', '');
    for (const p of note.papers) {
      const meta = fmtVenueYear(p);
      lines.push(`- **[${p.label}]** ${p.title}${meta ? ` · ${meta}` : ''}`);
    }
    lines.push('');
  }

  const paperBySlug = new Map(note.papers.map((p) => [p.slug, p]));
  const tagSuffix = (b: NoteBlock): string => {
    const labels = (b.paperTags ?? []).map((s) => paperBySlug.get(s)?.label).filter((x): x is string => Boolean(x));
    return labels.length ? ` [${labels.join(', ')}]` : '';
  };

  let sectionNum = 0;
  let subNum = 0;
  for (const b of note.blocks) {
    if (b.archived) continue;
    switch (b.type) {
      case 'section': {
        const badge = b.badge ? ` [${b.badge}]` : '';
        if (b.level === 2) {
          subNum += 1;
          const num = sectionNum > 0 ? `${sectionNum}.${subNum}` : `${subNum}`;
          lines.push(`### ${num} ${b.heading.trim() || 'Untitled subheader'}${badge}${tagSuffix(b)}`, '');
        } else {
          sectionNum += 1;
          subNum = 0;
          lines.push(`## ${sectionNum}. ${b.heading.trim() || 'Untitled header'}${badge}${tagSuffix(b)}`, '');
        }
        break;
      }
      case 'text': {
        if (b.text.trim()) lines.push(`${b.text.trim()}${tagSuffix(b)}`, '');
        break;
      }
      case 'clip': {
        if (!b.quote.trim()) break;
        lines.push(`> “${b.quote.trim()}”`);
        const refParts: string[] = [];
        if (b.paperLabel) refParts.push(`[${b.paperLabel}]`);
        if (b.page) refParts.push(`p. ${b.page}`);
        if (b.section?.trim()) refParts.push(b.section.trim());
        if (refParts.length) lines.push(`> — ${refParts.join(' · ')}`);
        if (b.note?.trim()) lines.push(`> *Note:* ${b.note.trim()}`);
        lines.push('');
        break;
      }
      case 'table': {
        if (!b.columns.length) break;
        lines.push(`| ${b.columns.map(escapeMdCell).join(' | ')} |`);
        lines.push(`| ${b.columns.map(() => '---').join(' | ')} |`);
        for (const row of b.rows) {
          const padded = b.columns.map((_, i) => escapeMdCell(row[i] ?? ''));
          lines.push(`| ${padded.join(' | ')} |`);
        }
        lines.push('');
        break;
      }
      case 'list': {
        const items = b.items.map((x) => x.trim()).filter(Boolean);
        if (!items.length) break;
        for (const it of items) lines.push(`- ${it}`);
        lines.push('');
        break;
      }
      case 'figure': {
        const cap = [b.paperLabel ? `[${b.paperLabel}]` : '', b.caption.trim(), b.page ? `p. ${b.page}` : '']
          .filter(Boolean)
          .join(' · ');
        if (b.artifactId) lines.push(`![${cap || 'Figure'}](artifacts/${b.artifactId})`, '');
        else if (cap) lines.push(`*Figure: ${cap}*`, '');
        break;
      }
      case 'equation': {
        if (b.latex.trim()) {
          lines.push('$$', b.latex.trim(), '$$');
          if (b.caption?.trim()) lines.push(`*${b.caption.trim()}*`);
          lines.push('');
        }
        break;
      }
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Safely renders inline bold (`**text**`), italic (`*text*`), and bold+italic (`***text***`)
 * Markdown to HTML after escaping all raw HTML characters.
 */
export function inlineMarkdownToHtml(text: string): string {
  return escHtml(text)
    .replace(/\*\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^\s*](?:[^*\n]*?[^\s*])?)\*/g, '<em>$1</em>')
    .replace(/\n/g, '<br>');
}

const CLIP_BG: Record<ClipHighlightColor, string> = {
  yellow: '#FFF1B8',
  green: '#DDF3E2',
  pink: '#FBE0E7',
  blue: '#E6EBFB',
};

const BADGE_STYLE: Record<SectionBadge, string> = {
  tension: 'color:#8A3B00;background:#FCE5C8',
  claim: 'color:#1F3FB0;background:#E6EBFB',
  settled: 'color:#0F6B5C;background:#DDF3E2',
};

/** Exports the note as a standalone, Distill.pub-inspired HTML article ready for research-lab or sharing. */
export function noteToDistillHtml(note: NoteDoc, artifactUrls: Record<string, string> = {}): string {
  const paperByLabel = new Map(note.papers.map((p) => [p.label, p]));
  const paperBySlug = new Map(note.papers.map((p) => [p.slug, p]));

  const toc: string[] = [];
  const body: string[] = [];
  let secNum = 0;
  let subNum = 0;

  const renderTagBadges = (b: NoteBlock): string => {
    const linked = (b.paperTags ?? []).map((s) => paperBySlug.get(s)).filter((p): p is NotePaperLink => Boolean(p));
    if (!linked.length) return '';
    return `<div class="block-tags">${linked
      .map((p) => `<span class="tag-chip" title="${escHtml(p.title)}"><span class="badge" style="background:${escHtml(p.color)}">${escHtml(p.label)}</span>${escHtml(formatPaperCitation(p))}</span>`)
      .join('')}</div>`;
  };

  for (const b of note.blocks) {
    if (b.archived) continue;
    const tagsHtml = renderTagBadges(b);
    switch (b.type) {
      case 'section': {
        const pill = b.badge ? `<span class="pill" style="${BADGE_STYLE[b.badge]}">${escHtml(b.badge)}</span>` : '';
        if (b.level === 2) {
          subNum += 1;
          const num = secNum > 0 ? `${secNum}.${subNum}` : `${subNum}`;
          const id = `sec-${num.replace('.', '-')}`;
          const label = b.heading.trim() || `Subheader ${num}`;
          toc.push(`<a href="#${id}" class="sub"><span>${num}</span><span>${escHtml(label)}</span></a>`);
          body.push(`<h3 id="${id}"><span class="num">${num}</span><span>${escHtml(label)}</span>${pill}</h3>${tagsHtml}`);
        } else {
          secNum += 1;
          subNum = 0;
          const id = `sec-${secNum}`;
          const label = b.heading.trim() || `Header ${secNum}`;
          toc.push(`<a href="#${id}"><span>${secNum}</span><span>${escHtml(label)}</span></a>`);
          body.push(`<h2 id="${id}"><span class="num">${secNum}</span><span>${escHtml(label)}</span>${pill}</h2>${tagsHtml}`);
        }
        break;
      }
      case 'text': {
        const paras = b.text.split(/\n{2,}/).filter((p) => p.trim());
        if (paras.length) {
          body.push(paras.map((para) => `<p>${inlineMarkdownToHtml(para.trim())}</p>`).join('') + tagsHtml);
        }
        break;
      }
      case 'clip': {
        if (!b.quote.trim()) break;
        const bg = CLIP_BG[b.color ?? 'yellow'];
        const p = (b.paperSlug && paperBySlug.get(b.paperSlug)) || (b.paperLabel && paperByLabel.get(b.paperLabel));
        const badge = p
          ? `<span class="badge" style="background:${escHtml(p.color)}">${escHtml(p.label)}</span>`
          : b.paperLabel
            ? `<span class="badge">${escHtml(b.paperLabel)}</span>`
            : '';
        const meta = [b.page ? `p. ${b.page}` : '', b.section?.trim() ?? ''].filter(Boolean).join(', ');
        const noteLine = b.note?.trim() ? `<div class="clip-note">${escHtml(b.note.trim())}</div>` : '';
        body.push(
          `<blockquote class="clip"><span class="quote"><mark style="background:${bg}">“${escHtml(b.quote.trim())}”</mark></span>` +
            (badge || meta ? `<cite>${badge}${escHtml(meta)}</cite>` : '') +
            noteLine +
            `</blockquote>`,
        );
        break;
      }
      case 'table': {
        if (!b.columns.length) break;
        const head = b.columns.map((c) => `<th scope="col">${escHtml(c)}</th>`).join('');
        const rows = b.rows
          .map((r) => {
            const cells = b.columns
              .map((_, i) => {
                const val = r[i] ?? '';
                if (i === 0) {
                  const p = paperByLabel.get(val.trim());
                  if (p) return `<th scope="row" style="font-weight:700;color:${escHtml(p.color)}">${escHtml(val)}</th>`;
                  return `<th scope="row">${escHtml(val)}</th>`;
                }
                return `<td>${escHtml(val)}</td>`;
              })
              .join('');
            return `<tr>${cells}</tr>`;
          })
          .join('');
        body.push(`<div class="table-wrap"><table class="cmp"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`);
        break;
      }
      case 'list': {
        const items = b.items.map((x) => x.trim()).filter(Boolean);
        if (!items.length) break;
        body.push(`<ul>${items.map((x) => `<li>${inlineMarkdownToHtml(x)}</li>`).join('')}</ul>`);
        break;
      }
      case 'figure': {
        const src = b.artifactId ? artifactUrls[b.artifactId] ?? `artifacts/${b.artifactId}` : '';
        const p = (b.paperSlug && paperBySlug.get(b.paperSlug)) || (b.paperLabel && paperByLabel.get(b.paperLabel));
        const badge = p ? `<span class="badge" style="background:${escHtml(p.color)}">${escHtml(p.label)}</span>` : '';
        const cap = [b.caption.trim(), b.page ? `p. ${b.page}` : ''].filter(Boolean).join(' · ');
        body.push(
          `<figure>${src ? `<img src="${escHtml(src)}" alt="${escHtml(b.caption || 'Figure')}">` : ''}` +
            (badge || cap ? `<figcaption>${badge}${escHtml(cap)}</figcaption>` : '') +
            `</figure>`,
        );
        break;
      }
      case 'equation': {
        if (!b.latex.trim()) break;
        body.push(
          `<div class="eq"><code>${escHtml(b.latex.trim())}</code>` +
            (b.caption?.trim() ? `<div class="eq-cap">${escHtml(b.caption.trim())}</div>` : '') +
            `</div>`,
        );
        break;
      }
    }
  }

  const papersHtml = note.papers
    .map(
      (p) =>
        `<li><span class="badge" style="background:${escHtml(p.color)}">${escHtml(p.label)}</span><span>${escHtml(p.title)}${
          fmtVenueYear(p) ? ` · ${escHtml(fmtVenueYear(p))}` : ''
        }</span></li>`,
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escHtml(note.title || 'Note')}</title>
<style>
  :root { --ink:#16191D; --ink-2:#5B6370; --line:#E5E7EB; --accent:#2F5BEA; --serif:'Source Serif 4', Charter, Georgia, serif; --sans:Inter, -apple-system, BlinkMacSystemFont, sans-serif; }
  * { box-sizing:border-box; }
  body { margin:0; background:#FFFFFF; color:var(--ink); font-family:var(--serif); -webkit-font-smoothing:antialiased; }
  .shell { max-width:1040px; margin:0 auto; padding:56px 24px 96px; display:grid; grid-template-columns:220px minmax(0, 680px); gap:56px; align-items:start; }
  aside { position:sticky; top:36px; font-family:var(--sans); display:flex; flex-direction:column; gap:24px; }
  aside h3 { margin:0 0 8px; font-size:11px; font-weight:600; letter-spacing:0.06em; text-transform:uppercase; color:var(--ink-2); }
  aside nav { display:flex; flex-direction:column; gap:2px; }
  aside nav a { display:flex; gap:8px; padding:6px 8px; border-radius:6px; font-size:13px; color:#3B424C; text-decoration:none; line-height:1.4; }
  aside nav a:hover { background:#F3F4F6; color:var(--ink); }
  aside nav a.sub { padding-left:20px; font-size:12.5px; color:#5B6370; }
  .papers { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:8px; font-size:12px; color:#3B424C; }
  .papers li { display:flex; align-items:flex-start; gap:8px; line-height:1.4; }
  .badge { flex:none; display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; border-radius:4px; background:var(--accent); color:#fff; font-family:var(--sans); font-size:10px; font-weight:700; }
  article { display:flex; flex-direction:column; gap:16px; }
  .kicker { font-family:var(--sans); font-size:11px; font-weight:600; letter-spacing:0.06em; text-transform:uppercase; color:var(--accent); }
  h1 { margin:0; font-size:34px; font-weight:600; line-height:1.18; letter-spacing:-0.015em; }
  .lede { margin:0; font-size:18px; line-height:1.65; color:#2A3038; padding-bottom:18px; border-bottom:1px solid var(--line); }
  h2 { margin:24px 0 0; display:flex; flex-wrap:wrap; align-items:baseline; gap:10px; font-size:21px; font-weight:600; line-height:1.3; }
  h3 { margin:16px 0 0; display:flex; flex-wrap:wrap; align-items:baseline; gap:8px; font-size:17.5px; font-weight:600; line-height:1.35; color:#2A3038; }
  h2 .num, h3 .num { color:#8A929E; }
  .pill { font-family:var(--sans); font-size:11px; font-weight:600; padding:2px 8px; border-radius:10px; }
  p { margin:0; font-size:16.5px; line-height:1.68; color:#1E2329; }
  blockquote.clip { margin:4px 0 4px 20px; display:flex; flex-direction:column; gap:6px; }
  blockquote.clip .quote { font-size:15.5px; line-height:1.58; color:#2A3038; }
  blockquote.clip mark { color:inherit; padding:1px 2px; border-radius:2px; }
  blockquote.clip cite { display:flex; align-items:center; gap:6px; font-style:normal; font-family:var(--sans); font-size:12px; color:var(--ink-2); }
  blockquote.clip .clip-note { font-family:var(--sans); font-size:13px; color:var(--ink-2); }
  .table-wrap { overflow-x:auto; font-family:var(--sans); margin:6px 0; }
  .cmp { width:100%; border-collapse:separate; border-spacing:0; font-size:13px; line-height:1.45; }
  .cmp th, .cmp td { padding:9px 12px 9px 0; text-align:left; vertical-align:top; border-bottom:1px solid #EEF0F2; }
  .cmp thead th { font-size:11px; font-weight:600; color:var(--ink-2); border-bottom:1px solid #C9CED6; }
  .cmp tbody tr:last-child th, .cmp tbody tr:last-child td { border-bottom:0; }
  ul { margin:0; padding-left:22px; display:flex; flex-direction:column; gap:6px; font-size:16px; line-height:1.6; }
  figure { margin:8px 0; padding:14px; border:1px solid var(--line); border-radius:6px; background:#FAFAF9; }
  figure img { max-width:100%; height:auto; display:block; border-radius:4px; }
  figcaption { margin-top:8px; display:flex; align-items:center; gap:6px; font-family:var(--sans); font-size:12px; color:var(--ink-2); }
  .eq { margin:8px 0; padding:16px 20px; border:1px solid var(--line); border-radius:6px; background:#FAFAF9; text-align:center; }
  .eq code { font-family:ui-monospace, SFMono-Regular, Menlo, monospace; font-size:15px; color:var(--ink); }
  .eq-cap { margin-top:6px; font-family:var(--sans); font-size:12px; color:var(--ink-2); }
  @media (max-width:860px) { .shell { grid-template-columns:1fr; gap:32px; } aside { position:static; } }
</style>
</head>
<body>
<div class="shell" id="top">
  <aside>
    <div><h3>Contents</h3><nav>${toc.join('')}</nav></div>
    ${papersHtml ? `<div><h3>Papers</h3><ul class="papers">${papersHtml}</ul></div>` : ''}
  </aside>
  <article>
    ${note.kicker.trim() ? `<span class="kicker">${escHtml(note.kicker.trim())}</span>` : ''}
    <h1>${escHtml(note.title || 'Untitled note')}</h1>
    ${note.lede.trim() ? `<p class="lede">${escHtml(note.lede.trim())}</p>` : ''}
    ${body.join('\n    ')}
  </article>
</div>
</body>
</html>
`;
}
