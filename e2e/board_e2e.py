"""End-to-end check of Board mode in a real browser.

Starts the built server with mock answers and a throwaway library, adds the fixture PDF, then in
headless Chrome: checks the pages appear on the board, draws a box over the figure, asks about it,
checks the answer card and the annotation, reloads, and checks everything came back.

    npm run build && python3 e2e/board_e2e.py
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
PORT = 4398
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


def read_json(path):
    return json.loads(path.read_text()) if path.exists() else None


API = "document.querySelector('paper-reader').boardApi"

SCENE = f"""() => {{
  const api = {API};
  if (!api) return null;
  const els = api.getSceneElements();
  const files = api.getFiles();
  const pd = e => (e.customData && e.customData.paperReader) || null;
  return {{
    pages: els.filter(e => pd(e) && pd(e).kind === 'page').map(e => ({{ page: pd(e).page, locked: e.locked, loaded: !!files[e.fileId], x: e.x, y: e.y, w: e.width, h: e.height }})),
    rects: els.filter(e => e.type === 'rectangle' && !pd(e)).length,
    answers: els.filter(e => pd(e) && pd(e).kind === 'answer').map(e => {{
      const card = document.querySelector('paper-reader').shadowRoot.querySelector(`.card[data-element-id="${{e.id}}"]`);
      return {{ text: card ? card.innerText : '', question: card && card.querySelector('.card-answer strong') ? card.querySelector('.card-answer strong').innerText : '', h: e.height, domH: card ? card.offsetHeight : 0, annotationId: pd(e).annotationId || null }};
    }}),
    arrows: els.filter(e => e.type === 'arrow').length,
  }};
}}"""


PAGES_LOADED = f"""() => {{
  const api = {API};
  if (!api) return false;
  const files = api.getFiles();
  const pages = api.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'page');
  return pages.length > 0 && pages.every(p => !!files[p.fileId]);
}}"""


# Finds a phrase in a board page's text layer (allowing line breaks) and returns its screen boxes.
PHRASE = """
([pageNo, phrase, column]) => {
  const root = document.querySelector('paper-reader').shadowRoot;
  const layer = root.querySelector(`.text-overlay .page-text[data-page="${pageNo}"] .textLayer`);
  if (!layer || !layer.querySelector('span')) return null;
  const segs = []; let text = '';
  const walk = (n) => {
    if (n.nodeType === 3) { segs.push({ node: n, pos: text.length }); text += n.data; return; }
    if (n.nodeType === 1 && n.tagName === 'BR') { text += '\\n'; return; }
    for (let c = n.firstChild; c; c = c.nextSibling) walk(c);
  };
  walk(layer);
  const re = new RegExp(phrase.split(' ').map(w => w.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')).join('\\\\s+'), 'g');
  const at = (off) => { const s = segs.filter(s => s.pos <= off).pop(); return [s.node, Math.min(off - s.pos, s.node.data.length)]; };
  // the first match, or with column 'right' the first one wholly in the page's right half
  const pageBox = layer.getBoundingClientRect();
  const mid = pageBox.left + pageBox.width / 2;
  let rects = null;
  for (let m; (m = re.exec(text)); ) {
    const r = document.createRange();
    r.setStart(...at(m.index)); r.setEnd(...at(m.index + m[0].length));
    const rs = [...r.getClientRects()].filter(x => x.width > 1);
    if (!rs.length) continue;
    if (column === 'right' && Math.min(...rs.map(x => x.left)) < mid) continue;
    rects = rs;
    break;
  }
  if (!rects) return null;
  const lines = [];
  for (const x of rects) { if (!lines.some(l => Math.abs((l.top + l.bottom) / 2 - (x.top + x.bottom) / 2) < 3)) lines.push(x); }
  const first = rects[0], last = rects[rects.length - 1];
  return { x0: first.left, y0: first.top + first.height / 2, x1: last.right, y1: last.top + last.height / 2,
           box: { l: Math.min(...rects.map(x => x.left)), t: Math.min(...rects.map(x => x.top)), r: Math.max(...rects.map(x => x.right)), b: Math.max(...rects.map(x => x.bottom)) },
           lines: lines.length };
}
"""

HIGHLIGHTS = f"""() => {{
  const api = {API}; const s = api.getAppState(); const z = s.zoom.value;
  return api.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight')
    .map(e => ({{ l: (e.x + s.scrollX) * z + s.offsetLeft, t: (e.y + s.scrollY) * z + s.offsetTop, r: (e.x + e.width + s.scrollX) * z + s.offsetLeft, b: (e.y + e.height + s.scrollY) * z + s.offsetTop, group: e.groupIds[0], ann: e.customData.paperReader.annotationId }}));
}}"""



CARDS = f"""() => {{
  const api = {API};
  const root = document.querySelector('paper-reader').shadowRoot;
  const els = api.getSceneElements();
  const pd = e => (e.customData && e.customData.paperReader) || null;
  return els.filter(e => pd(e) && (pd(e).kind === 'clip' || pd(e).kind === 'answer')).map(e => {{
    const card = root.querySelector(`.card[data-element-id="${{e.id}}"]`);
    const ta = card && card.querySelector('textarea');
    const arrow = els.find(a => a.type === 'arrow' && a.endBinding && a.endBinding.elementId === e.id);
    return {{ id: e.id, kind: pd(e).kind, ann: pd(e).annotationId || null, x: e.x, y: e.y, h: e.height, bg: e.backgroundColor,
      dom: !!card, domH: card ? card.offsetHeight : 0, quote: card && card.querySelector('.card-quote') ? card.querySelector('.card-quote').innerText : '',
      note: ta ? ta.value : '', focused: !!ta && root.activeElement === ta, arrow: !!arrow }};
  }});
}}"""

def card_of(page, ann_id):
    return next((c for c in page.evaluate(CARDS) if c["ann"] == ann_id), None)

def overlap(a, b):
    """Fraction of box a covered by box b."""
    w = max(0, min(a["r"], b["r"]) - max(a["l"], b["l"]))
    h = max(0, min(a["b"], b["b"]) - max(a["t"], b["t"]))
    area = (a["r"] - a["l"]) * (a["b"] - a["t"])
    return (w * h / area) if area else 0


def drag_select(page, page_no, phrase, column=None):
    b = page.evaluate(PHRASE, [page_no, phrase, column])
    assert b, f"phrase not on page {page_no}: {phrase}"
    # keep the words clear of Excalidraw's floating toolbar (top) and zoom bar (bottom)
    vh = page.viewport_size["height"]
    if b["box"]["t"] < 230 or b["box"]["b"] > vh - 120:
        page.mouse.move(600, vh / 2)
        page.mouse.wheel(0, b["box"]["t"] - 400)
        time.sleep(0.5)
        b = page.evaluate(PHRASE, [page_no, phrase, column])
    page.mouse.move(b["x0"] + 1, b["y0"])
    page.mouse.down()
    page.mouse.move(b["x1"] - 1, b["y1"], steps=12)
    page.mouse.up()
    return b


def to_screen(page, sx, sy):
    """Scene coordinates -> page coordinates, using Excalidraw's own scroll and zoom."""
    st = page.evaluate(f"() => {{ const s = {API}.getAppState(); return {{ x: s.scrollX, y: s.scrollY, z: s.zoom.value, l: s.offsetLeft, t: s.offsetTop }}; }}")
    return (sx + st["x"]) * st["z"] + st["l"], (sy + st["y"]) * st["z"] + st["t"]


def main():
    if not FIXTURE.exists():
        subprocess.run([sys.executable, str(ROOT / "e2e" / "make_fixture.py")], check=True)
    OUT.mkdir(parents=True, exist_ok=True)
    lib = Path(tempfile.mkdtemp(prefix="paper-reader-board-"))
    env = {**os.environ, "PAPER_READER_PROVIDER": "mock", "PAPER_READER_LIBRARY": str(lib), "PORT": str(PORT)}
    server = subprocess.Popen(["node", "packages/server/dist/cli.js", "serve"], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    out = ""
    try:
        wait_for(_health, timeout=10)
        req = urllib.request.Request(f"{BASE}/api/papers", data=FIXTURE.read_bytes(), method="POST", headers={"X-Filename": "two-column.pdf"})
        urllib.request.urlopen(req).read()
        board_file = lib / "two-column" / "board.excalidraw"
        ann_file = lib / "two-column" / "annotations.json"

        with sync_playwright() as pw:
            chrome = os.environ.get("CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
            browser = pw.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            page = browser.new_page(viewport={"width": 1400, "height": 900})
            page.context.grant_permissions(["clipboard-read", "clipboard-write"])
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            # "unload is not allowed": a Chrome notice about Excalidraw's own unload listener, harmless
            page.on("console", lambda m: errors.append(m.text) if m.type == "error" and "favicon" not in m.text and "unload is not allowed" not in m.text else None)

            def open_board():
                page.goto(f"{BASE}/?paper=two-column")
                page.wait_for_function(f"() => {API} && {API}.getSceneElements().length > 0", timeout=30000)
                page.wait_for_function(PAGES_LOADED, timeout=30000)
                time.sleep(0.5)
                return page.evaluate(SCENE)

            print("open")
            s = open_board()
            check(len(s["pages"]) == 2 and all(p["locked"] and p["loaded"] for p in s["pages"]), f"both pages on the board, locked, pictures rendered ({s['pages']})")
            check(s["pages"][0]["w"] == 816 and s["pages"][0]["h"] == 1056, "a Letter page is 816 x 1056 units (100% zoom = real size)")
            check(page.locator("paper-reader .seg button.on").inner_text() == "Text", "Text selection is on by default")
            page.wait_for_function("() => !!document.querySelector('paper-reader').shadowRoot.querySelector('.text-overlay .page-text[data-page=\\'1\\'] .textLayer span')", timeout=10000)

            print("rename the paper")
            name = page.locator("paper-reader .board-bar .title-input")
            check(name.input_value() == "A Two-Column Test Paper", f"the paper's name (read from the PDF) is in an editable box ({name.input_value()!r})")
            name.click()
            page.keyboard.type("Circuit Discovery Notes")
            page.keyboard.press("Enter")
            meta = wait_for(lambda: (m := read_json(lib / "two-column" / "meta.json")) and m["title"] == "Circuit Discovery Notes" and m, timeout=5)
            check(bool(meta), "Enter saves the new name in meta.json")
            check(bool(wait_for(lambda: page.locator("#crumb").inner_text() == "/ Circuit Discovery Notes" and page.title().startswith("Circuit Discovery Notes"), timeout=5)), "the page header and tab title follow")
            name.click()
            page.keyboard.type("oops")
            page.keyboard.press("Escape")
            time.sleep(0.3)
            check(name.input_value() == "Circuit Discovery Notes" and read_json(lib / "two-column" / "meta.json")["title"] == "Circuit Discovery Notes", "Escape keeps the name")
            tool = page.evaluate(f"() => {API}.getAppState().activeTool.type")
            check(tool == "selection", f"typing a name does not trigger drawing shortcuts ({tool})")

            print("select words: highlight")
            phrase = "head-level patching underestimates"
            drag_select(page, 1, phrase)
            page.wait_for_selector("paper-reader .ask-panel", timeout=5000)
            head = page.locator("paper-reader .ask-head strong").inner_text()
            check("head-level patching" in head, f"menu opens at the selected words ({head!r})")
            page.locator("paper-reader .ask-panel .chip.primary", has_text="Highlight").click()
            page.wait_for_function(f"() => {API}.getSceneElements().some(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight')", timeout=5000)
            hl = page.evaluate(HIGHLIGHTS)
            text_box = page.evaluate(PHRASE, [1, phrase, None])
            check(len(hl) == text_box["lines"] and len({h["group"] for h in hl}) == 1, f"one highlight box per line, grouped ({len(hl)} for {text_box['lines']} lines)")
            check(all(overlap(h, text_box["box"]) > 0.85 for h in hl), "highlight boxes sit on the selected words")
            doc = wait_for(lambda: (d := read_json(ann_file)) and d["annotations"] and d, timeout=5)
            a0 = (doc or {}).get("annotations", [{}])[0]
            q0 = next((x for x in a0.get("target", {}).get("selector", []) if x["type"] == "TextQuoteSelector"), {})
            check(a0.get("motivation") == "highlighting" and " ".join(q0.get("exact", "").split()) == phrase, "saved as a highlight annotation with the exact quote")
            check(hl[0]["ann"] == a0.get("id"), "highlight boxes are linked to the annotation")

            print("the highlight's card")
            c = wait_for(lambda: (x := card_of(page, a0.get("id"))) and x["dom"] and x, timeout=5)
            check(bool(c) and c["kind"] == "clip", "highlighting adds a card beside the page")
            check(bool(c) and "head-level patching" in " ".join(c["quote"].split()), f"the card shows the quote ({c and c['quote'][:50]!r})")
            hl0 = page.evaluate(f"(id) => {{ const els = {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight' && e.customData.paperReader.annotationId === id); return Math.max(...els.map(e => e.x + e.width)); }}", a0.get("id"))
            want_left = hl0 <= 816 * 0.55
            check(bool(c) and ((c["x"] + 300 < 0) if want_left else (c["x"] > 816)), f"the card is beside the page on the side of the words' column ({'left' if want_left else 'right'}; card x {c and round(c['x'])})")
            check(bool(c) and c["arrow"], "an arrow joins the words to the card")
            check(bool(c) and c["focused"], "the cursor is in the card's note, ready to type")
            check(page.locator("paper-reader .notes-rail").count() == 0, "no side panel opens")
            page.keyboard.type("Key claim: check whether Fig. 5 covers all layers")
            doc = wait_for(lambda: (d := read_json(ann_file)) and any(b["purpose"] == "commenting" and b["value"].startswith("Key claim") for x in d["annotations"] for b in x["body"]) and d, timeout=5)
            check(bool(doc), "typing on the card saves the note with the highlight")
            tool = page.evaluate(f"() => {API}.getAppState().activeTool.type")
            check(tool == "selection", f"typing in a note does not trigger drawing shortcuts ({tool})")
            ta = page.locator(f"paper-reader .card[data-annotation-id='{a0.get('id')}'] textarea")
            ta.fill("Key claim (edited)")
            page.locator("paper-reader .board-bar .title").click()  # leave the box: the note is saved
            doc = wait_for(lambda: (d := read_json(ann_file)) and any(b["value"] == "Key claim (edited)" for x in d["annotations"] for b in x["body"]) and d, timeout=5)
            check(bool(doc), "editing the note on the card saves it")
            time.sleep(0.5)
            c = card_of(page, a0.get("id"))
            check(abs(c["h"] - c["domH"]) <= 2, f"the card's rectangle fits the card ({c['h']:.0f} vs {c['domH']})")
            # the app page declares Source Serif too (for its own titles); the reader's copy is the one in use here
            fonts = page.evaluate("async () => { await document.fonts.ready; const st = (n) => [...document.fonts].filter(f => f.family.replace(/\"/g, '') === n).map(f => f.status); return [st('Caveat'), st('Source Serif 4')]; }")
            check("loaded" in fonts[0] and "loaded" in fonts[1], f"the card fonts load from the reader itself ({fonts})")
            page.screenshot(path=str(OUT / "board-card.png"))

            print("select words: note")
            drag_select(page, 1, "measure how much of the clean prediction returns", column="right")
            page.wait_for_selector("paper-reader .ask-panel textarea", timeout=5000)
            page.locator("paper-reader .ask-panel textarea").fill("Compare with App. C numbers")
            page.screenshot(path=str(OUT / "board-select.png"))
            page.locator("paper-reader .ask-panel .note-row button").click()
            cards = wait_for(lambda: (c := [x for x in page.evaluate(CARDS) if x["kind"] == "clip"]) and len(c) == 2 and c, timeout=5)
            check(any(c["note"] == "Compare with App. C numbers" for c in (cards or [])), "a note from the menu becomes a card with the note on it")
            long = next((c for c in (cards or []) if c["note"] == "Compare with App. C numbers"), {})
            check(long.get("quote") == "“measure how much of the …”", f"a long quote shows as its first words ({long.get('quote')!r})")
            full = page.locator(f"paper-reader .card[data-element-id='{long.get('id')}'] .card-quote").get_attribute("title")
            check(full == "measure how much of the clean prediction returns", "with the whole quote on hover")
            doc = wait_for(lambda: (d := read_json(ann_file)) and any(x["motivation"] == "commenting" for x in d["annotations"]) and d, timeout=5)
            check(bool(doc), "note saved as an annotation")
            note_ann = next(x for x in doc["annotations"] if x["motivation"] == "commenting")

            print("select words: a colour, with a note")
            drag_select(page, 1, "corrupted prompt that differs only")
            page.wait_for_selector("paper-reader .ask-panel", timeout=5000)
            menu = page.locator("paper-reader .ask-panel")
            check(menu.locator(".chip").count() == 1 and menu.locator(".swatch").count() == 3 and menu.locator("textarea").count() == 1, "the menu for words has just Highlight, three colours and a note")
            check(menu.locator("form.ask, .models, input").count() == 0 and "Explain" not in menu.inner_text(), "and no questions or models")
            menu.locator("textarea").fill("Is this the IOI setup?")
            menu.locator(".swatch.green").click()
            green = wait_for(lambda: (d := read_json(ann_file)) and next((x for x in d["annotations"] if x.get("color") == "green"), None), timeout=5)
            check(bool(green) and any(b["purpose"] == "commenting" and b["value"] == "Is this the IOI setup?" for b in green["body"]), "a note typed before picking a colour is saved with that highlight")
            c = wait_for(lambda: (x := card_of(page, green["id"])) and x["dom"] and x, timeout=5) if green else None
            check(bool(c) and c["note"] == "Is this the IOI setup?", "and shown on its card")
            time.sleep(0.5)

            sides = page.evaluate(f"""() => {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && ['clip', 'answer'].includes(e.customData.paperReader.kind)).map(card => {{
              const id = card.customData.paperReader.annotationId;
              const marks = {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight' && e.customData.paperReader.annotationId === id);
              const arrow = {API}.getSceneElements().find(a => a.type === 'arrow' && a.endBinding && a.endBinding.elementId === card.id);
              const end = arrow ? arrow.x + arrow.points[arrow.points.length - 1][0] : null;
              return {{ wordsRight: Math.max(...marks.map(e => e.x + e.width)), cardX: card.x, cardRight: card.x + card.width, arrowStart: arrow ? arrow.x : null, arrowEnd: end }};
            }})""")
            left_ok = [x for x in sides if x["wordsRight"] <= 816 * 0.55 and x["cardRight"] < 0 and x["arrowStart"] < 0 and abs(x["arrowEnd"] - x["cardRight"]) < 20]
            right_ok = [x for x in sides if x["wordsRight"] > 816 * 0.55 and x["cardX"] > 816 and x["arrowStart"] > 816 and abs(x["arrowEnd"] - x["cardX"]) < 20]
            check(len(left_ok) + len(right_ok) == len(sides) and left_ok and right_ok, f"left-column words get a card on the left, the others on the right, each arrow from the page's edge into the card's near side ({len(left_ok)} left, {len(right_ok)} right of {len(sides)})")
            page.screenshot(path=str(OUT / "board-sides.png"))

            print("click a highlight")
            page.locator("paper-reader .board-bar .title").click()
            hl = [h for h in page.evaluate(HIGHLIGHTS) if h["ann"] == a0.get("id")]
            page.mouse.click((hl[0]["l"] + hl[0]["r"]) / 2, (hl[0]["t"] + hl[0]["b"]) / 2)
            time.sleep(0.4)
            check(card_of(page, a0.get("id"))["focused"], "clicking a highlight on the page puts the cursor in its card's note")

            print("delete with the card's button")
            page.locator("paper-reader .board-bar .title").click()
            card = page.locator(f"paper-reader .card[data-annotation-id='{note_ann['id']}']")
            # bring the card into view (it sits beside the right column, further down)
            page.evaluate(f"(id) => {{ const api = {API}; api.scrollToContent(api.getSceneElements().filter(e => e.id === id), {{ fitToContent: false }}); }}", card.get_attribute("data-element-id"))
            time.sleep(0.4)
            btn = card.locator(".card-delete")
            check(float(btn.evaluate("b => getComputedStyle(b).opacity")) == 0, "the delete button is hidden until the card is hovered")
            bb = card.bounding_box()
            page.mouse.move(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] - 12)
            time.sleep(0.3)
            check("show-delete" in (card.get_attribute("class") or ""), "hovering the card shows its delete button")
            page.screenshot(path=str(OUT / "board-card-hover.png"))
            btn.click()
            doc = wait_for(lambda: (d := read_json(ann_file)) and all(x["id"] != note_ann["id"] for x in d["annotations"]) and d, timeout=5)
            check(bool(doc), "deleted from annotations.json")
            left = page.evaluate(f"(id) => {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.annotationId === id).length", note_ann["id"])
            check(left == 0, "its highlight, card and arrow are gone from the board")

            print("undo, then the Delete key")
            active = page.evaluate("() => { const a = document.querySelector('paper-reader').shadowRoot.activeElement; return a ? a.className : ''; }")
            check("excalidraw-container" in active, f"after deleting, the keyboard is with the board ({active!r})")
            page.keyboard.press("Control+z")
            doc = wait_for(lambda: (d := read_json(ann_file)) and any(x["id"] == note_ann["id"] for x in d["annotations"]) and d, timeout=5)
            check(bool(doc), "undo brings the note back to annotations.json")
            c = wait_for(lambda: (x := card_of(page, note_ann["id"])) and x["dom"] and x, timeout=5)
            check(bool(c) and c["note"] == "Compare with App. C numbers", "and its card is back on the board")
            back = page.evaluate(f"(id) => {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight' && e.customData.paperReader.annotationId === id).length", note_ann["id"])
            check(back > 0, "with its highlight")
            bb = page.locator(f"paper-reader .card[data-annotation-id='{note_ann['id']}']").bounding_box()
            page.mouse.click(bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] - 10)
            time.sleep(0.2)
            page.keyboard.press("Delete")
            doc = wait_for(lambda: (d := read_json(ann_file)) and all(x["id"] != note_ann["id"] for x in d["annotations"]) and d, timeout=5)
            check(bool(doc), "the Delete key on a selected card deletes the note too")
            time.sleep(0.3)
            left = page.evaluate(f"(id) => {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.annotationId === id).length", note_ann["id"])
            check(left == 0, "with its highlight and arrow")
            page.keyboard.press("Escape")

            print("scroll over a page")
            page.evaluate(f"(id) => {{ const api = {API}; api.scrollToContent(api.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'highlight' && e.customData.paperReader.annotationId === id), {{ fitToContent: false }}); }}", a0.get("id"))
            time.sleep(0.4)
            before = page.evaluate(f"() => {API}.getAppState().scrollY")
            b = page.evaluate(PHRASE, [1, phrase, None])
            page.mouse.move(b["x0"], b["y0"])
            page.mouse.wheel(0, 240)
            time.sleep(0.5)
            after = page.evaluate(f"() => {API}.getAppState().scrollY")
            check(after != before, f"scrolling over a page still moves the board ({before:.0f} -> {after:.0f})")
            hl = [h for h in page.evaluate(HIGHLIGHTS) if h["ann"] == a0.get("id")]
            text_box = page.evaluate(PHRASE, [1, phrase, None])
            check(all(overlap(h, text_box["box"]) > 0.85 for h in hl), "text stays aligned with the page after scrolling")

            print("switch to Shapes")
            page.locator("paper-reader .seg button", has_text="Shapes").click()
            check(page.locator("paper-reader .ask-btn").is_disabled(), "Shapes mode shows Ask about selection, disabled with nothing selected")

            print("draw a box over the figure")
            page.evaluate(f"() => {{ const api = {API}; const p = api.getSceneElements().find(e => e.customData && e.customData.paperReader && e.customData.paperReader.page === 1); api.scrollToContent(p, {{ fitToContent: true }}); }}")
            time.sleep(0.5)
            page.locator("paper-reader label:has([data-testid='toolbar-rectangle'])").click()
            x0, y0 = to_screen(page, 60, 330)
            x1, y1 = to_screen(page, 400, 560)
            page.mouse.move(x0, y0)
            page.mouse.down()
            page.mouse.move(x1, y1, steps=10)
            page.mouse.up()
            s = page.evaluate(SCENE)
            check(s["rects"] == 1, "rectangle drawn over the page (the page itself did not move)")
            check(s["pages"][0]["x"] == 0 and s["pages"][0]["y"] == 0, "page stayed in place")
            board = wait_for(lambda: read_json(board_file), timeout=5)
            check(bool(board), "board.excalidraw saved after drawing")
            if board:
                page_files = [k for k in (board.get("files") or {}) if k.startswith("page:")]
                check(not page_files, "page pictures are not stored in the board file")
                check(sum(1 for e in board["elements"] if (e.get("customData") or {}).get("paperReader", {}).get("kind") == "page") == 2, "page elements are stored with their page numbers")

            print("ask about it")
            page.locator("paper-reader .ask-btn").click()
            page.wait_for_selector("paper-reader .ask-panel", timeout=5000)
            head = page.locator("paper-reader .ask-head strong").inner_text()
            check("part of page 1" in head, f"panel says what is being asked about ({head!r})")
            page.locator("paper-reader .ask-panel .chip", has_text="Explain").click()
            page.wait_for_function(f"() => {API}.getSceneElements().filter(e => e.customData && e.customData.paperReader && e.customData.paperReader.kind === 'answer').length === 1", timeout=15000)
            s = page.evaluate(SCENE)
            ans = s["answers"][-1] if s["answers"] else {"text": ""}
            check("the selected region on page 1 with 1 image(s)" in ans["text"], "answer card added, and the request carried a picture of the region")
            check(ans["question"] == "Explain", f"card shows the question ({ans['question']!r})")
            check(s["arrows"] == 3, f"an arrow to each card ({s['arrows']})")
            time.sleep(0.5)
            s = page.evaluate(SCENE)
            ans = s["answers"][-1]
            check(ans["h"] > 120 and abs(ans["h"] - ans["domH"]) <= 2, f"card's rectangle is as tall as its text ({ans['h']:.0f} vs {ans['domH']})")
            doc = wait_for(lambda: (d := read_json(ann_file)) and len([x for x in d["annotations"] if x["motivation"] == "questioning"]) == 1 and d, timeout=5)
            a = [x for x in (doc or {}).get("annotations", []) if x["motivation"] == "questioning"][-1] if doc else {}
            rect = next((sel["rects"][0] for sel in a.get("target", {}).get("selector", []) if sel["type"] == "PageRectSelector"), None)
            check(a.get("motivation") == "questioning" and a.get("target", {}).get("page") == 1, "question saved as an annotation on page 1")
            check(bool(rect) and 0.05 < rect[0] < 0.1 and 0.3 < rect[1] < 0.33 and 0.4 < rect[2] < 0.45, f"annotation records where on the page ({rect})")
            check(ans.get("annotationId") == a.get("id"), "card is linked to its annotation")
            page.screenshot(path=str(OUT / "board.png"))

            print("reload (with the highlight's card in the old sticky-note form)")
            wait_for(lambda: (b := read_json(board_file)) and sum(1 for e in b["elements"] if (e.get("customData") or {}).get("paperReader", {}).get("kind") == "answer") == 1, timeout=6)
            time.sleep(1.5)
            page.goto("about:blank")
            board = read_json(board_file)
            clip = next(e for e in board["elements"] if (e.get("customData") or {}).get("paperReader", {}).get("annotationId") == a0.get("id") and e["customData"]["paperReader"]["kind"] == "clip")
            clip.update({"backgroundColor": "#fff3bf", "strokeColor": "#f08c00", "width": 320, "boundElements": (clip.get("boundElements") or []) + [{"type": "text", "id": "old-text-1"}]})
            clip["customData"]["paperReader"]["kind"] = "note"
            board["elements"].append({"id": "old-text-1", "type": "text", "x": clip["x"] + 5, "y": clip["y"] + 5, "width": 200, "height": 20, "angle": 0, "strokeColor": "#1e1e1e",
                "backgroundColor": "transparent", "fillStyle": "solid", "strokeWidth": 1, "strokeStyle": "solid", "roughness": 1, "opacity": 100, "groupIds": [], "frameId": None,
                "roundness": None, "seed": 1, "version": 1, "versionNonce": 1, "isDeleted": False, "boundElements": None, "updated": 1, "link": None, "locked": False,
                "fontSize": 16, "fontFamily": 2, "text": "Key claim (edited)", "originalText": "Key claim (edited)", "textAlign": "left", "verticalAlign": "top",
                "containerId": clip["id"], "autoResize": True, "lineHeight": 1.25})
            Path(board_file).write_text(json.dumps(board))
            s = open_board()
            time.sleep(0.5)
            check(len(s["answers"]) == 1 and s["arrows"] == 3, "cards and arrows are back after reload")
            check(len(page.evaluate(HIGHLIGHTS)) >= 2, "highlights are back after reload")
            c = card_of(page, a0.get("id"))
            check(bool(c) and c["kind"] == "clip" and c["bg"] == "#ffffff" and c["note"] == "Key claim (edited)", f"an old sticky note card becomes a clip card with its note ({c and (c['kind'], c['bg'], c['note'])})")
            check(page.evaluate(f"() => !{API}.getSceneElements().some(e => e.type === 'text' && e.id === 'old-text-1')"), "and the text Excalidraw drew in it is gone")
            check(page.locator("paper-reader .notes-rail").count() == 0, "the Notes list is closed by default")
            check(page.locator("paper-reader .board-bar .title-input").input_value() == "Circuit Discovery Notes", "the new name is kept after reload")
            check(read_json(ann_file)["paper"]["title"] == "Circuit Discovery Notes", "and annotations.json has it too")
            page.locator("paper-reader .notes-btn").click()
            check(page.locator("paper-reader .notes-rail .note").count() == 3, "the Notes list has the highlight, the green note and the region question")
            check(all(p["loaded"] for p in s["pages"]), "page pictures re-rendered from the PDF")

            print("keyboard")
            box = page.locator("paper-reader canvas.interactive").bounding_box()
            page.mouse.click(box["x"] + box["width"] - 200, box["y"] + box["height"] - 150)
            page.keyboard.press("o")
            tool = page.evaluate(f"() => {API}.getAppState().activeTool.type")
            check(tool == "ellipse", f"tool shortcuts work inside the element ({tool})")
            page.keyboard.press("Escape")
            page.screenshot(path=str(OUT / "board-reloaded.png"))

            print("copy and paste on the board")
            page.evaluate(f"() => {API}.updateScene({{ appState: {{ scrollX: 4000, scrollY: 0 }} }})")  # an empty part of the board
            time.sleep(0.3)
            texts = f"(t) => {API}.getSceneElements().filter(e => e.type === 'text' && e.originalText === t).length"
            page.keyboard.press("t")
            page.mouse.click(box["x"] + 500, box["y"] + 400)
            time.sleep(0.2)
            page.keyboard.type("Input-dependent Steering")
            page.keyboard.press("Escape")
            time.sleep(0.3)
            check(page.evaluate(texts, "Input-dependent Steering") == 1, "a text box typed on the board")
            sel = page.evaluate(f"() => Object.keys({API}.getAppState().selectedElementIds).length")
            if not sel:  # select it, as a person would, by clicking it
                page.keyboard.press("v")
                page.mouse.click(box["x"] + 520, box["y"] + 410)
            page.keyboard.press("Control+c")
            page.mouse.move(box["x"] + 600, box["y"] + 600)
            page.keyboard.press("Control+v")
            time.sleep(0.5)
            n = page.evaluate(texts, "Input-dependent Steering")
            check(n == 2, f"Ctrl+C, Ctrl+V copies it ({n} on the board)")
            page.keyboard.press("Control+x")
            time.sleep(0.3)
            n2 = page.evaluate(texts, "Input-dependent Steering")
            check(n2 == n - 1, f"Ctrl+X cuts the pasted copy ({n2} left)")
            page.mouse.move(box["x"] + 300, box["y"] + 650)
            page.keyboard.press("Control+v")
            time.sleep(0.5)
            check(page.evaluate(texts, "Input-dependent Steering") == n2 + 1, "and it pastes back")
            name = page.locator("paper-reader .board-bar .title-input")
            name.click()
            page.keyboard.press("Control+a")
            page.keyboard.press("Control+c")
            page.keyboard.press("End")
            page.keyboard.press("Control+v")
            check(name.input_value() == "Circuit Discovery NotesCircuit Discovery Notes" and page.evaluate(texts, "Input-dependent Steering") == n2 + 1, f"in a text field, copy and paste stay ordinary text ({name.input_value()!r})")
            page.keyboard.press("Escape")

            check(not errors, "no page errors" + (f": {errors[:3]}" if errors else ""))
            browser.close()
    finally:
        server.terminate()
        try:
            out, _ = server.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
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
