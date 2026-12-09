"""Builds e2e/fixtures/cited.pdf: a two-column paper whose citations are PDF links, as LaTeX's
hyperref makes them (python3 e2e/make_cited_fixture.py, needs reportlab).

Page 1: author-year citations in both columns, a numbered citation [3], a link to Section 2 and a
web link. Page 2: Section 2's heading, then a two-column reference list with hanging indents (three
entries on the left, two on the right);
each entry has a named destination raised a little above its first line, as hyperref places it.
"""
from pathlib import Path

from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

OUT = Path(__file__).parent / "fixtures" / "cited.pdf"
W, H = letter
FONT, SIZE, LEAD = "Times-Roman", 10, 12.5
COL = [(54, 288), (324, 558)]  # left, right edge of each column

REFS = [
    ("elhage", "Nelson Elhage, Neel Nanda, Catherine Olsson, Tom Henighan, Nicholas Joseph, and others. 2021. A mathematical framework for transformer circuits. Transformer Circuits Thread."),
    ("olsson", "Catherine Olsson, Nelson Elhage, Neel Nanda, and others. 2022. In-context learning and induction heads. Transformer Circuits Thread."),
    ("vaswani", "Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit, Llion Jones, Aidan N. Gomez, Lukasz Kaiser, and Illia Polosukhin. 2017. Attention is all you need. In Advances in Neural Information Processing Systems."),
    ("wang", "Kevin Wang, Alexandre Variengien, Arthur Conmy, Buck Shlegeris, and Jacob Steinhardt. 2023. Interpretability in the wild: a circuit for indirect object identification in GPT-2 small. In ICLR."),
    ("zou", "Andy Zou, Long Phan, Sarah Chen, and others. 2023. Representation engineering: a top-down approach to AI transparency. arXiv preprint arXiv:2310.01405."),
]


def wrap(c, text, width, first_indent=0, indent=10):
    words, lines, line = text.split(), [], ""
    for w in words:
        avail = width - (first_indent if not lines else indent)
        if c.stringWidth((line + " " + w).strip(), FONT, SIZE) > avail:
            lines.append(line)
            line = w
        else:
            line = (line + " " + w).strip()
    lines.append(line)
    return lines


def runs(c, x, y, parts):
    """Draws text runs on one line; a run given as (text, dest) or (text, 'http…') becomes a link."""
    for part in parts:
        text, link = part if isinstance(part, tuple) else (part, None)
        w = c.stringWidth(text, FONT, SIZE)
        c.setFillColorRGB(0.1, 0.2, 0.6) if link else c.setFillColorRGB(0, 0, 0)
        c.drawString(x, y, text)
        if link and link.startswith("http"):
            c.linkURL(link, (x, y - 2, x + w, y + SIZE), relative=0, thickness=0)
        elif link:
            c.linkRect("", link, (x, y - 2, x + w, y + SIZE), relative=0, thickness=0)
        x += w
    c.setFillColorRGB(0, 0, 0)


def page1(c):
    c.setFont("Times-Bold", 16)
    c.drawCentredString(W / 2, H - 72, "Circuits, Citations and Links")
    c.setFont(FONT, SIZE)
    filler = "We study how language models compose attention heads into circuits that copy and move information."
    y = H - 120
    runs(c, 54, y, ["Transformers ", ("(Vaswani et al., 2017)", "cite.vaswani"), " changed NLP."]); y -= LEAD
    for _ in range(6):
        c.drawString(54, y, filler[:52]); y -= LEAD
    runs(c, 54, y, ["Induction heads ", ("(Olsson et al., 2022)", "cite.olsson"), " are one."]); y -= LEAD
    runs(c, 54, y, ["We describe the method in ", ("Section 2", "sec.2"), "."]); y -= LEAD
    y = H - 120
    for _ in range(4):
        c.drawString(324, y, filler[:52]); y -= LEAD
    runs(c, 324, y, ["The IOI circuit ", ("[3]", "cite.wang"), " is a known case."]); y -= LEAD
    runs(c, 324, y, ["Code: ", ("github.com/example/circuits", "https://github.com/example/circuits")]); y -= LEAD
    for _ in range(4):
        c.drawString(324, y, filler[:52]); y -= LEAD


def page2(c):
    c.setFont("Times-Bold", 12)
    c.bookmarkPage("sec.2", fit="XYZ", left=54, top=H - 60)
    c.drawString(54, H - 72, "2 Method")
    c.setFont(FONT, SIZE)
    c.drawString(54, H - 90, "We patch the residual stream at each layer and measure the effect.")
    c.setFont("Times-Bold", 12)
    c.drawString(54, H - 300, "References")
    c.setFont(FONT, SIZE)
    col, y = 0, H - 320
    for i, (key, text) in enumerate(REFS):
        left, right = COL[col]
        lines = wrap(c, text, right - left)
        if i == 3:  # the last two entries go in the right column, as in a two-column paper
            col, y = 1, H - 320
            left, right = COL[col]
        c.bookmarkPage(f"cite.{key}", fit="XYZ", left=left, top=y + SIZE + 3)
        for k, line in enumerate(lines):
            c.drawString(left + (10 if k else 0), y, line)
            y -= LEAD
        y -= 4  # a little space between entries


if __name__ == "__main__":
    OUT.parent.mkdir(parents=True, exist_ok=True)
    c = canvas.Canvas(str(OUT), pagesize=letter)
    c.setTitle("Circuits, Citations and Links")
    page1(c)
    c.showPage()
    page2(c)
    c.showPage()
    c.save()
    print(OUT)
