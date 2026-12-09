/*
 * Where a paper was published, as a short name: "ICLR 2025", "Findings of EMNLP 2024",
 * "ICML 2024 Workshop", "TMLR 2025", "ICLR 2026 (under review)".
 *
 * Three sources: the venue line conference templates print on the first page, an ACL Anthology
 * id (which names its venue), and the comment or journal reference of an arXiv listing.
 */

const ACRONYMS = [
  'NeurIPS', 'NIPS', 'ICML', 'ICLR', 'ACL', 'EMNLP', 'NAACL', 'EACL', 'AACL', 'COLING', 'CoNLL', 'COLM', 'AAAI', 'IJCAI',
  'CVPR', 'ICCV', 'ECCV', 'WACV', 'BMVC', 'AISTATS', 'UAI', 'KDD', 'WWW', 'SIGIR', 'WSDM', 'CIKM', 'TMLR', 'JMLR', 'TACL',
  'INTERSPEECH', 'ICASSP', 'MICCAI', 'CHI', 'FAccT', 'CoRL', 'RSS', 'ICRA', 'IROS', 'LREC', 'SaTML', 'MLSys', 'ALT', 'COLT',
];
const ACRONYM = new RegExp(`\\b(${ACRONYMS.join('|')})(?:[-\\s]?(?:IJCNLP|Findings))?\\)?\\s*['’]?\\s*((?:19|20)\\d{2}|\\d{2})\\b`, 'i');

function name(acronym: string): string {
  const a = ACRONYMS.find((x) => x.toLowerCase() === acronym.toLowerCase()) ?? acronym;
  return a === 'NIPS' ? 'NeurIPS' : a;
}
const year = (y: string) => (y.length === 2 ? `20${y}` : y);

/** A venue named by acronym and year in a short text (an arXiv comment, a journal reference). */
export function venueFromNote(note: string): string | undefined {
  const text = note.replace(/\s+/g, ' ');
  const m = ACRONYM.exec(text);
  if (!m) return undefined;
  let v = `${name(m[1]!)} ${year(m[2]!)}`;
  // only a "workshop" or "findings" tied to this venue: "ICML 2024 Workshop", "Workshop on X at ICML 2024", "Findings of ACL 2024"
  const before = text.slice(Math.max(0, m.index - 100), m.index);
  const after = text.slice(m.index + m[0].length, m.index + m[0].length + 12);
  if (/findings(?: of)?(?: the)?\s*$/i.test(before)) v = `Findings of ${v}`;
  else if (/^\s*workshops?\b/i.test(after) || /workshop[^,;&()]*\b(?:at|@)\s*(?:the\s*)?$/i.test(before)) v = `${v} Workshop`;
  if (/(under review|submitted to|under submission|in submission)/i.test(text.slice(0, m.index + 20))) v = `${v} (under review)`;
  return v;
}

/** The venue printed on a paper's first page by its conference template. */
export function venueFromPage(pageText: string): string | undefined {
  const t = pageText.replace(/\s+/g, ' ');
  const yearAfter = (i: number) => /\b((?:19|20)\d{2})\b/.exec(t.slice(i, i + 300))?.[1];

  let m = /Published as a (?:conference|workshop) paper at (\w+) ((?:19|20)\d{2})/i.exec(t);
  if (m) return `${name(m[1]!)} ${m[2]}${/workshop paper/i.test(m[0]) ? ' Workshop' : ''}`;
  m = /(?:Under review|Submitted) as a conference paper at (\w+) ((?:19|20)\d{2})/i.exec(t);
  if (m) return `${name(m[1]!)} ${m[2]} (under review)`;
  m = /Conference on Neural Information Processing Systems \((?:NeurIPS|NIPS) ((?:19|20)\d{2})\)/i.exec(t);
  if (m) return `NeurIPS ${m[1]}${/Datasets and Benchmarks/i.test(t.slice(m.index, m.index + 200)) ? ' Datasets and Benchmarks' : ''}`;
  m = /Proceedings of the \d+(?:st|nd|rd|th) International Conference on Machine Learning/i.exec(t);
  if (m) {
    const y = /PMLR \d+, ((?:19|20)\d{2})/.exec(t)?.[1] ?? yearAfter(m.index);
    if (y) return `ICML ${y}`;
  }
  m = /Published in Transactions on Machine Learning Research \(\d{2}\/((?:19|20)\d{2})\)/i.exec(t);
  if (m) return `TMLR ${m[1]}`;
  m = /Findings of the Association for Computational Linguistics:? ?(ACL|EMNLP|NAACL|EACL|AACL)?(?:[- ]IJCNLP)? ?((?:19|20)\d{2})?/i.exec(t);
  if (m) {
    const y = m[2] ?? yearAfter(m.index);
    if (y) return `Findings of ${m[1] ? name(m[1]) : 'ACL'} ${y}`;
  }
  m = /Proceedings of the ((?:19|20)\d{2}) Conference on Empirical Methods in Natural Language Processing/i.exec(t);
  if (m) return `EMNLP ${m[1]}`;
  m = /Proceedings of the ((?:19|20)\d{2}) Conference of the (?:North American|Nations of the Americas) Chapter of the Association for Computational Linguistics/i.exec(t);
  if (m) return `NAACL ${m[1]}`;
  m = /Proceedings of the \d+(?:st|nd|rd|th) Annual Meeting of the Association for Computational Linguistics/i.exec(t);
  if (m) {
    const y = yearAfter(m.index);
    if (y) return `ACL ${y}`;
  }
  m = /Proceedings of the \d+(?:st|nd|rd|th) Conference of the European Chapter of the Association for Computational Linguistics/i.exec(t);
  if (m) {
    const y = yearAfter(m.index);
    if (y) return `EACL ${y}`;
  }
  // "Accepted at …", "To appear in …", "Workshop on … at ICML 2024"
  m = /(?:Accepted (?:at|to|by|in)|To appear (?:at|in)|Appears? in|Presented at|Published (?:at|in))\s+(?:the\s+)?([^.]{0,120})/i.exec(t);
  if (m) {
    const v = venueFromNote(m[1]!);
    if (v) return v;
  }
  m = /Workshop on [^.]{0,80}? at (\w+) ((?:19|20)\d{2})/i.exec(t);
  if (m && ACRONYMS.some((a) => a.toLowerCase() === m![1]!.toLowerCase())) return `${name(m[1]!)} ${m[2]} Workshop`;
  return undefined;
}

const ACL_IDS: Record<string, string> = {
  acl: 'ACL', emnlp: 'EMNLP', naacl: 'NAACL', eacl: 'EACL', aacl: 'AACL', coling: 'COLING', conll: 'CoNLL', lrec: 'LREC', tacl: 'TACL', cl: 'Computational Linguistics',
};

/** The venue an ACL Anthology id names: 2024.acl-long.12 → ACL 2024, 2024.findings-emnlp.3 → Findings of EMNLP 2024. */
export function venueFromAclAnthology(url: string | undefined): string | undefined {
  const m = url ? /aclanthology\.org\/((?:19|20)\d{2})\.([a-z]+)(?:-([a-z0-9]+))?\.\d+/i.exec(url) : null;
  if (!m) return undefined;
  const [, y, a, b] = m;
  if (a!.toLowerCase() === 'findings' && b) return `Findings of ${ACL_IDS[b.toLowerCase()] ?? b.toUpperCase()} ${y}`;
  const v = ACL_IDS[a!.toLowerCase()];
  if (!v) return undefined;
  return /^(ws|workshop|srw|demo|demos|tutorials|industry)$/i.test(b ?? '') ? `${v} ${y} ${b!.toLowerCase() === 'srw' ? 'SRW' : b!.toLowerCase().startsWith('demo') ? 'Demo' : 'Workshop'}` : `${v} ${y}`;
}

export interface ArxivListing {
  title?: string;
  authors?: string[];
  venue?: string;
}

/** Reads an arXiv API answer (Atom): the title, authors and, from its comment or journal reference, the venue. */
export function parseArxivListing(xml: string): ArxivListing | null {
  const entry = /<entry>([\s\S]*?)<\/entry>/.exec(xml)?.[1];
  if (!entry || /<title>Error<\/title>/i.test(entry)) return null;
  const text = (s: string | undefined) =>
    s
      ?.replace(/<!\[CDATA\[|\]\]>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
  const title = text(/<title[^>]*>([\s\S]*?)<\/title>/.exec(entry)?.[1]);
  const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => text(m[1])!).filter(Boolean);
  const journal = text(/<arxiv:journal_ref[^>]*>([\s\S]*?)<\/arxiv:journal_ref>/.exec(entry)?.[1]);
  const comment = text(/<arxiv:comment[^>]*>([\s\S]*?)<\/arxiv:comment>/.exec(entry)?.[1]);
  const venue = (journal && (venueFromNote(journal) ?? venueFromPage(journal))) || (comment && venueFromNote(comment)) || undefined;
  return { ...(title ? { title } : {}), ...(authors.length ? { authors } : {}), ...(venue ? { venue } : {}) };
}

/** Looks a paper up on arXiv; null when it cannot (offline, not found, slow). */
export async function lookupArxiv(id: string, fetchImpl: typeof fetch = fetch): Promise<ArxivListing | null> {
  try {
    const res = await fetchImpl(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { 'User-Agent': 'paper-reader/0.1 (personal PDF library)' },
    });
    return res.ok ? parseArxivListing(await res.text()) : null;
  } catch {
    return null;
  }
}
