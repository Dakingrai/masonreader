"""Runs the checks for ADR 0003 against the Excalidraw-in-Shadow-DOM spike.

    npm run build -w @paper-reader/spike-excalidraw-shadow && python3 e2e/excalidraw_spike.py
"""
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SPIKE = ROOT / "apps" / "spikes" / "excalidraw-shadow"
OUT = ROOT / "e2e" / "out"
URL = "http://127.0.0.1:5175/"
results = []


def check(name, fn):
    try:
        ok, note = fn()
    except Exception as e:  # report every check, even when one throws
        ok, note = False, f"error: {e}"
    results.append((name, ok, note))
    print(("  ok   " if ok else "  FAIL ") + f"{name}: {note}")


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    preview = subprocess.Popen(["npx", "vite", "preview", "--port", "5175", "--host", "127.0.0.1", "--strictPort"], cwd=SPIKE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                urllib.request.urlopen(URL, timeout=1)
                break
            except Exception:
                time.sleep(0.2)
        with sync_playwright() as pw:
            chrome = os.environ.get("CHROME") or shutil.which("google-chrome") or shutil.which("chromium")
            browser = pw.chromium.launch(**({"executable_path": chrome} if chrome else {}))
            page = browser.new_page(viewport={"width": 1000, "height": 950})
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL)
            page.wait_for_function("() => window.spike && window.spike.api", timeout=20000)
            page.wait_for_selector("draw-spike .excalidraw .App-toolbar", timeout=10000)
            time.sleep(0.5)

            sr = "document.querySelector('draw-spike').shadowRoot"
            api = "window.spike.api"

            def styles():
                info = page.evaluate(f"""() => {{
                    const tb = {sr}.querySelector('.App-toolbar');
                    const btn = {sr}.querySelector('[data-testid="toolbar-rectangle"]').closest('label');
                    const r = tb.getBoundingClientRect(), b = btn.getBoundingClientRect();
                    return {{ h: r.height, bw: b.width, primary: getComputedStyle({sr}.querySelector('.excalidraw')).getPropertyValue('--color-primary').trim() }};
                }}""")
                ok = 30 < info["h"] < 80 and 24 < info["bw"] < 60 and bool(info["primary"])
                return ok, f"toolbar {info['h']:.0f}px tall, tool button {info['bw']:.0f}px, --color-primary {info['primary'] or 'missing'}"

            def interactive_canvas_box():
                return page.locator("draw-spike canvas.interactive").bounding_box()

            def pointer():
                page.locator("draw-spike label:has([data-testid='toolbar-rectangle'])").click()
                box = interactive_canvas_box()
                x, y = box["x"] + 420, box["y"] + 300
                page.mouse.move(x, y)
                page.mouse.down()
                page.mouse.move(x + 160, y + 90, steps=8)
                page.mouse.up()
                els = page.evaluate(f"() => {api}.getSceneElements().map(e => e.type)")
                return els == ["rectangle"], f"scene after drag: {els}"

            def keyboard():
                box = interactive_canvas_box()
                page.mouse.click(box["x"] + 700, box["y"] + 600)  # focus the canvas: an empty spot clear of the properties panel
                page.keyboard.press("Escape")
                focus = page.evaluate(f"() => {{ const a = {sr}.activeElement; return a ? (a.tagName + '.' + a.className).slice(0, 60) : null; }}")
                seen = {}
                for key, tool in [("o", "ellipse"), ("a", "arrow"), ("r", "rectangle")]:
                    page.keyboard.press(key)
                    seen[key] = page.evaluate(f"() => {api}.getAppState().activeTool.type")
                page.keyboard.press("Escape")
                ok = seen == {"o": "ellipse", "a": "arrow", "r": "rectangle"}
                return ok, f"shortcut -> active tool: {seen}; focus in shadow root: {focus}"

            def text():
                page.locator("draw-spike label:has([data-testid='toolbar-text'])").click()
                box = interactive_canvas_box()
                page.mouse.click(box["x"] + 200, box["y"] + 560)
                page.wait_for_timeout(300)
                editor_in_shadow = page.evaluate(f"() => !!{sr}.querySelector('textarea.excalidraw-wysiwyg')")
                page.keyboard.type("peak at L6?")
                page.keyboard.press("Escape")
                page.wait_for_timeout(300)
                texts = page.evaluate(f"() => {api}.getSceneElements().filter(e => e.type === 'text').map(e => e.text)")
                return texts == ["peak at L6?"], f"editor inside shadow root: {editor_in_shadow}; text elements: {texts}"

            def popovers():
                box = interactive_canvas_box()
                page.mouse.click(box["x"] + 120, box["y"] + 700)
                page.keyboard.press("Control+a")
                page.wait_for_timeout(200)
                trigger = page.locator("draw-spike .color-picker__button.properties-trigger[aria-label='Stroke']")
                trigger.click()
                page.wait_for_timeout(300)
                where = page.evaluate(f"""() => {{
                    const inShadow = {sr}.querySelector('.color-picker-content, .color-picker-container [role="dialog"], .popover');
                    const inDoc = document.querySelector('.color-picker-content, .color-picker-container [role="dialog"], .popover');
                    const el = inShadow || inDoc;
                    if (!el) return {{ found: false }};
                    const r = el.getBoundingClientRect();
                    const cs = getComputedStyle(el);
                    return {{ found: true, inShadow: !!inShadow, w: r.width, h: r.height, bg: cs.backgroundColor }};
                }}""")
                page.screenshot(path=str(OUT / "excalidraw-spike-popover.png"))
                page.keyboard.press("Escape")
                ok = where.get("found") and where.get("inShadow") and where["w"] > 100 and where["h"] > 60
                return bool(ok), f"colour picker: {where}"

            def overlay():
                page.keyboard.press("Escape")
                bg = page.evaluate(f"() => getComputedStyle({sr}.querySelector('.excalidraw')).backgroundColor")
                static_bg = page.evaluate(f"() => {api}.getAppState().viewBackgroundColor")
                # sample the screenshot where PDF text is, under the scene: it must not be blank
                page.screenshot(path=str(OUT / "excalidraw-spike.png"))
                dark = page.evaluate(f"""() => {{
                    const c = {sr}.querySelector('canvas.pdf'); const ctx = c.getContext('2d');
                    const d = ctx.getImageData(80, 130, 300, 60).data; let n = 0;
                    for (let i = 0; i < d.length; i += 4) if (d[i] < 120) n++;
                    return n;
                }}""")
                return static_bg == "transparent" and bg in ("rgba(0, 0, 0, 0)", "transparent") and dark > 50, f"scene background {static_bg!r}, container {bg}, PDF ink pixels under scene: {dark}"

            check("1 styles", styles)
            check("3a keyboard, before drawing", keyboard)
            check("2 pointer", pointer)
            check("3b keyboard, right after drawing", keyboard)
            check("4 text", text)
            check("5 popovers", popovers)
            check("6 overlay", overlay)
            check("no page errors", lambda: (not errors, "; ".join(errors[:3]) or "none"))
            browser.close()
    finally:
        preview.terminate()
    failed = [r for r in results if not r[1]]
    print(f"\n{'FAILED' if failed else 'PASSED'}: {len(failed)} of {len(results)} checks failed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
