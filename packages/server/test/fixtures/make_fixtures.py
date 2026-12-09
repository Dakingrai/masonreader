"""Builds the PDFs the details tests read (python3 make_fixtures.py, needs reportlab).

arxiv-style.pdf  laid out like an arXiv paper, with no PDF metadata: the ICLR venue line, a two-line
                 title, authors with footnote numbers, institutions, emails, the arXiv stamp up
                 the left margin.
with-info.pdf    PDF metadata (Title, Author, CreationDate) and a DOI on the page.
blank.pdf        one page with no text and no metadata: nothing to read.
"""
from pathlib import Path

from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

HERE = Path(__file__).parent
W, H = letter


def body(c, y):
    c.setFont("Times-Bold", 12)
    c.drawCentredString(W / 2, y, "Abstract")
    c.setFont("Times-Roman", 10)
    for i in range(12):
        c.drawString(90, y - 20 - i * 13, "We study how features are represented across layers and find that many are not linear in the residual stream.")


def arxiv_style():
    c = canvas.Canvas(str(HERE / "arxiv-style.pdf"), pagesize=letter)
    c.setTitle("")
    c.setAuthor("")
    c.setFont("Times-Roman", 9)
    c.drawString(72, H - 50, "Published as a conference paper at ICLR 2026")
    c.setFont("Times-Bold", 17)
    c.drawCentredString(W / 2, H - 100, "Features Are Not Always Directions:")
    c.drawCentredString(W / 2, H - 121, "Evidence from Circuit Discovery")
    c.setFont("Times-Roman", 11)
    c.drawCentredString(W / 2, H - 160, "John Hewitt1*, Sarah Chen2 and Ada Lovelace1")
    c.setFont("Times-Roman", 10)
    c.drawCentredString(W / 2, H - 178, "1Columbia University  2Stanford University")
    c.drawCentredString(W / 2, H - 192, "{jh, al}@cs.columbia.edu   schen@stanford.edu")
    body(c, H - 240)
    c.saveState()
    c.translate(30, H / 2 - 120)
    c.rotate(90)
    c.setFont("Times-Roman", 18)
    c.drawString(0, 0, "arXiv:2611.01234v2  [cs.CL]  3 Nov 2026")
    c.restoreState()
    c.save()


def with_info():
    c = canvas.Canvas(str(HERE / "with-info.pdf"), pagesize=letter)
    c.setTitle("Do Not Rely on the Linear Representation Hypothesis")
    c.setAuthor("John Hewitt")
    c.setCreator("LaTeX")
    c.setFont("Times-Bold", 16)
    c.drawCentredString(W / 2, H - 100, "Do Not Rely on the Linear Representation Hypothesis")
    c.setFont("Times-Roman", 11)
    c.drawCentredString(W / 2, H - 135, "John Hewitt")
    c.setFont("Times-Roman", 10)
    c.drawCentredString(W / 2, H - 152, "Department of Computer Science, Columbia University")
    c.drawCentredString(W / 2, H - 170, "doi:10.1145/3700000.3700123")
    body(c, H - 220)
    c.save()


def blank():
    c = canvas.Canvas(str(HERE / "blank.pdf"), pagesize=letter)
    c.setTitle("")
    c.setAuthor("")
    c.rect(100, 100, 200, 200)
    c.save()


if __name__ == "__main__":
    arxiv_style()
    with_info()
    blank()
