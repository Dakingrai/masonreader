"""End-to-end check of the reader in a real browser.

Starts the built server with mock answers and a throwaway library, adds the fixture PDF, then in
headless Chrome: selects text by dragging the mouse, highlights it, reloads, zooms, asks about a
second passage, types a note, and checks each step against annotations.json on disk and the
highlight boxes against the text on screen.

    npm run build && python3 e2e/reader_e2e.py

Needs: pip install playwright reportlab (and a Chrome/Chromium; set CHROME=/path if not found).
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
FIXTURE = ROOT / "e2e" / "fixtures" / "two-column.pdf"
OUT = ROOT / "e2e" / "out"
PORT = 4399
BASE = f"http://127.0.0.1:{PORT}"

failures = []


def check(cond, what):
    print(("  ok   " if cond else "  FAIL ") + what)
    if not cond:
        failures.append(what)


def wait_for(fn, timeout=10, step=0.1):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    return fn()


def annotations(lib):
    p = Path(lib) / "two-column" / "annotations.json"
    return json.loads(p.read_text()) if p.exists() else None


# Finds a phrase in a page's text layer and returns the screen boxes of its first and last line.
PHRASE_BOXES = """
([pageNo, phrase, nth]) => {
  const root = document.querySelector('paper-reader').shadowRoot;
  const layer = root.querySelector(`.page[data-page="${pageNo}"] .textLayer`);
  if (!layer) return null;
  // the layer's text, as the reader sees it: text nodes in order, <br> as a newline
  const segs = []; let text = '';
  const walk = (n) => {
    if (n.nodeType === 3) { segs.push({ node: n, pos: text.length }); text += n.data; return; }
    if (n.nodeType === 1 && n.tagName === 'BR') { text += '\\n'; return; }
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
  };
  walk(layer);
  const re = new RegExp(phrase.split(' ').map(w => w.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')).join('\\\\s+'), 'g');
  let m, seen = 0;
  while ((m = re.exec(text))) { if (seen++ === nth) break; }
  if (!m) return null;
  const at = (off) => { const s = segs.filter(s => s.pos <= off).pop(); return [s.node, Math.min(off - s.pos, s.node.data.length)]; };
  const r = document.createRange();
  r.setStart(...at(m.index)); r.setEnd(...at(m.index + m[0].length));
  const rects = [...r.getClientRects()].filter(x => x.width > 1);
  const first = rects[0], last = rects[rects.length - 1];
  return { x0: first.left, y0: first.top + first.height / 2, x1: last.right, y1: last.top + last.height / 2,
           box: { l: Math.min(...rects.map(x => x.left)), t: Math.min(...rects.map(x => x.top)),
                  r: Math.max(...rects.map(x => x.right)), b: Math.max(...rects.map(x => x.bottom)) },
           lines: new Set(rects.map(x => Math.round((x.top + x.bottom) / 6))).size };
}
"""

MARK_BOXES = """
() => [...document.querySelector('paper-reader').shadowRoot.querySelectorAll('.mark')].map(m => {
  const r = m.getBoundingClientRect();
  return { l: r.left, t: r.top, r: r.right, b: r.bottom, approx: m.classList.contains('approx') };
})
"""


def overlap(a, b):
    """Fraction of box a covered by box b."""
    w = max(0, min(a["r"], b["r"]) - max(a["l"], b["l"]))
    h = max(0, min(a["b"], b["b"]) - max(a["t"], b["t"]))
    area = (a["r"] - a["l"]) * (a["b"] - a["t"])
    return (w * h / area) if area else 0


def drag_select(page, page_no, phrase, nth=0):
    boxes = page.evaluate(PHRASE_BOXES, [page_no, phrase, nth])
    assert boxes, f"phrase not found on page {page_no}: {phrase}"
    page.mouse.move(boxes["x0"] + 1, boxes["y0"])
    page.mouse.down()
    page.mouse.move(boxes["x1"] - 1, boxes["y1"], steps=12)
    page.mouse.up()
    return boxes


def main():
    if not FIXTURE.exists():
        subprocess.run([sys.executable, str(ROOT / "e2e" / "make_fixture.py")], check=True)
    OUT.mkdir(parents=True, exist_ok=True)
    lib = tempfile.mkdtemp(prefix="paper-reader-e2e-")
    env = {**os.environ, "PAPER_READER_PROVIDER": "mock", "PAPER_READER_LIBRARY": lib, "PORT": str(PORT)}
    server = subprocess.Popen(["node", "packages/server/dist/cli.js", "serve"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    try:
        wait_for(lambda: _health(), timeout=10)
        req = urllib.request.Request(f"{BASE}/api/papers", data=FIXTURE.read_bytes(), method="POST", headers={"X-Filename": "two-column.pdf"})
        meta = json.loads(urllib.request.urlopen(req).read())
        check(meta["slug"] == "two-column", "PDF added to the library as 'two-column'")

        with sync_playwright() as pw:
            chrome = os.environ.get("CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
            browser = pw.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            page = browser.new_page(viewport={"width": 1400, "height": 950})
            errors = []
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: errors.append(str(e)))

            def open_reader():
                page.goto(f"{BASE}/?paper=two-column&mode=ask")
                page.wait_for_selector("paper-reader .page[data-page='1'] .textLayer span", timeout=15000)
                time.sleep(0.3)

            print("open")
            open_reader()
            check(page.locator("paper-reader .page").count() >= 2, "pages rendered")

            print("highlight")
            phrase = "head-level patching underestimates"
            drag_select(page, 1, phrase)
            page.wait_for_selector("paper-reader .popover", timeout=5000)
            check(True, "popover opened after a mouse selection inside the shadow root")
            page.locator("paper-reader .popover .chip.primary").click()
            doc = wait_for(lambda: (d := annotations(lib)) and d["annotations"] and d, timeout=5)
            check(bool(doc), "annotations.json written")
            if doc:
                a = doc["annotations"][0]
                sels = {s["type"]: s for s in a["target"]["selector"]}
                check(" ".join(sels["TextQuoteSelector"]["exact"].split()) == phrase, f"saved quote is the selection ({sels['TextQuoteSelector']['exact']!r})")
                check(a["target"]["page"] == 1 and len(sels["PageRectSelector"]["rects"]) >= 1, "saved page and rectangles")

            def aligned(label, nth=0):
                # every highlight box should sit on the phrase's text, and together cover its lines
                info = page.evaluate(PHRASE_BOXES, [1, phrase, nth])
                marks = [m for m in page.evaluate(MARK_BOXES) if not m["approx"]]
                inside = all(overlap(m, info["box"]) > 0.9 for m in marks)
                check(inside and len(marks) == info["lines"], f"{label}: {len(marks)} highlight box(es) on the text's {info['lines']} line(s)")

            aligned("after highlighting")

            print("reload")
            open_reader()
            wait_for(lambda: page.evaluate(MARK_BOXES), timeout=5)
            aligned("after reload")
            check(page.locator("paper-reader .note").count() == 1, "note listed in the rail after reload")

            print("zoom")
            for _ in range(2):
                page.locator("paper-reader [aria-label='Zoom in']").click()
            time.sleep(1.2)
            aligned("after zooming in twice")

            print("ask")
            drag_select(page, 1, "We patch the residual stream again")
            page.wait_for_selector("paper-reader .popover", timeout=5000)
            page.locator("paper-reader .popover .chip", has_text="Explain").click()
            page.wait_for_function(
                "() => [...document.querySelector('paper-reader').shadowRoot.querySelectorAll('.answer')].some(a => a.textContent.includes('mock answer') && !a.classList.contains('pending'))",
                timeout=10000,
            )
            check(True, "streamed answer shown in the rail")
            doc = wait_for(lambda: (d := annotations(lib)) and any(any(b["purpose"] == "replying" for b in x["body"]) for x in d["annotations"]) and d, timeout=5)
            q = next((x for x in (doc or {}).get("annotations", []) if x["motivation"] == "questioning"), None)
            check(bool(q) and q["body"][0]["value"] == "Explain" and q["body"][-1]["creator"]["name"] == "mock", "question and answer saved")

            print("note")
            ta = page.locator("paper-reader .note textarea").first
            ta.click()
            ta.fill("Check App. C for per-layer numbers")
            doc = wait_for(lambda: (d := annotations(lib)) and any(any(b["purpose"] == "commenting" for b in x["body"]) for x in d["annotations"]) and d, timeout=5)
            check(bool(doc), "typed note saved")

            print("delete")
            before = len(annotations(lib)["annotations"])
            page.locator("paper-reader .note").last.get_by_role("button", name="Delete this note").click()
            wait_for(lambda: len(annotations(lib)["annotations"]) == before - 1, timeout=5)
            check(len(annotations(lib)["annotations"]) == before - 1, "deleting a note removes it from the file")

            page.screenshot(path=str(OUT / "reader.png"))
            real_errors = [e for e in errors if "favicon" not in e]
            check(not real_errors, "no console errors" + (f": {real_errors[:3]}" if real_errors else ""))
            browser.close()
    finally:
        server.terminate()
        try:
            out, _ = server.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            out = ""
        shutil.rmtree(lib, ignore_errors=True)
        if failures:
            print("\nserver log:\n" + (out or ""))

    print(f"\n{'FAILED' if failures else 'PASSED'}: {len(failures)} failure(s)")
    sys.exit(1 if failures else 0)


def _health():
    try:
        return urllib.request.urlopen(f"{BASE}/api/health", timeout=1).status == 200
    except Exception:
        return False


if __name__ == "__main__":
    main()
