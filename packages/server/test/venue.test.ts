import { describe, expect, it } from 'vitest';
import { enrichDetails } from '../src/details.js';
import { parseArxivListing, venueFromAclAnthology, venueFromNote, venueFromPage } from '../src/venue.js';

describe('the venue printed on the first page', () => {
  it.each([
    ['Published as a conference paper at ICLR 2025 ABSTRACT We study', 'ICLR 2025'],
    ['Under review as a conference paper at ICLR 2026', 'ICLR 2026 (under review)'],
    ['39th Conference on Neural Information Processing Systems (NeurIPS 2025).', 'NeurIPS 2025'],
    ['38th Conference on Neural Information Processing Systems (NeurIPS 2024) Track on Datasets and Benchmarks.', 'NeurIPS 2024 Datasets and Benchmarks'],
    ['Proceedings of the 41st International Conference on Machine Learning, Vienna, Austria. PMLR 235, 2024. Copyright 2024 by the author(s).', 'ICML 2024'],
    ['Published in Transactions on Machine Learning Research (04/2025)', 'TMLR 2025'],
    ['Findings of the Association for Computational Linguistics: EMNLP 2024, pages 1–14', 'Findings of EMNLP 2024'],
    ['Proceedings of the 2024 Conference on Empirical Methods in Natural Language Processing, pages 1–14 November 12-16, 2024', 'EMNLP 2024'],
    ['Proceedings of the 62nd Annual Meeting of the Association for Computational Linguistics (Volume 1: Long Papers), pages 1–9 August 11-16, 2024', 'ACL 2024'],
    ['Proceedings of the 2025 Conference of the Nations of the Americas Chapter of the Association for Computational Linguistics', 'NAACL 2025'],
    ['Accepted at the ICML 2024 Workshop on Mechanistic Interpretability.', 'ICML 2024 Workshop'],
  ])('%s', (page, venue) => expect(venueFromPage(page)).toBe(venue));

  it('finds nothing in a preprint, or in venues cited in the text', () => {
    expect(venueFromPage('Preprint. Under review. Abstract: as shown at NeurIPS 2023 by Smith et al.')).toBeUndefined();
  });
});

describe('the venue in a short note (an arXiv comment)', () => {
  it.each([
    ['Accepted to NeurIPS 2025 (spotlight). 24 pages', 'NeurIPS 2025'],
    ["ICLR'24 camera-ready", 'ICLR 2024'],
    ['Findings of ACL 2024', 'Findings of ACL 2024'],
    ['Presented at the Mechanistic Interpretability Workshop at ICML 2024', 'ICML 2024 Workshop'],
    ['Under review at ICLR 2026', 'ICLR 2026 (under review)'],
    ['NIPS 2017', 'NeurIPS 2017'],
  ])('%s', (note, venue) => expect(venueFromNote(note)).toBe(venue));
  it('finds nothing in a note without one', () => expect(venueFromNote('12 pages, 5 figures')).toBeUndefined());
});

describe('the venue an ACL Anthology id names', () => {
  it.each([
    ['https://aclanthology.org/2024.acl-long.12/', 'ACL 2024'],
    ['https://aclanthology.org/2024.findings-emnlp.300.pdf', 'Findings of EMNLP 2024'],
    ['https://aclanthology.org/2025.naacl-long.7/', 'NAACL 2025'],
    ['https://aclanthology.org/2024.tacl-1.5/', 'TACL 2024'],
  ])('%s', (url, venue) => expect(venueFromAclAnthology(url)).toBe(venue));
  it('ignores other links', () => expect(venueFromAclAnthology('https://arxiv.org/abs/2410.12345')).toBeUndefined());
});

const LISTING = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2509.01234v2</id>
    <published>2025-09-01T17:00:00Z</published>
    <title>Where to Steer: Input-Dependent Layer
      Selection for Steering</title>
    <author><name>Soham Gadgil</name></author>
    <author><name>Chris Lin</name></author>
    <author><name>Su-In Lee</name></author>
    <arxiv:comment xmlns:arxiv="http://arxiv.org/schemas/atom">Accepted to NeurIPS 2025 &amp; the MI workshop</arxiv:comment>
  </entry>
</feed>`;

describe('an arXiv listing', () => {
  it('gives the title, authors and the venue from its comment', () => {
    expect(parseArxivListing(LISTING)).toEqual({ title: 'Where to Steer: Input-Dependent Layer Selection for Steering', authors: ['Soham Gadgil', 'Chris Lin', 'Su-In Lee'], venue: 'NeurIPS 2025' });
  });
  it('prefers the journal reference', () => {
    const withRef = LISTING.replace('</entry>', '<arxiv:journal_ref>Transactions on Machine Learning Research (TMLR) 2025</arxiv:journal_ref></entry>');
    expect(parseArxivListing(withRef)?.venue).toBe('TMLR 2025');
  });
  it('is nothing for an error answer', () => {
    expect(parseArxivListing('<feed><entry><title>Error</title></entry></feed>')).toBeNull();
  });
  it("adds to what the PDF gave: arXiv's title and authors, and its venue unless the page names one", async () => {
    const arxiv = async (id: string) => (id === '2509.01234' ? parseArxivListing(LISTING) : null);
    const fromPdf = { title: 'Where to Steer', authors: ['S. Gadgil'], sourceUrl: 'https://arxiv.org/abs/2509.01234', published: '2025-09' };
    expect(await enrichDetails(fromPdf, undefined, arxiv)).toEqual({ ...fromPdf, title: 'Where to Steer: Input-Dependent Layer Selection for Steering', authors: ['Soham Gadgil', 'Chris Lin', 'Su-In Lee'], venue: 'NeurIPS 2025' });
    expect((await enrichDetails({ ...fromPdf, venue: 'ICLR 2026' }, undefined, arxiv)).venue).toBe('ICLR 2026');
    expect((await enrichDetails({ ...fromPdf, venue: 'ICLR 2026 (under review)' }, 'https://arxiv.org/pdf/2509.01234v2', arxiv)).venue).toBe('NeurIPS 2025');
    expect((await enrichDetails({}, 'https://aclanthology.org/2024.findings-emnlp.3/', arxiv)).venue).toBe('Findings of EMNLP 2024');
  });
});
