"""End-to-end check of the PDF's links on the board, in a real browser.

Adds e2e/fixtures/cited.pdf (citations made as hyperref makes them) and checks, in Text mode:
hovering a citation shows its reference entry, and only that entry, from either column; a click
glides to the reference and flashes it; Back returns; a cross-reference and a web link work; and
dragging across a citation still selects text instead of jumping.

    npm run build && python3 e2e/links_e2e.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
PDF = ROOT / "e2e" / "fixtures" / "cited.pdf"
OUT = ROOT / "e2e" / "out"
PORT = 4397
BASE = f"http://127.0.0.1:{PORT}"
API = "document.querySelector('paper-reader').boardApi"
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


# the screen box of the text layer's span that holds `text`
SPAN = """(text) => {
  const root = document.querySelector('paper-reader').shadowRoot;
  const span = [...root.querySelectorAll('.page-text span')].find(s => s.textContent.includes(text));
  if (!span) return null;
  const node = [...span.childNodes].find(n => n.nodeType === 3 && n.data.includes(text)) || span.firstChild;
  const at = node.data.indexOf(text);
  const range = document.createRange();
  range.setStart(node, Math.max(0, at));
  range.setEnd(node, Math.max(0, at) + text.length);
  const r = range.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, l: r.left, r: r.right };
}"""
SCROLL = f"() => {{ const s = {API}.getAppState(); return {{ x: s.scrollX, y: s.scrollY, z: s.zoom.value, h: s.height }}; }}"


def main():
    subprocess.run([sys.executable, str(ROOT / "e2e" / "make_cited_fixture.py")], check=True, stdout=subprocess.DEVNULL)
    OUT.mkdir(parents=True, exist_ok=True)
    lib = Path(tempfile.mkdtemp(prefix="paper-reader-links-"))
    env = {**os.environ, "PAPER_READER_PROVIDER": "mock", "PAPER_READER_LIBRARY": str(lib), "PORT": str(PORT)}
    server = subprocess.Popen(["node", "packages/server/dist/cli.js", "serve"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        end = time.time() + 10
        while time.time() < end and not health():
            time.sleep(0.1)
        req = urllib.request.Request(f"{BASE}/api/papers", data=PDF.read_bytes(), method="POST", headers={"X-Filename": "cited.pdf", "Origin": BASE})
        slug = json.loads(urllib.request.urlopen(req).read())["slug"]

        with sync_playwright() as pw:
            chrome = os.environ.get("CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
            browser = pw.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            page = browser.new_page(viewport={"width": 1400, "height": 900})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(f"{BASE}/?paper={slug}")
            page.wait_for_function("() => { const r = document.querySelector('paper-reader')?.shadowRoot; return r && r.querySelectorAll('.page-text span').length > 20; }", timeout=30000)
            page.evaluate(f"() => {API}.scrollToContent({API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.page === 1), {{ fitToContent: false }})")
            time.sleep(0.5)
            # keep the first lines clear of Excalidraw's floating toolbar
            page.evaluate(f"() => {API}.updateScene({{ appState: {{ scrollY: {API}.getAppState().scrollY + 220 }} }})")
            time.sleep(0.5)

            def hover(text):
                page.mouse.move(5, 5)
                time.sleep(0.2)
                b = page.evaluate(SPAN, text)
                page.mouse.move(b["x"], b["y"])
                page.wait_for_selector("paper-reader .link-tip .link-hint", timeout=5000)
                page.wait_for_function("() => !document.querySelector('paper-reader').shadowRoot.querySelector('.link-tip').textContent.startsWith('…')", timeout=5000)
                return page.locator("paper-reader .link-tip").inner_text(), b

            print("hover a citation")
            tip, b = hover("(Vaswani et al., 2017)")
            ref = tip.split("\n")[0]
            check(ref.startswith("Ashish Vaswani, Noam Shazeer") and ref.endswith("Information Processing Systems."), f"the reference entry shows, whole ({ref[:60]}…{ref[-30:]})")
            check("Kevin Wang" not in tip and "Olsson" not in tip, "and only that entry")
            check("p. 2" in tip, "with the page it is on")
            check("on-link" in (page.locator("paper-reader .board-canvas").get_attribute("class") or ""), "the pointer shows it is a link")
            page.screenshot(path=str(OUT / "links-hover.png"))

            tip, _ = hover("[3]")
            check(tip.startswith("Kevin Wang, Alexandre Variengien") and "Andy Zou" not in tip, f"a numbered citation, to the right column ({tip[:50]!r})")
            tip, _ = hover("Section 2")
            check(tip.startswith("2 Method"), f"a cross-reference shows the heading it goes to ({tip[:30]!r})")
            tip, _ = hover("github.com/example/circuits")
            check("https://github.com/example/circuits" in tip and "new tab" in tip, "a web link shows its address")

            print("follow a citation")
            before = page.evaluate(SCROLL)
            b = page.evaluate(SPAN, "(Vaswani et al., 2017)")
            page.mouse.click(b["x"], b["y"])
            time.sleep(0.7)
            after = page.evaluate(SCROLL)
            flash = page.locator("paper-reader .link-flash")
            check(flash.count() == 1, "the reference flashes")
            fb = flash.bounding_box()
            check(bool(fb) and 0 < fb["y"] < 900 * 0.6, f"the board glides there: the reference is in view ({fb and round(fb['y'])})")
            check(abs(after["y"] - before["y"]) > 300, "it is far from where we were")
            page.screenshot(path=str(OUT / "links-followed.png"))
            backb = page.locator("paper-reader .link-back")
            check(backb.inner_text().strip() == "← Back to p. 1", f"a Back button says where it goes ({backb.inner_text().strip()!r})")
            backb.click()
            time.sleep(0.6)
            again = page.evaluate(SCROLL)
            check(abs(again["y"] - before["y"]) < 2 and abs(again["x"] - before["x"]) < 2, "Back returns to where we were")
            check(page.locator("paper-reader .link-back").count() == 0, "and goes away")

            print("a web link")
            b = page.evaluate(SPAN, "github.com/example/circuits")
            with page.context.expect_page(timeout=5000) as popup:
                page.mouse.click(b["x"], b["y"])
            check("github.com/example/circuits" in popup.value.url, f"a web link opens in a new tab ({popup.value.url})")
            popup.value.close()

            print("drag across a citation")
            before = page.evaluate(SCROLL)
            s = page.evaluate(SPAN, "Transformers")
            e = page.evaluate(SPAN, "(Vaswani et al., 2017)")
            page.mouse.move(s["l"] + 1, s["y"])
            page.mouse.down()
            page.mouse.move(e["r"] - 2, e["y"], steps=8)
            page.mouse.up()
            page.wait_for_selector("paper-reader .ask-panel", timeout=5000)
            check(page.evaluate(SCROLL)["y"] == before["y"], "dragging across a citation selects the words, it does not jump")
            check("Vaswani" in page.locator("paper-reader .ask-panel .ask-head").inner_text(), "and the menu offers to highlight them")
            check(not errors, f"no page errors {errors[:2]}")
            browser.close()
    finally:
        server.terminate()
        out = server.communicate(timeout=5)[0]
        shutil.rmtree(lib, ignore_errors=True)
        if failures:
            print("\nserver log:\n" + (out or ""))
    print(f"\n{'FAILED' if failures else 'PASSED'}: {len(failures)} failure(s)")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
