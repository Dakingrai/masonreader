"""Makes e2e/fixtures/two-column.pdf: a small two-column paper with repeated phrases and a figure,
the kind of layout that breaks naive highlight anchoring. Needs reportlab (pip install reportlab)."""
from pathlib import Path

from reportlab.lib.pagesizes import letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import BaseDocTemplate, Frame, PageTemplate, Paragraph, Spacer
from reportlab.platypus.flowables import Flowable

OUT = Path(__file__).parent / "fixtures" / "two-column.pdf"

body = ParagraphStyle("body", fontName="Times-Roman", fontSize=10, leading=12.5, alignment=4, spaceAfter=6)
head = ParagraphStyle("head", fontName="Times-Bold", fontSize=11, leading=14, spaceBefore=6, spaceAfter=4)
title = ParagraphStyle("title", fontName="Times-Bold", fontSize=16, leading=20, alignment=1, spaceAfter=10)


class Bars(Flowable):
    def __init__(self, w=220, h=90):
        super().__init__()
        self.width, self.height = w, h + 14

    def draw(self):
        vals = [4, 6, 9, 15, 38, 61, 72, 70, 48, 30, 18, 12]
        bw = self.width / len(vals) - 3
        for i, v in enumerate(vals):
            self.canv.setFillGray(0.45 if 4 <= i <= 7 else 0.7)
            self.canv.rect(i * (bw + 3), 14, bw, v / 72 * (self.height - 16), stroke=0, fill=1)
            self.canv.setFillGray(0.2)
            self.canv.setFont("Helvetica", 6)
            self.canv.drawCentredString(i * (bw + 3) + bw / 2, 4, f"L{i}")


P1 = (
    "To find which components carry the copied token, we run the model on a clean prompt and on a "
    "corrupted prompt that differs only in the first occurrence of the name. We then restore one "
    "activation at a time from the clean run and measure how much of the clean prediction returns."
)
P2 = (
    "We patch the residual stream at each layer rather than individual head outputs, because "
    "head-level patching underestimates effects that are spread across several heads. Section 4 "
    "returns to head-level analysis once the relevant layers are known."
)
P3 = (
    "Restoring the residual stream at layer l replaces the entire state passed to later layers, so the "
    "measured effect bounds what any single component at that layer could contribute. We report the "
    "effect as the fraction of the clean logit difference that patching recovers."
)
P4 = (
    "The effect rises sharply between layers 4 and 7 and falls off after layer 8, which suggests the "
    "copied name is moved into the final position in the middle of the network. We patch the residual "
    "stream again in Section 5, this time per position."
)


def build():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    doc = BaseDocTemplate(str(OUT), pagesize=letter, title="A Two-Column Test Paper", author="paper-reader tests")
    W, H = letter
    m, gap = 54, 18
    cw = (W - 2 * m - gap) / 2
    frames = [Frame(m, m, cw, H - 2 * m, id="L"), Frame(m + cw + gap, m, cw, H - 2 * m, id="R")]
    doc.addPageTemplates([PageTemplate(id="two", frames=frames)])
    story = [Paragraph("A Two-Column Test Paper", title), Paragraph("1 Method", head)]
    for i in range(7):
        story += [Paragraph(P1, body), Paragraph(P2, body), Paragraph(P3, body)]
        if i == 0:
            story += [Spacer(1, 6), Bars(), Paragraph("Figure 3. Fraction of the clean logit difference recovered by layer.", body)]
        story += [Paragraph(P4, body), Paragraph(f"{i + 2} Further analysis", head)]
    doc.build(story)
    print(OUT)


if __name__ == "__main__":
    build()
