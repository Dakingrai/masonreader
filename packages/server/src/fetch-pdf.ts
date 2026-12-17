/*
 * Adding a paper from a link: the server downloads the PDF itself.
 *
 * Paper pages are turned into their PDF links (arXiv, OpenReview, ACL Anthology); any other page
 * is read for the PDF link that publishers and proceedings sites put in their
 * <meta name="citation_pdf_url">. The paper's page, not the PDF, is kept as its link in the library.
 *
 * The server runs on your computer, so a link can only reach the public web: addresses on this
 * computer or your local network are refused (unless allowed for tests), redirects included.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { InvalidError } from './store.js';

export interface ResolvedLink {
  /** Where the PDF itself should be. */
  pdf: string;
  /** The paper's page, kept as its link. */
  source: string;
  filename?: string;
}

const ARXIV_ID = /^((?:\d{4}\.\d{4,5})|(?:[a-z-]+(?:\.[A-Z]{2})?\/\d{7}))(v\d+)?$/i;

/** Turns what was pasted into the PDF's address and the paper's page. */
export function resolveLink(raw: string): ResolvedLink {
  let text = raw.trim();
  if (!text) throw new InvalidError('paste a link to a PDF');
  if (ARXIV_ID.test(text)) text = `https://arxiv.org/abs/${text}`; // a bare arXiv id
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new InvalidError('that is not a web address');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new InvalidError('only http and https links can be added');
  const host = url.hostname.replace(/^www\./, '');

  if (host === 'arxiv.org' || host === 'export.arxiv.org') {
    const m = /^\/(?:abs|pdf)\/(.+?)(?:\.pdf)?\/?$/.exec(url.pathname);
    if (m && ARXIV_ID.test(m[1]!)) return { pdf: `https://arxiv.org/pdf/${m[1]}`, source: `https://arxiv.org/abs/${m[1]}`, filename: `${m[1]!.replace('/', '-')}.pdf` };
  }
  if (host === 'openreview.net') {
    const id = url.searchParams.get('id');
    if (id && (url.pathname === '/forum' || url.pathname === '/pdf')) {
      return { pdf: `https://openreview.net/pdf?id=${encodeURIComponent(id)}`, source: `https://openreview.net/forum?id=${encodeURIComponent(id)}`, filename: `openreview-${id}.pdf` };
    }
  }
  if (host === 'aclanthology.org') {
    const m = /^\/([A-Za-z0-9.-]+?)(\.pdf)?\/?$/.exec(url.pathname);
    if (m && /\d/.test(m[1]!)) return { pdf: `https://aclanthology.org/${m[1]}.pdf`, source: `https://aclanthology.org/${m[1]}/`, filename: `${m[1]}.pdf` };
  }
  return { pdf: url.href, source: url.href };
}

/** True for an address on this computer or a private network. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb');
  }
  return true;
}

export interface FetchOptions {
  maxBytes: number;
  /** Allow addresses on this computer and the local network (tests). */
  allowPrivate?: boolean;
  /** Skip Node DNS lookup (used on Cloudflare Workers where the runtime enforces egress safety). */
  skipDnsLookup?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  resolve?: (host: string) => Promise<string[]>;
}

async function assertPublic(url: URL, opts: FetchOptions) {
  if (opts.allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host.toLowerCase() === 'localhost' || host.toLowerCase().endsWith('.local')) {
    throw new InvalidError(`${host} is on this computer or a private network; only public links can be added`);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new InvalidError(`${host} is on this computer or a private network; only public links can be added`);
    return;
  }
  if (opts.skipDnsLookup) return;
  const addrs = await (opts.resolve ?? (async (h) => (await lookup(h, { all: true })).map((a) => a.address)))(host).catch(() => {
    throw new InvalidError(`could not find ${host}`);
  });
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new InvalidError(`${host} is on this computer or a private network; only public links can be added`);
}

async function readCapped(res: Response, max: number): Promise<Uint8Array> {
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > max) throw new InvalidError(`the PDF is larger than ${Math.round(max / 1e6)} MB`);
  if (!res.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new InvalidError(`the PDF is larger than ${Math.round(max / 1e6)} MB`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** The PDF link a paper's page gives in <meta name="citation_pdf_url" content="…">, if any. */
export function citationPdfUrl(html: string, base: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    if (!/name\s*=\s*["']?citation_pdf_url["']?/i.test(tag)) continue;
    const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const href = (content?.[1] ?? content?.[2] ?? content?.[3] ?? '').replace(/&amp;/g, '&').trim();
    if (!href) continue;
    try {
      return new URL(href, base).href;
    } catch {
      /* not a usable address */
    }
  }
  return null;
}

/** Downloads the PDF a link points to. */
export async function fetchPdf(raw: string, opts: FetchOptions): Promise<{ bytes: Uint8Array; filename: string; sourceUrl: string }> {
  const link = resolveLink(raw);
  const doFetch = opts.fetchImpl ?? fetch;
  let url = new URL(link.pdf);
  let followedPage = false;
  for (let hop = 0; hop < 8; hop++) {
    await assertPublic(url, opts);
    let res: Response;
    try {
      res = await doFetch(url.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
        headers: { Accept: 'application/pdf,text/html;q=0.8,*/*;q=0.5', 'User-Agent': 'paper-reader/0.1 (personal PDF library)' },
      });
    } catch (err) {
      const why = err instanceof Error && err.name === 'TimeoutError' ? 'it took too long' : err instanceof Error ? err.message : String(err);
      throw new InvalidError(`could not download ${url.host}: ${why}`);
    }
    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && next) {
      url = new URL(next, url);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new InvalidError('the link redirects somewhere that is not a web page');
      continue;
    }
    if (!res.ok) throw new InvalidError(`${url.host} answered ${res.status}${res.status === 403 || res.status === 401 ? ' (it may need you to sign in: download the PDF and upload it instead)' : ''}`);
    const bytes = await readCapped(res, opts.maxBytes);
    if (bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-') {
      const last = decodeURIComponent(url.pathname.split('/').filter(Boolean).pop() ?? '');
      const filename = link.filename ?? (/\.pdf$/i.test(last) ? last : `${last || url.hostname}.pdf`);
      return { bytes, filename, sourceUrl: link.source };
    }
    // a paper's page: follow the PDF link it gives, once
    const pdf = !followedPage && /html|xml/i.test(res.headers.get('content-type') ?? 'text/html') ? citationPdfUrl(new TextDecoder().decode(bytes.subarray(0, 2_000_000)), url.href) : null;
    if (pdf) {
      followedPage = true;
      url = new URL(pdf);
      continue;
    }
    throw new InvalidError("that link is not a PDF, and the page does not point to one. Try the paper's PDF link, or download it and upload it");
  }
  throw new InvalidError('the link redirects too many times');
}
