import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(new URL("..", import.meta.url).pathname);

const { outputFiles: editorOut } = await build({
  entryPoints: [path.join(root, "src/ui/md/editor.ts")],
  bundle: true,
  format: "esm",
  write: false,
});
const { bindFieldFocus } = await import(
  "data:text/javascript;base64," + Buffer.from(editorOut[0].text).toString("base64")
);

function makeNode(rect, extras = {}) {
  const listeners = new Map();
  const children = new Set();
  const node = {
    clientLeft: 0,
    clientTop: 0,
    clientWidth: rect.width,
    clientHeight: rect.height,
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
    }),
    addEventListener(type, fn) {
      (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    contains(other) {
      if (other === node) return true;
      for (const child of children) if (child.contains(other)) return true;
      return false;
    },
    appendChild(child) {
      children.add(child);
    },
    ...extras,
  };
  return node;
}

function makeHarness({ docLength = 12, resize = "none", posResult = 12 } = {}) {
  const parent = makeNode({ left: 0, top: 0, width: 300, height: 200 });
  const scrollDOM = makeNode(
    { left: 16, top: 12, width: 268, height: 176 },
    { clientWidth: 256, clientHeight: 176 },
  );
  const contentDOM = makeNode({ left: 16, top: 12, width: 256, height: 176 });
  const line = makeNode({ left: 16, top: 12, width: 256, height: 24 });
  contentDOM.appendChild(line);
  scrollDOM.appendChild(contentDOM);
  parent.appendChild(scrollDOM);

  let anchor = 0,
    head = 0,
    focused = 0,
    disabled = false;
  const dispatches = [];
  const view = {
    contentDOM,
    scrollDOM,
    get hasFocus() {
      return focused > 0;
    },
    state: {
      doc: { length: docLength },
      selection: {
        main: {
          get anchor() {
            return anchor;
          },
          eq: (other) => other.anchor === anchor && other.head === head,
        },
      },
    },
    posAtCoords: () => posResult,
    dispatch({ selection }) {
      anchor = selection.anchor;
      head = selection.head;
      dispatches.push({ anchor, head });
    },
    focus() {
      focused++;
    },
  };
  const prevGetComputedStyle = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ resize });
  const unbind = bindFieldFocus(parent, view, () => disabled);
  const cleanup = () => {
    unbind();
    globalThis.getComputedStyle = prevGetComputedStyle;
  };
  return {
    parent,
    scrollDOM,
    contentDOM,
    line,
    view,
    dispatches,
    get focused() {
      return focused;
    },
    setDisabled(v) {
      disabled = v;
    },
    cleanup,
  };
}

function mouseEvent(target, clientX, clientY, extra = {}) {
  let defaultPrevented = false;
  return {
    target,
    clientX,
    clientY,
    button: 0,
    shiftKey: false,
    get defaultPrevented() {
      return defaultPrevented;
    },
    preventDefault() {
      defaultPrevented = true;
    },
    ...extra,
  };
}

test("bindFieldFocus forwards mouse click on padding and empty scroller space without interfering with contentDOM", () => {
  const h = makeHarness({ docLength: 10, posResult: 10 });
  try {
    const inside = mouseEvent(h.line, 40, 20);
    h.parent.dispatch("mousedown", inside);
    assert.equal(inside.defaultPrevented, false);
    assert.equal(h.focused, 0);

    const padding = mouseEvent(h.parent, 80, 194);
    h.parent.dispatch("mousedown", padding);
    assert.equal(padding.defaultPrevented, true);
    assert.equal(h.focused, 1);
    assert.deepEqual(h.dispatches, [{ anchor: 10, head: 10 }]);

    // Scrollbar gutter on scrollDOM right edge must not be hijacked.
    const scrollbar = mouseEvent(h.scrollDOM, 278, 80);
    h.parent.dispatch("mousedown", scrollbar);
    assert.equal(scrollbar.defaultPrevented, false);
    assert.equal(h.focused, 1);
  } finally {
    h.cleanup();
  }
});

test("bindFieldFocus respects disabled state, resize corner, right click, and touch gestures", () => {
  const h = makeHarness({ docLength: 8, resize: "vertical", posResult: 8 });
  try {
    // Resize handle in bottom-right corner stays native.
    const corner = mouseEvent(h.parent, 294, 194);
    h.parent.dispatch("mousedown", corner);
    assert.equal(corner.defaultPrevented, false);
    assert.equal(h.focused, 0);

    // Right click ignored.
    h.parent.dispatch("mousedown", mouseEvent(h.parent, 40, 194, { button: 2 }));
    assert.equal(h.focused, 0);

    // Touch sequence defers focus to click so pull-up drags do not falsely focus.
    h.parent.dispatch("pointerdown", { pointerType: "touch" });
    const touchMouseDown = mouseEvent(h.parent, 40, 194);
    h.parent.dispatch("mousedown", touchMouseDown);
    assert.equal(touchMouseDown.defaultPrevented, false);
    assert.equal(h.focused, 0);

    // Completed tap (click) focuses cleanly.
    h.parent.dispatch("click", mouseEvent(h.parent, 40, 194));
    assert.equal(h.focused, 1);

    // Disabled editor does not focus.
    h.setDisabled(true);
    h.parent.dispatch("pointerdown", { pointerType: "mouse" });
    h.parent.dispatch("mousedown", mouseEvent(h.parent, 40, 194));
    assert.equal(h.focused, 1);
  } finally {
    h.cleanup();
  }
});

function findLocalChromium() {
  if (process.env.WB_CHROMIUM && fs.existsSync(process.env.WB_CHROMIUM)) return process.env.WB_CHROMIUM;
  const roots = [
    path.join(os.homedir(), "Library/Caches/ms-playwright"),
    path.join(os.homedir(), ".cache/ms-playwright"),
  ];
  for (const dir of roots) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir).sort().reverse()) {
      if (!entry.startsWith("chromium")) continue;
      const base = path.join(dir, entry);
      for (const rel of [
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
        "chrome-headless-shell-linux/chrome-headless-shell",
        "chrome-linux64/chrome",
        "chrome-linux/chrome",
      ]) {
        const candidate = path.join(base, rel);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

const chromiumExec = findLocalChromium();

test(
  "Chromium integration: composer and MdField click anywhere inside input box (desktop, RP, mobile)",
  { skip: !chromiumExec && "local Chromium not installed (CI skips Playwright browser download)" },
  async () => {
    const { chromium } = await import("playwright");
    const harness = await build({
      stdin: {
        contents: `
          export { createMdEditor } from "./src/ui/md/editor.ts";
          export { bindComposer } from "./src/ui/md/composer.ts";
        `,
        resolveDir: root,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      write: false,
    });
    const mdCss = fs.readFileSync(path.join(root, "src/styles/components/md-editor.css"), "utf8");
    const browser = await chromium.launch({
      executablePath: chromiumExec,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    try {
      // 1. Desktop Noval + RP + MdField variants
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
      await page.setContent(`
        <!doctype html>
        <html>
          <head>
            <style>
              * { box-sizing: border-box; }
              body { margin: 20px; font: 15px/1.65 system-ui; }
              ${mdCss}
              #send_form { position: relative; width: 700px; height: 220px; padding: 16px 10px 10px 18px; border: 1px solid #ccc; display: flex; flex-direction: column; }
              #send_textarea { width: 100%; height: 100%; padding: 2px 8px; border: 0; font: 15px/1.65 system-ui; resize: none; }
              #rp_form { position: relative; width: 700px; height: 240px; padding: 16px 20px 10px; border: 1px solid #ccc; margin-top: 16px; display: flex; flex-direction: column; }
              #rp_textarea { width: 100%; height: 100%; padding: 0; border: 0; font: 17px/1.8 serif; resize: none; }
              .field-minh { min-height: 220px; max-height: 60vh; padding: 12px 16px; border: 1px solid #ccc; margin-top: 16px; font: 14.5px/1.85 system-ui; resize: vertical; }
              .field-rows { min-height: 0; max-height: 220px; padding: 12px 16px; border: 1px solid #ccc; margin-top: 16px; font: 14.5px/1.85 system-ui; }
              .flex-host { display: flex; flex-direction: column; height: 320px; margin-top: 16px; }
              .field-flex { flex: 1; min-height: 200px; max-height: none; padding: 18px 20px 30px; border: 1px solid #ccc; font: 15px/1.95 system-ui; }
              #outside { margin-top: 12px; }
            </style>
          </head>
          <body class="wb-active">
            <button id="outside">outside</button>
            <form id="send_form"><textarea id="send_textarea" placeholder="写下接下来发生的事…">第一行</textarea></form>
            <div id="rp_form"><textarea id="rp_textarea" placeholder="RP 回应…">台词</textarea></div>
            <div id="md_minh" class="wb-md wb-native-embedded field-minh" style="--wb-md-rows: 4"></div>
            <div id="md_rows" class="wb-md wb-native-embedded field-rows" style="--wb-md-rows: 5"></div>
            <div class="flex-host"><div id="md_flex" class="wb-md wb-native-embedded field-flex" style="--wb-md-rows: 4"></div></div>
          </body>
        </html>
      `);
      await page.addScriptTag({
        type: "module",
        content: `
          ${harness.outputFiles[0].text}
          window.__unbindComposer = bindComposer(document.getElementById("send_textarea"));
          window.__unbindRp = bindComposer(document.getElementById("rp_textarea"));
          window.__minh = createMdEditor(document.getElementById("md_minh"), { doc: "短正文", label: "世界书正文", onChange() {} });
          window.__rows = createMdEditor(document.getElementById("md_rows"), { doc: "一行", label: "角色描述", onChange() {} });
          window.__flex = createMdEditor(document.getElementById("md_flex"), { doc: "身份设定", label: "用户描述", onChange() {} });
          window.__ready = true;
        `,
      });
      await page.waitForFunction(() => window.__ready === true);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Composer geometry: .cm-editor, .cm-scroller, .cm-content fill .wb-composer-md content box
      const composerGeo = await page.evaluate(() => {
        const box = document.querySelector("#send_form .wb-composer-md");
        const ed = box.querySelector(".cm-editor");
        const sc = box.querySelector(".cm-scroller");
        const ct = box.querySelector(".cm-content");
        const cs = getComputedStyle(box);
        const expected =
          box.getBoundingClientRect().height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        return {
          boxH: box.getBoundingClientRect().height,
          expected,
          edH: ed.getBoundingClientRect().height,
          scH: sc.getBoundingClientRect().height,
          ctH: ct.getBoundingClientRect().height,
        };
      });
      assert.ok(composerGeo.boxH > 150, JSON.stringify(composerGeo));
      assert.ok(Math.abs(composerGeo.edH - composerGeo.expected) <= 1, JSON.stringify(composerGeo));
      assert.ok(Math.abs(composerGeo.scH - composerGeo.expected) <= 1, JSON.stringify(composerGeo));
      assert.ok(Math.abs(composerGeo.ctH - composerGeo.expected) <= 1, JSON.stringify(composerGeo));

      // Click bottom empty area of desktop composer -> focuses and places caret at doc end
      await page.locator("#outside").click();
      const cBox = await page.locator("#send_form .wb-composer-md").boundingBox();
      await page.mouse.click(cBox.x + cBox.width / 2, cBox.y + cBox.height - 10);
      assert.equal(
        await page.evaluate(
          () => document.querySelector("#send_form .wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "desktop composer lower empty area focuses editor",
      );
      await page.keyboard.type("追加");
      assert.equal(await page.locator("#send_textarea").inputValue(), "第一行追加");

      // Double-click word selection & drag selection still work in composer
      const lineBox = await page.locator("#send_form .wb-composer-md .cm-line").first().boundingBox();
      await page.mouse.move(lineBox.x + 2, lineBox.y + lineBox.height / 2);
      await page.mouse.down();
      await page.mouse.move(lineBox.x + 60, lineBox.y + lineBox.height / 2, { steps: 5 });
      await page.mouse.up();
      const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
      assert.ok(selected.length > 0, "drag selection selects text");
      await page.evaluate(() => {
        const input = document.getElementById("send_textarea");
        input.value = "hello world";
      });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
      const wordLine = await page.locator("#send_form .wb-composer-md .cm-line").first().boundingBox();
      await page.mouse.dblclick(wordLine.x + 12, wordLine.y + wordLine.height / 2);
      assert.equal(await page.evaluate(() => window.getSelection()?.toString() ?? ""), "hello");

      // Slash command switches to native textarea and back cleanly
      await page.locator("#send_form .wb-composer-md .cm-content").click();
      await page.keyboard.press("Meta+a").catch(() => {});
      await page.evaluate(() => {
        const input = document.getElementById("send_textarea");
        input.value = "/echo hi";
      });
      assert.equal(
        await page.evaluate(() => document.querySelector("#send_form .wb-composer-md").hidden),
        true,
      );
      await page.evaluate(() => {
        const input = document.getElementById("send_textarea");
        input.value = "恢复草稿";
      });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.equal(
        await page.evaluate(() => document.querySelector("#send_form .wb-composer-md").hidden),
        false,
      );
      await page.locator("#outside").click();
      await page.mouse.click(cBox.x + cBox.width / 2, cBox.y + cBox.height - 10);
      assert.equal(
        await page.evaluate(
          () => document.querySelector("#send_form .wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
      );

      // RP composer lower area click focuses editor
      await page.locator("#outside").click();
      const rpBox = await page.locator("#rp_form .wb-composer-md").boundingBox();
      await page.mouse.click(rpBox.x + rpBox.width / 2, rpBox.y + rpBox.height - 12);
      assert.equal(
        await page.evaluate(
          () => document.querySelector("#rp_form .wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "RP composer lower empty area focuses editor",
      );

      // MdField with min-height: 220px (height: auto): .cm-content fills box; bottom empty area + bottom padding focus
      const minhGeo = await page.evaluate(() => {
        const box = document.getElementById("md_minh");
        const cs = getComputedStyle(box);
        const expected =
          box.getBoundingClientRect().height -
          parseFloat(cs.paddingTop) -
          parseFloat(cs.paddingBottom) -
          parseFloat(cs.borderTopWidth) -
          parseFloat(cs.borderBottomWidth);
        return {
          expected,
          ctH: box.querySelector(".cm-content").getBoundingClientRect().height,
        };
      });
      assert.ok(Math.abs(minhGeo.ctH - minhGeo.expected) <= 1, JSON.stringify(minhGeo));
      await page.locator("#outside").click();
      const minhBox = await page.locator("#md_minh").boundingBox();
      // Click bottom empty area inside .cm-content
      await page.mouse.click(minhBox.x + 80, minhBox.y + minhBox.height - 25);
      assert.equal(
        await page.evaluate(() => document.querySelector("#md_minh .cm-content") === document.activeElement),
        true,
      );
      // Click left padding of line 1 -> focuses and puts caret at start (0); bottom padding -> end
      await page.locator("#outside").click();
      await page.mouse.click(minhBox.x + 4, minhBox.y + 18);
      assert.equal(
        await page.evaluate(() => document.querySelector("#md_minh .cm-content") === document.activeElement),
        true,
        "MdField left padding click focuses editor",
      );
      assert.equal(await page.evaluate(() => window.__minh.view.state.selection.main.head), 0);
      await page.locator("#outside").click();
      await page.mouse.click(minhBox.x + 40, minhBox.y + minhBox.height - 4);
      assert.equal(
        await page.evaluate(() => document.querySelector("#md_minh .cm-content") === document.activeElement),
        true,
        "MdField bottom padding click focuses editor",
      );
      assert.equal(
        await page.evaluate(() => window.__minh.view.state.selection.main.head),
        3,
        "MdField bottom padding places caret at document end",
      );

      // MdField with flex: 1 and 30px bottom padding (like PersonaEditor .wb-persona-desc)
      await page.locator("#outside").click();
      await page.locator("#md_flex").scrollIntoViewIfNeeded();
      const flexBox = await page.locator("#md_flex").boundingBox();
      await page.mouse.click(flexBox.x + 60, flexBox.y + flexBox.height - 8);
      assert.equal(
        await page.evaluate(() => document.querySelector("#md_flex .cm-content") === document.activeElement),
        true,
        "flex-stretched MdField bottom padding click focuses editor",
      );

      // MdField with --wb-md-rows auto-grows up to max-height and scrolls cleanly without horizontal overflow
      const beforeGrow = await page.evaluate(
        () => document.getElementById("md_rows").getBoundingClientRect().height,
      );
      await page.evaluate(() => {
        window.__rows.set(
          Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行 ` + "x".repeat(80)).join("\n"),
        );
      });
      const afterGrow = await page.evaluate(() => {
        const box = document.getElementById("md_rows");
        const sc = box.querySelector(".cm-scroller");
        const ct = box.querySelector(".cm-content");
        return {
          boxH: box.getBoundingClientRect().height,
          scH: sc.getBoundingClientRect().height,
          scScrollH: sc.scrollHeight,
          ctH: ct.getBoundingClientRect().height,
          hOverflow: sc.scrollWidth > sc.clientWidth + 1,
        };
      });
      assert.ok(beforeGrow >= 120 && beforeGrow < 220, `initial rows height: ${beforeGrow}`);
      assert.ok(afterGrow.boxH <= 221, JSON.stringify(afterGrow));
      assert.ok(afterGrow.scScrollH > afterGrow.scH + 100, JSON.stringify(afterGrow));
      assert.ok(afterGrow.ctH >= afterGrow.scScrollH - 2, JSON.stringify(afterGrow));
      assert.equal(afterGrow.hOverflow, false, JSON.stringify(afterGrow));

      // Disabled MdField ignores click
      await page.locator("#outside").click();
      await page.locator("#md_minh").scrollIntoViewIfNeeded();
      const minhBox2 = await page.locator("#md_minh").boundingBox();
      await page.evaluate(() => window.__minh.setDisabled(true));
      await page.mouse.click(minhBox2.x + 40, minhBox2.y + minhBox2.height - 4);
      assert.equal(
        await page.evaluate(() => document.querySelector("#md_minh .cm-content") === document.activeElement),
        false,
        "disabled MdField does not focus",
      );

      // 2. Mobile touch: pill padding tap + full-screen page tap + touch pull-up does not focus
      const mobileCtx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      const mPage = await mobileCtx.newPage();
      await mPage.setContent(`
        <!doctype html>
        <html>
          <head>
            <style>
              * { box-sizing: border-box; }
              body { margin: 0; font: 16px/1.5 system-ui; }
              ${mdCss}
              #form_sheld { position: relative; width: 390px; padding: 12px; }
              #send_form { position: relative; width: 100%; }
              #send_textarea { width: 100%; min-height: 44px; height: 44px; padding: 10px 2px; border: 0; font: 16px/1.5 system-ui; }
              #form_sheld[data-wb-page] #send_textarea { height: 500px; padding: 4px 10px 24px; font: 17px/1.95 serif; }
            </style>
          </head>
          <body class="wb-active wb-mobile">
            <button id="m_outside">outside</button>
            <div id="form_sheld"><form id="send_form"><textarea id="send_textarea">手机草稿</textarea></form></div>
          </body>
        </html>
      `);
      await mPage.addScriptTag({
        type: "module",
        content: `
          ${harness.outputFiles[0].text}
          window.__unbind = bindComposer(document.getElementById("send_textarea"));
          window.__ready = true;
        `,
      });
      await mPage.waitForFunction(() => window.__ready === true);
      await mPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

      // Tap bottom 10px padding of mobile pill -> focuses editor
      const pillBox = await mPage.locator(".wb-composer-md").boundingBox();
      await mPage.touchscreen.tap(pillBox.x + pillBox.width / 2, pillBox.y + pillBox.height - 3);
      assert.equal(
        await mPage.evaluate(
          () => document.querySelector(".wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "mobile pill padding tap focuses editor",
      );

      // Mobile touch pull-up gesture (touchmove preventDefault, no click) does not falsely focus
      await mPage.locator("#m_outside").tap();
      await mPage.evaluate(() => {
        const box = document.querySelector(".wb-composer-md");
        const rect = box.getBoundingClientRect();
        box.dispatchEvent(
          new PointerEvent("pointerdown", {
            pointerType: "touch",
            bubbles: true,
            clientX: rect.left + 20,
            clientY: rect.bottom - 3,
          }),
        );
        // Simulated drag canceled before click -> mousedown alone must not focus
        box.dispatchEvent(
          new MouseEvent("mousedown", {
            button: 0,
            bubbles: true,
            cancelable: true,
            clientX: rect.left + 20,
            clientY: rect.bottom - 3,
          }),
        );
      });
      assert.equal(
        await mPage.evaluate(
          () => document.querySelector(".wb-composer-md .cm-content") === document.activeElement,
        ),
        false,
        "touch pull-up gesture without click does not focus editor",
      );

      // Expand to full-screen mobile page -> tap lower empty area and bottom padding
      await mPage.locator("#m_outside").tap();
      await mPage.evaluate(() => {
        document.getElementById("form_sheld").dataset.wbPage = "";
      });
      await mPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const pageBox = await mPage.locator(".wb-composer-md").boundingBox();
      assert.ok(pageBox.height >= 490, JSON.stringify(pageBox));
      await mPage.touchscreen.tap(pageBox.x + pageBox.width / 2, pageBox.y + pageBox.height - 60);
      assert.equal(
        await mPage.evaluate(
          () => document.querySelector(".wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "mobile full-page lower empty area tap focuses editor",
      );
      await mPage.locator("#m_outside").tap();
      await mPage.touchscreen.tap(pageBox.x + pageBox.width / 2, pageBox.y + pageBox.height - 6);
      assert.equal(
        await mPage.evaluate(
          () => document.querySelector(".wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "mobile full-page bottom padding tap focuses editor",
      );

      // Mobile RP compose band (short text in tall compose band) -> lower empty area tap focuses editor
      await mPage.locator("#m_outside").tap();
      await mPage.evaluate(() => {
        delete document.getElementById("form_sheld").dataset.wbPage;
        document.body.classList.add("wb-mobile-rp");
        const ta = document.getElementById("send_textarea");
        ta.style.height = "180px";
        ta.style.padding = "0 4px";
      });
      await mPage.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const mobileRpBox = await mPage.locator(".wb-composer-md").boundingBox();
      assert.ok(mobileRpBox.height >= 175, JSON.stringify(mobileRpBox));
      await mPage.touchscreen.tap(
        mobileRpBox.x + mobileRpBox.width / 2,
        mobileRpBox.y + mobileRpBox.height - 16,
      );
      assert.equal(
        await mPage.evaluate(
          () => document.querySelector(".wb-composer-md .cm-content") === document.activeElement,
        ),
        true,
        "mobile RP compose band lower empty area tap focuses editor",
      );
      await mobileCtx.close();
    } finally {
      await browser.close();
    }
  },
);
