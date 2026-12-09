/* Turns an AskRequest into a prompt. Kept separate from the providers so every model gets the same framing. */
import type { AskAction, AskRequest } from '@paper-reader/core';

const ACTIONS: Record<AskAction, string> = {
  ask: 'Answer the question about the selected passage.',
  explain: 'Explain the selected passage in plain terms, as you would to a researcher from a neighbouring field.',
  intuition: 'Give the intuition behind the selected passage: why it is true or why the authors do it this way, without restating it.',
  derive: 'Derive or unpack the selected passage step by step. Show each step and say what justifies it.',
  supported: 'Judge whether the claim in the selected passage is supported by the evidence in the paper. Point to the figure, table or section that supports it, and say plainly what is missing if it is not supported.',
  define: 'Define the term or symbol in the selected passage, as this paper uses it. Say where the paper defines it, if it does.',
};

const MAX_PAGE_CHARS = 12_000;

export const SYSTEM_PROMPT = `You are helping a researcher read a paper closely. Ground every answer in the paper's own text: refer to sections, figures, equations and pages by their labels. When the paper does not say something, say so and separate it from what you know from elsewhere. Be concise and exact; use Markdown and LaTeX ($...$) where it helps. Do not restate the passage back.`;

const PLAIN = 'Answer in plain text: no Markdown, no LaTeX. Write maths inline in readable plain notation (e.g. E(l) = (LD_patch - LD_corr) / (LD_clean - LD_corr)). Keep it under about 150 words unless the question needs more.';

export function buildUserPrompt(req: AskRequest): string {
  const parts: string[] = [];
  const { page } = req.selection;
  if (req.context.title) parts.push(`Paper: ${req.context.title}`);
  const pageText = req.context.pageText?.slice(0, MAX_PAGE_CHARS);
  if (req.context.before) parts.push(`<previous_page>\n${req.context.before.slice(-4000)}\n</previous_page>`);
  if (pageText && page) parts.push(`<page number="${page}">\n${pageText}\n</page>`);
  if (req.context.after) parts.push(`<next_page>\n${req.context.after.slice(0, 4000)}\n</next_page>`);
  const nImages = req.context.images?.length ?? 0;
  if (nImages) parts.push(`The attached image${nImages > 1 ? 's show the regions' : ' shows the region'} of ${page ? `page ${page}` : 'the paper'} the reader selected.`);
  if (req.selection.exact.trim()) {
    const tag = page ? `<selected_passage page="${page}">` : '<selected_notes>';
    const close = page ? '</selected_passage>' : '</selected_notes>';
    parts.push(`${tag}\n${req.selection.exact}\n${close}`);
  }
  parts.push(ACTIONS[req.action] ?? ACTIONS.ask);
  if (req.question.trim()) parts.push(`Question: ${req.question.trim()}`);
  if (req.context.format === 'plain') parts.push(PLAIN);
  return parts.join('\n\n');
}
