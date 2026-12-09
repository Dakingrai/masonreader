"""End-to-end check of the library page in a real browser.

Starts the built server with a throwaway library, adds three PDFs through the page (an arXiv-style
paper, one with PDF metadata and a DOI, and one with neither), and checks each row: the title, then
authors · institution · link · date as read from the PDF; that the link opens the source and the row
opens the paper; and that Edit corrects details and keeps them.

    npm run build && python3 e2e/library_e2e.py
"""
import http.server
import json
import os
import threading
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
FIX = ROOT / "packages" / "server" / "test" / "fixtures"
PLAIN = FIX / "blank.pdf"
OUT = ROOT / "e2e" / "out"
TWO_COL = ROOT / "e2e" / "fixtures" / "two-column.pdf"
PORT = 4399
BASE = f"http://127.0.0.1:{PORT}"
failures = []


def check(cond, what):
    print(("  ok   " if cond else "  FAIL ") + what)
    if not cond:
        failures.append(what)


def health():
    try:
        return urllib.request.urlopen(f"{BASE}/api/health", timeout=1).status == 200
    except Exception:
        return False


def paper_site():
    """A stand-in for a paper site: a paper page that names its PDF, the PDF, and a page with none."""

    class Site(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/paper/9":
                body, kind = b'<html><head><meta name="citation_pdf_url" content="/files/two-column.pdf"></head><body>A paper</body></html>', "text/html"
            elif self.path == "/files/two-column.pdf":
                body, kind = TWO_COL.read_bytes(), "application/pdf"
            elif self.path == "/blog":
                body, kind = b"<html><body>Just a blog post</body></html>", "text/html"
            else:
                self.send_response(404)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    site = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    return site, f"http://127.0.0.1:{site.server_address[1]}"


def main():
    if not PLAIN.exists():
        subprocess.run([sys.executable, str(FIX / "make_fixtures.py")], check=True)
    if not TWO_COL.exists():
        subprocess.run([sys.executable, str(ROOT / "e2e" / "make_fixture.py")], check=True)
    site, site_url = paper_site()
    OUT.mkdir(parents=True, exist_ok=True)
    lib = Path(tempfile.mkdtemp(prefix="paper-reader-library-"))
    up = Path(tempfile.mkdtemp(prefix="paper-reader-uploads-"))
    shutil.copy(FIX / "arxiv-style.pdf", up / "2611.01234v2.pdf")
    shutil.copy(FIX / "with-info.pdf", up / "hewitt-lrh.pdf")
    shutil.copy(PLAIN, up / "scan-0042.pdf")
    # the stand-in paper site runs on this computer, which links normally may not reach
    env = {**os.environ, "PAPER_READER_PROVIDER": "mock", "PAPER_READER_LIBRARY": str(lib), "PORT": str(PORT), "PAPER_READER_ALLOW_PRIVATE_LINKS": "1"}
    server = subprocess.Popen(["node", "packages/server/dist/cli.js", "serve"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        end = time.time() + 10
        while time.time() < end and not health():
            time.sleep(0.1)
        with sync_playwright() as pw:
            chrome = os.environ.get("CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
            browser = pw.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            page = browser.new_page(viewport={"width": 1100, "height": 800})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(BASE + "/")
            page.wait_for_selector(".drop")

            print("add three PDFs")
            check(page.locator(".drop .upload").inner_text().strip() == "Upload PDF", "there is an Upload PDF button")
            with page.expect_file_chooser() as fc:
                page.locator(".drop .upload").click()
            fc.value.set_files([str(up / "2611.01234v2.pdf"), str(up / "hewitt-lrh.pdf"), str(up / "scan-0042.pdf")])
            page.wait_for_function("() => document.querySelectorAll('.papers .paper').length === 3", timeout=20000)
            rows = {r.locator(".t").inner_text(): r for r in page.locator(".papers .paper").all()}
            titles = sorted(rows)
            check("Features Are Not Always Directions: Evidence from Circuit Discovery" in rows, f"the arXiv paper is listed by its real title, not its file name ({titles})")
            check("Do Not Rely on the Linear Representation Hypothesis" in rows, "the paper with PDF metadata is listed by its title")
            check("scan-0042" in rows, "a PDF with nothing to read keeps its file name")

            arx = rows.get("Features Are Not Always Directions: Evidence from Circuit Discovery")
            m = arx.locator(".m").inner_text() if arx else ""
            check(m.replace("\n", " ") == "John Hewitt, Sarah Chen, Ada Lovelace · Columbia University · ICLR 2026 · arxiv.org · Nov 2026", f"under it: authors · institution · venue · link · date ({m!r})")
            src = arx.locator(".m .src") if arx else None
            check(bool(src) and src.get_attribute("href") == "https://arxiv.org/abs/2611.01234" and src.get_attribute("target") == "_blank", "the link goes to the arXiv page, in a new tab")
            lrh = rows.get("Do Not Rely on the Linear Representation Hypothesis")
            m2 = lrh.locator(".m").inner_text().replace("\n", " ") if lrh else ""
            check(m2.startswith("John Hewitt · Columbia University · doi.org ·"), f"the DOI paper shows its author, institution and doi.org ({m2!r})")
            plain = rows.get("scan-0042")
            check(bool(plain) and plain.locator(".m").inner_text().startswith("Added "), "with no details, the row says when it was added")
            font = page.evaluate("() => document.fonts.check('22px \"Source Serif 4\"')")
            check(font, "titles are set in Source Serif")
            page.screenshot(path=str(OUT / "library.png"))

            print("edit a paper's details")
            lrh.hover()
            edit = lrh.locator(".edit")
            check(float(edit.evaluate("b => getComputedStyle(b).opacity")) == 1, "Edit shows when the row is hovered")
            edit.click()
            form = page.locator(".edit-form")
            check(form.locator("input").first.input_value() == "Do Not Rely on the Linear Representation Hypothesis", "the form starts with the current details")
            form.locator("label", has_text="Venue").locator("input").fill("NeurIPS 2026")
            form.locator("label", has_text="Link").locator("input").fill("cs.columbia.edu/~johnhew/lrh")
            form.locator("label", has_text="Date").locator("input").fill("2026-11")
            page.screenshot(path=str(OUT / "library-edit.png"))
            form.locator("label", has_text="Date").locator("input").press("Enter")
            page.wait_for_selector(".edit-form", state="detached", timeout=5000)
            row = page.locator(".papers .paper", has_text="Linear Representation")
            m3 = row.locator(".m").inner_text().replace("\n", " ")
            check(m3 == "John Hewitt · Columbia University · NeurIPS 2026 · cs.columbia.edu · Nov 2026", f"the row shows the corrections, venue included ({m3!r})")
            slug = next(d.name for d in lib.iterdir() if (d / "meta.json").exists() and "Linear" in json.loads((d / "meta.json").read_text())["title"])
            meta = json.loads((lib / slug / "meta.json").read_text())
            check(meta["sourceUrl"] == "https://cs.columbia.edu/~johnhew/lrh" and set(meta["edited"]) == {"venue", "sourceUrl", "published"}, f"saved in meta.json, marked as edited ({meta.get('edited')})")

            row.locator(".edit").click()
            page.locator(".edit-form label", has_text="Date").locator("input").fill("November")
            page.locator(".edit-form button.primary").click()
            page.wait_for_selector(".edit-form .err:not(:empty)", timeout=5000)
            check("2026-11" in page.locator(".edit-form .err").inner_text(), "a date it cannot read is refused with an example")
            page.keyboard.press("Escape")
            check(page.locator(".edit-form").count() == 0, "Escape closes the form without saving")

            print("add from a link")
            page.goto(BASE + "/")
            link = page.locator(".link-form input")
            link.fill(site_url + "/blog")
            link.press("Enter")
            page.wait_for_selector(".msg[data-kind=error]", timeout=10000)
            err = page.locator(".msg").inner_text()
            check("not a PDF" in err, f"a link with no PDF behind it says so ({err!r})")
            link.fill(site_url + "/paper/9")
            page.locator(".link-form button").click()
            page.wait_for_url("**/?paper=*", timeout=20000)
            check("paper=" in page.url, "a paper page's link is downloaded and the paper opens")
            page.wait_for_function("() => document.querySelector('paper-reader')?.shadowRoot?.querySelector('.title')", timeout=30000)
            page.goto(BASE + "/")
            row = page.locator(".papers .paper", has_text="A Two-Column Test Paper")
            src = row.locator(".m .src")
            check(row.count() == 1 and src.get_attribute("href") == site_url + "/paper/9", "it is in the library, linked to the paper's page")
            page.screenshot(path=str(OUT / "library-add.png"))

            print("drop a link")
            dropped = page.evaluate("""(url) => {
              const dt = new DataTransfer();
              dt.setData('text/uri-list', url);
              document.querySelector('.drop').dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
              return true;
            }""", site_url + "/files/two-column.pdf")
            page.wait_for_url("**/?paper=*", timeout=20000)
            check(dropped and page.url.endswith("?paper=two-column"), f"dropping a link adds it too; one already there just opens ({page.url})")
            check(len([d for d in lib.iterdir() if d.is_dir()]) == 4, "and it is not added twice")

            print("open a paper")
            page.goto(BASE + "/")
            page.wait_for_selector(".papers .paper")
            bb = page.locator(".papers .paper", has_text="Linear Representation").locator(".m span").first.bounding_box()
            page.mouse.click(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] / 2)  # on the author names, not the title
            page.wait_for_url("**/?paper=*", timeout=5000)
            check("paper=" in page.url, "clicking anywhere on the row opens the paper")
            check(not errors, f"no page errors {errors[:2]}")
            browser.close()
    finally:
        site.shutdown()
        server.terminate()
        out = server.communicate(timeout=5)[0]
        shutil.rmtree(lib, ignore_errors=True)
        shutil.rmtree(up, ignore_errors=True)
        if failures:
            print("\nserver log:\n" + (out or ""))
    print(f"\n{'FAILED' if failures else 'PASSED'}: {len(failures)} failure(s)")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
