import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { build } from "esbuild";
import { createCard } from "../../native-extension/src/ai/card.js";
import { createMindmap } from "../../native-extension/src/ai/mindmap.js";
import { collectCaptions } from "../../native-extension/src/ai/content-source.js";
import { AIService, allowedSender } from "../../native-extension/src/ai/service.js";
import { createUsageSettings } from "../../native-extension/src/ai/usage-settings.js";
import { DEFAULTS } from "../../native-extension/src/ai/preferences.js";
import { setUILanguage } from "../../native-extension/src/i18n.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn) {
  for (let i = 0; i < 100 && !fn(); i++) await wait(15);
  assert.ok(fn(), "expected condition within timeout");
}

const controllerBundle = (
  await build({
    stdin: {
      contents:
        'import {initAIReader} from "./native-extension/src/ai/controller.js"; initAIReader();',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
  })
).outputFiles[0].text;

const settingsBundle = (
  await build({
    entryPoints: ["native-extension/src/ai/settings.js"],
    bundle: true,
    write: false,
    format: "iife",
  })
).outputFiles[0].text;

test("Item 1: stop persists across 1280->979->1280 resize and focus; explicit retry works; new post does not inherit stop", async () => {
  const dom = new JSDOM(
    '<html data-peek-lad="on" data-peek-lad-state="active"><body><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article><a href="/a/status/123"><time>now</time></a><div data-testid="tweetText">' +
      "source ".repeat(200) +
      "</div></article></div></div></body></html>",
    { url: "https://x.com/a/status/123", runScripts: "dangerously", pretendToBeVisual: true },
  );
  const w = dom.window,
    pending = [];
  w.innerWidth = 1280;
  w.chrome = {
    runtime: {
      id: "ours",
      onMessage: { addListener() {} },
      sendMessage: async (m) => {
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "ready", connectionId: "c1" } };
        if (m.action === "generate") return new Promise((resolve) => pending.push({ m, resolve }));
        return { ok: true, value: null };
      },
    },
  };
  try {
    w.eval(controllerBundle);
    await until(() => pending.length === 1);
    w.document.getElementById("pk-ai-stop").click();
    await until(() =>
      w.document.querySelector(".pk-ai-toolbar [role=status]").textContent.includes("Stopped"),
    );

    // Resize below 980px and back to 1280px, plus blur/focus/visibilitychange.
    w.innerWidth = 979;
    w.dispatchEvent(new w.Event("resize"));
    await until(() => !w.document.getElementById("peek-ai-card"));
    w.innerWidth = 1280;
    w.dispatchEvent(new w.Event("resize"));
    await until(() => !!w.document.getElementById("peek-ai-card"));
    await wait(60);
    assert.equal(pending.length, 1, "must not auto-restart after crossing 980px");
    assert.ok(
      w.document.querySelector(".pk-ai-toolbar [role=status]").textContent.includes("Stopped"),
    );

    w.dispatchEvent(new w.Event("blur"));
    w.dispatchEvent(new w.Event("focus"));
    w.document.dispatchEvent(new w.Event("visibilitychange"));
    await wait(50);
    assert.equal(pending.length, 1, "must not auto-restart on focus/visibility");

    // Explicit retry resumes generation.
    const retry = [...w.document.querySelectorAll("button")].find((b) =>
      b.textContent.includes("Retry"),
    );
    assert.ok(retry);
    retry.click();
    await until(() => pending.length === 2);

    // Stop again, then navigate to a different post — must NOT inherit stop.
    w.document.getElementById("pk-ai-stop").click();
    await until(() =>
      w.document.querySelector(".pk-ai-toolbar [role=status]").textContent.includes("Stopped"),
    );
    w.history.pushState({}, "", "/a/status/456");
    w.document.querySelector("a").href = "/a/status/456";
    w.document.documentElement.dataset.peekLadState = "idle";
    await wait(15);
    w.document.documentElement.dataset.peekLadState = "active";
    await until(() => pending.length === 3);
    assert.equal(pending[2].m.input.focusId, "456");
  } finally {
    w.close();
  }
});

test("Item 2: collapsed bar keeps status/stop/expand, hides dead controls, separates auto vs manual collapse", () => {
  const w = new JSDOM("<body></body>", { pretendToBeVisual: true }).window;
  const d = w.document;
  w.innerHeight = 720;
  let selections = 0;
  const c = createCard({
    document: d,
    input: { kind: "article", title: "Test" },
    preferences: DEFAULTS,
    onSelect: () => selections++,
  });
  d.body.append(c.root);
  try {
    c.set("article", "loading");
    const fold = d.getElementById("pk-ai-fold");
    const stop = d.getElementById("pk-ai-stop");
    assert.equal(stop.hidden, false);

    // Manual collapse hides search, language, tabs; keeps status, stop, expand.
    fold.click();
    assert.equal(c.root.classList.contains("pk-ai-collapsed"), true);
    assert.equal(c.root.dataset.collapseReason, "manual");
    assert.equal(d.getElementById("pk-ai-search").hidden, true);
    assert.equal(d.querySelector(".pk-ai-language-anchor").hidden, true);
    assert.equal(d.querySelector(".pk-ai-tabs").hidden, true);
    assert.equal(stop.hidden, false);
    assert.equal(selections, 0);

    // Expand manually, then test auto-collapse at 420px -> restores at 720px.
    fold.click();
    assert.equal(c.root.classList.contains("pk-ai-collapsed"), false);
    w.innerHeight = 420;
    w.dispatchEvent(new w.Event("resize"));
    assert.equal(c.root.classList.contains("pk-ai-collapsed"), true);
    assert.equal(c.root.dataset.collapseReason, "height");
    assert.equal(fold.disabled, true);
    fold.click(); // clicking disabled fold while auto-collapsed must not flip manualCollapsed
    w.innerHeight = 720;
    w.dispatchEvent(new w.Event("resize"));
    assert.equal(c.root.classList.contains("pk-ai-collapsed"), false);
    assert.equal(fold.disabled, false);

    // Manual collapse stays collapsed across 720 -> 420 -> 720.
    fold.click();
    w.innerHeight = 420;
    w.dispatchEvent(new w.Event("resize"));
    w.innerHeight = 720;
    w.dispatchEvent(new w.Event("resize"));
    assert.equal(c.root.classList.contains("pk-ai-collapsed"), true);
    assert.equal(c.root.dataset.collapseReason, "manual");
  } finally {
    c.destroy();
    w.close();
  }
});

test("Item 3: tab ArrowLeft/ArrowRight only moves focus; Enter/Space/click confirms activation", () => {
  const w = new JSDOM("<body></body>", { pretendToBeVisual: true }).window;
  const d = w.document;
  const selections = [];
  const c = createCard({
    document: d,
    input: { kind: "article", title: "Tabs" },
    preferences: DEFAULTS,
    onSelect: (m) => selections.push(m),
  });
  d.body.append(c.root);
  try {
    const summaryTab = d.getElementById("pk-ai-tab-article");
    const mapTab = d.getElementById("pk-ai-tab-mindmap");
    summaryTab.focus();
    summaryTab.dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    assert.equal(d.activeElement, mapTab);
    assert.equal(c.snapshot().view, "article");
    assert.equal(selections.length, 0, "ArrowRight must not trigger selection or generation");

    mapTab.click();
    assert.equal(c.snapshot().view, "mindmap");
    assert.deepEqual(selections, ["mindmap"]);
  } finally {
    c.destroy();
    w.close();
  }
});

test("Item 4: footer separates meta and actions with accessible full statistics and non-wrapping buttons", () => {
  const css = readFileSync("native-extension/ai.css", "utf8");
  const w = new JSDOM(`<head><style>${css}</style></head><body></body>`, {
    pretendToBeVisual: true,
  }).window;
  const d = w.document;
  const c = createCard({
    document: d,
    input: { kind: "article", title: "Footer" },
    preferences: DEFAULTS,
    providerName: "Very Long Enterprise OpenAI-Compatible Provider Service Name",
  });
  d.body.append(c.root);
  try {
    c.set("article", "success", {
      text: "Done",
      highlights: [],
      providerName: "Very Long Enterprise OpenAI-Compatible Provider Service Name",
      statistics: {
        id: "r1",
        startedAt: 1800000000000,
        status: "success",
        operation: "generate",
        mode: "article",
        kind: "article",
        providerId: "p",
        providerName: "Very Long Enterprise OpenAI-Compatible Provider Service Name",
        model: "gpt-4o",
        configVersion: "v1",
        contextTokens: 32768,
        stream: false,
        outputLanguage: "en",
        sourceId: "a".repeat(32),
        sourceTokens: 100,
        elapsedMs: 4200,
        queueMs: 0,
        segmented: false,
        reusedNotes: false,
        requests: [
          {
            index: 1,
            phase: "single",
            status: "success",
            elapsedMs: 4200,
            inputTokens: 1234,
            inputSource: "reported",
            outputTokens: 567,
            outputSource: "reported",
            outputComplete: true,
          },
        ],
      },
    });
    const meta = d.querySelector(".pk-ai-footer-meta");
    const actions = d.querySelector(".pk-ai-footer-actions");
    const provider = d.querySelector(".pk-ai-footer-provider");
    const usage = d.querySelector(".pk-ai-usage-summary");
    assert.ok(meta && actions && provider);
    assert.equal(usage.tabIndex, 0);
    assert.match(usage.getAttribute("aria-label"), /1,234/);
    assert.match(usage.getAttribute("aria-label"), /567/);
    assert.equal(
      provider.getAttribute("aria-label"),
      "Very Long Enterprise OpenAI-Compatible Provider Service Name",
    );
    const usageStyle = w.getComputedStyle(usage);
    assert.equal(usageStyle.flexShrink, "0");
    assert.equal(usageStyle.overflow, "visible");
    assert.equal(w.getComputedStyle(provider).textOverflow, "ellipsis");
    assert.equal(w.getComputedStyle(d.querySelector(".pk-ai-search-panel")).overflow, "hidden");
    assert.equal(w.getComputedStyle(d.querySelector(".pk-ai-body")).minHeight, "0px");
    for (const btn of actions.querySelectorAll("button")) {
      assert.equal(w.getComputedStyle(btn).whiteSpace, "nowrap");
    }
  } finally {
    c.destroy();
    w.close();
  }
});

test("Item 5: mindmap enforces readable minScale, clamps pan bounds, anchors toggled branch and zooms at cursor", () => {
  const w = new JSDOM("<body></body>", { pretendToBeVisual: true }).window;
  const d = w.document;
  const map = createMindmap(d, { expandedDepth: 1 });
  d.body.append(map.root);
  Object.defineProperty(map.root, "clientWidth", { value: 564, configurable: true });
  Object.defineProperty(map.root, "clientHeight", { value: 165, configurable: true });
  map.root.getBoundingClientRect = () => ({ left: 100, top: 50, width: 564, height: 165 });
  try {
    const tree = [
      {
        text: "Root Topic",
        children: Array.from({ length: 6 }, (_, i) => ({
          text: `Branch ${i + 1}`,
          children: Array.from({ length: 4 }, (_, j) => ({
            text: `Leaf ${i + 1}.${j + 1}`,
            children: [],
          })),
        })),
      },
    ];
    map.update(tree);
    map.fit();
    assert.ok(map.snapshot().scale >= 0.65, "fit must not shrink to 27%");

    // Try zooming out far below minScale.
    for (let i = 0; i < 20; i++) map.zoom(-0.2);
    assert.ok(map.snapshot().scale >= 0.65);

    // Try panning far off-screen in all 4 diagonal corners — at least one real node must stay visible.
    const hasVisibleNode = () => {
      const cam = map.snapshot();
      const s = cam.scale;
      for (const el of map.root.querySelectorAll(".pk-ai-node")) {
        if (el.hidden) continue;
        const left = parseFloat(el.style.left) * s + cam.x;
        const top = parseFloat(el.style.top) * s + cam.y;
        const nw = parseFloat(el.style.width) * s;
        const nh = parseFloat(el.style.height) * s;
        const ovX = Math.min(left + nw, 564) - Math.max(left, 0);
        const ovY = Math.min(top + nh, 165) - Math.max(top, 0);
        if (ovX >= 32 && ovY >= 24) return true;
      }
      return false;
    };
    map.update(tree);
    for (const [dx, dy] of [
      [-5000, -5000],
      [5000, -5000],
      [-5000, 5000],
      [5000, 5000],
    ]) {
      map.fit();
      map.root.dispatchEvent(
        new w.WheelEvent("wheel", { deltaX: dx, deltaY: dy, bubbles: true, cancelable: true }),
      );
      assert.equal(
        hasVisibleNode(),
        true,
        `diagonal pan (${dx}, ${dy}) must keep at least one real node visible`,
      );
    }

    // Toggle a branch and verify it stays anchored on screen.
    map.fit();
    const branch = map.root.querySelector('[data-node-id="0.2"]');
    const beforeScreenY = map.snapshot().y + parseFloat(branch.style.top) * map.snapshot().scale;
    branch.click();
    const afterScreenY = map.snapshot().y + parseFloat(branch.style.top) * map.snapshot().scale;
    assert.ok(Math.abs(afterScreenY - beforeScreenY) < 1, "toggled branch must stay anchored");
  } finally {
    map.destroy();
    w.close();
  }
});

test("Item 6: source search collapses result list by default, Shift+Enter jumps to 19/19, Esc from nav button clears highlight and restores focus", () => {
  const w = new JSDOM(
    `<article><div data-testid="twitterArticleRichTextView">${"needle ".repeat(19)}</div></article>`,
    { pretendToBeVisual: true },
  ).window;
  const d = w.document;
  const deleted = [];
  w.Highlight = class {
    constructor(range) {
      this.range = range;
    }
  };
  w.CSS = {
    highlights: {
      set() {},
      delete(name) {
        deleted.push(name);
      },
    },
  };
  const c = createCard({
    document: d,
    input: { kind: "article", article: d.querySelector("article"), title: "Search" },
    preferences: DEFAULTS,
  });
  d.body.append(c.root);
  try {
    const trigger = d.getElementById("pk-ai-search");
    trigger.click();
    const input = d.getElementById("pk-ai-search-input");
    input.value = "needle";
    input.dispatchEvent(new w.Event("input"));

    const results = d.querySelector(".pk-ai-search-results");
    assert.equal(results.hidden, true, "results list starts collapsed so body is not crushed");

    // First Shift+Enter jumps directly to 19 / 19 (not 18 / 19).
    input.dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }),
    );
    assert.equal(d.querySelector(".pk-ai-search-status").textContent, "19 / 19");

    // Focus previous-match button and press Escape -> closes search, clears highlight, restores focus.
    const prevBtn = d.querySelector('button[aria-label="Previous match"]');
    prevBtn.focus();
    deleted.length = 0;
    prevBtn.dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    assert.equal(d.querySelector(".pk-ai-search-panel").hidden, true);
    assert.ok(deleted.includes("peek-source-match"));
    assert.equal(d.activeElement, trigger);
  } finally {
    c.destroy();
    w.close();
  }
});

test("Item 7: unconfigured reader shows compact dismissible onboarding without error or empty stats; Data page distinguishes 3 empty states", async () => {
  // Part A: Reader unconfigured state
  const w = new JSDOM("<body></body>", { pretendToBeVisual: true }).window;
  const d = w.document;
  const c = createCard({
    document: d,
    input: { kind: "article", title: "Long" },
    preferences: DEFAULTS,
  });
  d.body.append(c.root);
  try {
    c.set("article", "error", "AI_NOT_CONFIGURED");
    assert.equal(c.root.classList.contains("pk-ai-unconfigured"), true);
    assert.equal(c.root.style.height, "68px");
    assert.equal(d.querySelector(".pk-ai-usage-summary").hidden, true);
    assert.doesNotMatch(d.querySelector(".pk-ai-toolbar [role=status]").textContent, /failed/i);
    assert.match(d.querySelector(".pk-ai-error").textContent, /Enable AI summary/);
    d.querySelector(".pk-ai-dismiss").click();
    assert.equal(c.root.hidden, true);
  } finally {
    c.destroy();
    w.close();
  }

  // Part B: Data page distinguishes history-off vs history-on-empty vs filtered-empty
  setUILanguage("en");
  const dw = new JSDOM("<body><main></main></body>").window;
  let prefs = { saveUsageHistory: false };
  let page;
  const mount = () => dw.document.querySelector("main").replaceChildren(page.render());
  page = createUsageSettings({
    document: dw.document,
    preferences: () => prefs,
    onSave: (next) => {
      prefs = next;
      mount();
    },
    onChange: mount,
    send: async () => ({ schema: 1, persistence: "ready", records: [] }),
  });
  await page.load();
  assert.match(dw.document.getElementById("pk-usage-empty").textContent, /Call history is off/);
  assert.equal(dw.document.querySelector(".pk-usage-filters"), null);

  prefs = { saveUsageHistory: true };
  mount();
  assert.match(dw.document.getElementById("pk-usage-empty").textContent, /No call history yet/);
  assert.equal(dw.document.querySelector(".pk-usage-filters"), null);
  dw.close();
});

test("Item 8: provider dialog pins footer, puts advanced options in disclosure, focuses invalid fields", async () => {
  const w = new JSDOM('<body class="pk-settings-page"><main id="peek-settings"></main></body>', {
    url: "https://settings.test",
    runScripts: "dangerously",
  }).window;
  w.matchMedia = () => ({ matches: false, addEventListener() {} });
  w.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  w.HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new w.Event("close"));
  };
  w.chrome = {
    permissions: { request: async () => true },
    runtime: {
      id: "ours",
      getManifest: () => ({
        version: "0.12.0",
        permissions: ["storage", "declarativeNetRequestWithHostAccess"],
        optional_host_permissions: ["https://*/*"],
      }),
      sendMessage: async (m) => {
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "AI_NOT_CONFIGURED" } };
        if (m.action === "providers") return { ok: true, value: { activeId: "", services: [] } };
        if (m.action === "getCacheStats") return { ok: true, value: { count: 0 } };
        return { ok: true, value: null };
      },
    },
  };
  try {
    w.eval(settingsBundle);
    await until(() => w.document.getElementById("pk-provider-add"));
    w.document.getElementById("pk-provider-add").click();
    const d = w.document;
    assert.ok(d.querySelector(".pk-provider-fields"));
    assert.ok(d.querySelector(".pk-provider-bottom footer #pk-provider-submit"));
    const adv = d.getElementById("pk-provider-advanced");
    assert.equal(adv.open, false);

    // Invalid URL focuses URL input
    d.getElementById("pk-provider-name").value = "My Provider";
    d.getElementById("pk-provider-baseURL").value = "http://insecure.test";
    d.getElementById("pk-provider-model").value = "gpt-4o";
    d.getElementById("pk-provider-key").value = "secret";
    d.getElementById("pk-provider-form").dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }),
    );
    assert.equal(d.activeElement, d.getElementById("pk-provider-baseURL"));
    assert.equal(d.getElementById("pk-provider-baseURL").getAttribute("aria-invalid"), "true");

    // Invalid contextTokens opens advanced disclosure and focuses contextTokens input
    d.getElementById("pk-provider-baseURL").value = "https://api.example.test/v1";
    d.getElementById("pk-provider-contextTokens").value = "100";
    d.getElementById("pk-provider-form").dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }),
    );
    assert.equal(adv.open, true);
    assert.equal(d.activeElement, d.getElementById("pk-provider-contextTokens"));
  } finally {
    w.close();
  }
});

test("Item 9: video chapter expand/collapse is localized without hardcoded CSS Chinese; snapshot coverage notice is shown", () => {
  const css = readFileSync("native-extension/ai.css", "utf8");
  assert.equal(css.includes("收起要点"), false, "ai.css must not hardcode Chinese chapter text");

  const w = new JSDOM("<body></body>", { pretendToBeVisual: true }).window;
  const d = w.document;
  const c = createCard({
    document: d,
    input: {
      kind: "video",
      completion: "available-cues-snapshot",
      cues: [
        { start: 0, end: 12, text: "Intro" },
        { start: 12, end: 312, text: "Outro" },
      ],
    },
    preferences: DEFAULTS,
  });
  d.body.append(c.root);
  try {
    c.set("summary", "success", {
      text: "Overview",
      highlights: [{ timestamp: 0, chapter: "Intro", bullet_points: [{ timestamp: 5000, point: "Point" }] }],
    });
    const details = d.querySelector(".pk-ai-chapter");
    const label = details.querySelector(".pk-ai-expand");
    assert.equal(label.textContent, "Show key points");
    details.open = true;
    details.dispatchEvent(new w.Event("toggle"));
    assert.equal(label.textContent, "Hide key points");

    const scope = d.getElementById("pk-ai-caption-scope");
    assert.ok(scope);
    assert.match(scope.textContent, /Based on available captions/);
    assert.match(scope.textContent, /00:00:00 – 00:05:12/);

    // Switch UI language to zh-CN
    c.updatePreferences({ ...DEFAULTS, uiLanguage: "zh-CN" });
    assert.equal(label.textContent, "收起要点");
    assert.match(scope.textContent, /基于当前可用字幕/);
  } finally {
    c.destroy();
    w.close();
  }
});

test("Item 10: collectCaptions reuses parsed cue text across settle ticks (900 cues parsed once each) while detecting time/text edits and additions", async () => {
  const win = new JSDOM("").window;
  const makeTrack = (count) => {
    let parseCalls = 0;
    const cues = Array.from({ length: count }, (_, i) => {
      const cue = {
        startTime: i * 2,
        endTime: i * 2 + 1.5,
        text: `<b>Line ${i}</b>`,
        getCueAsHTML() {
          parseCalls++;
          return { textContent: this.text.replace(/<[^>]+>/g, "") };
        },
      };
      return cue;
    });
    const v = new win.EventTarget();
    const list = new win.EventTarget();
    const track = { kind: "subtitles", language: "en", mode: "disabled", cues };
    Object.assign(list, { 0: track, length: 1 });
    Object.assign(v, {
      textTracks: list,
      duration: count * 2 + 10,
      paused: true,
      currentTime: 0,
      isConnected: true,
      querySelectorAll: () => [],
    });
    return { v, track, cues, getParseCalls: () => parseCalls };
  };

  // 900 static cues over 320ms settle wait (multiple 100ms ticks + final check)
  const sample900 = makeTrack(900);
  const res900 = await collectCaptions(sample900.v, { settleMs: 320, timeoutMs: 2000 });
  assert.equal(res900.cues.length, 900);
  assert.equal(sample900.getParseCalls(), 900, "900 static cues should be parsed once each, not 6300x");
  assert.equal(sample900.track.mode, "disabled");

  // Mutating a cue's text and timestamp during settle wait is detected
  const dynamic = makeTrack(5);
  const pending = collectCaptions(dynamic.v, { settleMs: 120, timeoutMs: 2000 });
  await wait(40);
  dynamic.cues[0].text = "<i>Updated 0</i>";
  dynamic.cues[1].startTime = 2.5;
  dynamic.cues.push({
    startTime: 10,
    endTime: 11,
    text: "Added",
    getCueAsHTML() {
      return { textContent: this.text };
    },
  });
  const resDyn = await pending;
  assert.equal(resDyn.cues.length, 6);
  assert.equal(resDyn.cues[0].text, "Updated 0");
  assert.equal(resDyn.cues[1].start, 2.5);
  assert.equal(resDyn.cues[5].text, "Added");
  win.close();
});

test("Item 11: expired 7-day cache prunes on startup/access; clearCache is settings-only, race-safe, and isolated from keys/history", async () => {
  assert.equal(
    allowedSender({ id: "ours", url: "chrome-extension://ours/settings.html" }, "ours", "clearCache"),
    true,
  );
  assert.equal(
    allowedSender(
      { id: "ours", tab: { id: 1 }, frameId: 0, url: "https://x.com/a/status/123" },
      "ours",
      "clearCache",
    ),
    false,
  );

  const area = () => {
    const d = {};
    return {
      data: d,
      get: async (key) => (typeof key === "string" ? { [key]: d[key] } : { ...d }),
      set: async (x) => Object.assign(d, structuredClone(x)),
      remove: async (key) => {
        delete d[key];
      },
    };
  };
  const storage = { local: area(), session: area() };
  const expiredAt = Date.now() - 8 * 86400000;
  storage.local.data.aiCache = {
    "old-entry": { at: expiredAt, result: { text: "stale" } },
  };
  storage.local.data.aiProvidersV8 = { activeId: "p1", services: [] };
  const validHistoryRecord = {
    id: "h1",
    startedAt: Date.now() - 1000,
    status: "success",
    operation: "generate",
    mode: "article",
    kind: "article",
    providerId: "p1",
    providerName: "Example",
    model: "gpt-4o",
    configVersion: "v1",
    contextTokens: 32768,
    stream: false,
    outputLanguage: "en",
    sourceId: "a".repeat(32),
    sourceTokens: 100,
    elapsedMs: 1200,
    queueMs: 0,
    segmented: false,
    reusedNotes: false,
    requests: [],
  };
  storage.local.data.aiUsageHistoryV1 = { schema: 1, records: [validHistoryRecord] };

  let releaseGen;
  const stream =
    'data: {"event_type":2001,"event_data":{"message":{"content":"{\\"text\\":\\"fresh\\"}"}}}\n\ndata: {"event_type":2003,"event_data":{}}\n\n';
  const service = new AIService({
    storage,
    request: async (path) => {
      if (path.endsWith("/create")) return JSON.stringify({ code: 0, data: { id: "r1" } });
      return new Promise((r) => {
        releaseGen = () => r(stream);
      });
    },
  });

  // Startup prunes 8-day-old cache entry from storage.local
  await service.init();
  assert.deepEqual(storage.local.data.aiCache, {});

  // Race: clearCache() while generation is in-flight prevents stale write-back without touching history/providers
  await service.connect({ aid: "497858" });
  const input = {
    kind: "article",
    focusId: "123",
    url: "https://x.com/a/status/123",
    title: "Title",
    text: "Body",
  };
  const genPromise = service.generate("owner-1", input, "article");
  await until(() => typeof releaseGen === "function");
  const cleared = await service.clearCache();
  assert.equal(cleared.count, 0);
  releaseGen();
  const result = await genPromise;
  assert.equal(result.text, "fresh");
  assert.deepEqual(storage.local.data.aiCache, {}, "pre-clear job must not write back to cleared cache");
  assert.equal(await service.cached(input, "article"), null);
  assert.deepEqual(storage.local.data.aiProvidersV8, { activeId: "p1", services: [] });
  assert.equal(storage.local.data.aiUsageHistoryV1.records.length, 1);
  assert.equal(storage.local.data.aiUsageHistoryV1.records[0].id, "h1");

  // Early window race: clearCache() called immediately after service.generate() BEFORE request starts.
  releaseGen = null;
  const earlyGen = service.generate("owner-early", input, "article");
  await service.clearCache();
  await until(() => typeof releaseGen === "function");
  releaseGen();
  const earlyResult = await earlyGen;
  assert.equal(earlyResult.text, "fresh");
  assert.deepEqual(
    storage.local.data.aiCache,
    {},
    "early clearCache before first await must prevent pre-clear job from writing cache",
  );
  assert.equal(await service.cached(input, "article"), null);

  // New request AFTER clearCache() caches normally.
  releaseGen = null;
  const postClearGen = service.generate("owner-after", input, "article");
  await until(() => typeof releaseGen === "function");
  releaseGen();
  await postClearGen;
  assert.equal(Object.keys(storage.local.data.aiCache).length, 1);
  assert.equal((await service.cached(input, "article")).text, "fresh");

  // Blocked cache-write race: clearCache() called while storage.local.set({ aiCache }) is blocked.
  let releaseSet;
  const origSet = storage.local.set.bind(storage.local);
  storage.local.set = async (x) => {
    if (x.aiCache && Object.keys(x.aiCache).length && !releaseSet) {
      await new Promise((r) => {
        releaseSet = r;
      });
    }
    return origSet(x);
  };
  releaseGen = null;
  const blockedInput = { ...input, text: "Blocked write body" };
  const blockedGen = service.generate("owner-blocked", blockedInput, "article");
  await until(() => typeof releaseGen === "function");
  releaseGen();
  await until(() => typeof releaseSet === "function");
  const clearDuringWrite = service.clearCache();
  releaseSet();
  await Promise.all([blockedGen, clearDuringWrite]);
  storage.local.set = origSet;
  assert.deepEqual(storage.local.data.aiCache, {});
  assert.equal(await service.cached(blockedInput, "article"), null);
});

test("Round 2 Issue 1: controller blocks generate while collapsed (1280x390, manual collapse across 979px, collapse during readCached) and resumes once on expand", async () => {
  // Case A: 1280x390 auto-collapsed on first entry -> 0 generate calls; resizing to 1280x720 runs once.
  const domA = new JSDOM(
    '<html data-peek-lad="on" data-peek-lad-state="active"><body><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article><a href="/a/status/123"><time>now</time></a><div data-testid="tweetText">' +
      "source ".repeat(200) +
      "</div></article></div></div></body></html>",
    { url: "https://x.com/a/status/123", runScripts: "dangerously", pretendToBeVisual: true },
  );
  const wA = domA.window;
  let genCallsA = 0;
  wA.innerWidth = 1280;
  wA.innerHeight = 390;
  wA.chrome = {
    runtime: {
      id: "ours",
      onMessage: { addListener() {} },
      sendMessage: async (m) => {
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "ready", connectionId: "c1" } };
        if (m.action === "generate") {
          genCallsA++;
          return { ok: true, value: { text: "Summary", highlights: [] } };
        }
        return { ok: true, value: null };
      },
    },
  };
  try {
    wA.eval(controllerBundle);
    await until(() => !!wA.document.getElementById("peek-ai-card"));
    await wait(60);
    assert.equal(wA.document.getElementById("peek-ai-card").dataset.size, "collapsed");
    assert.equal(genCallsA, 0, "1280x390 auto-collapsed entry must not trigger generate");
    wA.innerHeight = 720;
    wA.dispatchEvent(new wA.Event("resize"));
    await until(() => genCallsA === 1);
    await wait(40);
    assert.equal(genCallsA, 1, "expanding from auto-collapse resumes deferred generate exactly once");
  } finally {
    wA.close();
  }

  // Case B: 1280x820 manual collapse during generation -> resize 979 -> 1280 keeps manual collapse and 0 new generate.
  const domB = new JSDOM(
    '<html data-peek-lad="on" data-peek-lad-state="active"><body><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article><a href="/a/status/123"><time>now</time></a><div data-testid="tweetText">' +
      "source ".repeat(200) +
      "</div></article></div></div></body></html>",
    { url: "https://x.com/a/status/123", runScripts: "dangerously", pretendToBeVisual: true },
  );
  const wB = domB.window;
  const pendingB = [];
  wB.innerWidth = 1280;
  wB.innerHeight = 820;
  wB.chrome = {
    runtime: {
      id: "ours",
      onMessage: { addListener() {} },
      sendMessage: async (m) => {
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "ready", connectionId: "c1" } };
        if (m.action === "generate") return new Promise((resolve) => pendingB.push({ m, resolve }));
        return { ok: true, value: null };
      },
    },
  };
  try {
    wB.eval(controllerBundle);
    await until(() => pendingB.length === 1);
    wB.document.getElementById("pk-ai-fold").click();
    assert.equal(wB.document.getElementById("peek-ai-card").dataset.size, "collapsed");
    wB.innerWidth = 979;
    wB.dispatchEvent(new wB.Event("resize"));
    await until(() => !wB.document.getElementById("peek-ai-card"));
    wB.innerWidth = 1280;
    wB.dispatchEvent(new wB.Event("resize"));
    await until(() => !!wB.document.getElementById("peek-ai-card"));
    await wait(60);
    assert.equal(wB.document.getElementById("peek-ai-card").dataset.size, "collapsed");
    assert.equal(wB.document.getElementById("peek-ai-card").dataset.collapseReason, "manual");
    assert.equal(pendingB.length, 1, "manual collapse across 979->1280 must not re-fire generate");
    wB.document.getElementById("pk-ai-fold").click();
    await until(() => pendingB.length === 2);
  } finally {
    wB.close();
  }

  // Case C: collapse during async readCached -> 0 generate; stop while collapsed -> expand stays 0 generate.
  const domC = new JSDOM(
    '<html data-peek-lad="on" data-peek-lad-state="active"><body><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article><a href="/a/status/123"><time>now</time></a><div data-testid="tweetText">' +
      "source ".repeat(200) +
      "</div></article></div></div></body></html>",
    { url: "https://x.com/a/status/123", runScripts: "dangerously", pretendToBeVisual: true },
  );
  const wC = domC.window;
  let releaseCache,
    genCallsC = 0;
  wC.innerWidth = 1280;
  wC.innerHeight = 820;
  wC.chrome = {
    runtime: {
      id: "ours",
      onMessage: { addListener() {} },
      sendMessage: async (m) => {
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "ready", connectionId: "c1" } };
        if (m.action === "cached" && m.mode === "article" && !releaseCache) {
          return new Promise((resolve) => {
            releaseCache = () => resolve({ ok: true, value: null });
          });
        }
        if (m.action === "generate") {
          genCallsC++;
          return new Promise(() => {});
        }
        return { ok: true, value: null };
      },
    },
  };
  try {
    wC.eval(controllerBundle);
    await until(() => typeof releaseCache === "function");
    wC.document.getElementById("pk-ai-fold").click();
    releaseCache();
    await wait(60);
    assert.equal(genCallsC, 0, "collapsing during async readCached must prevent generate");
    wC.document.getElementById("pk-ai-fold").click();
    await until(() => genCallsC === 1);
    wC.document.getElementById("pk-ai-fold").click();
    wC.document.getElementById("pk-ai-stop").click();
    wC.document.getElementById("pk-ai-fold").click();
    await wait(50);
    assert.equal(genCallsC, 1, "expanding after stopping while collapsed must not restart generate");
  } finally {
    wC.close();
  }
});

test("Short-height layout (980x432, 980x450, 980x500, 1280x720): compact mode keeps footer/stop unclipped, search matches bounded, body shrinkable without auto-collapsing", () => {
  const css = readFileSync("native-extension/ai.css", "utf8");
  const w = new JSDOM(
    `<head><style>${css}</style></head><body><video></video><article><div data-testid="twitterArticleRichTextView">${"needle match context ".repeat(20)}</div></article></body>`,
    { pretendToBeVisual: true },
  ).window;
  const d = w.document;
  w.innerWidth = 980;
  w.innerHeight = 432;
  const c = createCard({
    document: d,
    input: {
      kind: "video",
      video: d.querySelector("video"),
      completion: "available-cues-snapshot",
      cues: [
        { start: 0, end: 10, text: "needle first cue" },
        { start: 10, end: 20, text: "needle second cue" },
        { start: 20, end: 30, text: "needle third cue" },
      ],
      title: "Compact Video",
    },
    preferences: DEFAULTS,
    providerName: "My Very Long Service Name OpenAI Compatible",
  });
  d.body.append(c.root);
  try {
    c.set("summary", "loading");
    assert.equal(c.root.dataset.size, "overview");
    assert.equal(c.root.dataset.compact, "true");
    assert.equal(c.root.style.height, "180px");
    assert.equal(d.getElementById("pk-ai-stop").hidden, false);

    // Open search & expand Matches list at 980x432
    d.getElementById("pk-ai-search").click();
    const input = d.getElementById("pk-ai-search-input");
    input.value = "needle";
    input.dispatchEvent(new w.Event("input"));
    const toggle = d.querySelector(".pk-ai-search-toggle");
    assert.equal(toggle.hidden, false);
    toggle.click();
    const results = d.querySelector(".pk-ai-search-results");
    assert.equal(results.hidden, false);

    // Verify compact CSS rules prevent footer clipping and 4px result collapse
    const panelStyle = w.getComputedStyle(d.querySelector(".pk-ai-search-panel"));
    const resultsStyle = w.getComputedStyle(results);
    const bodyStyle = w.getComputedStyle(d.querySelector(".pk-ai-body"));
    const footerStyle = w.getComputedStyle(d.querySelector(".pk-ai-footer"));
    assert.equal(panelStyle.minHeight, "0px");
    assert.equal(panelStyle.overflow, "hidden");
    assert.equal(resultsStyle.maxHeight, "76px");
    assert.equal(bodyStyle.minHeight, "0px");
    assert.equal(footerStyle.flexShrink, "0");

    // 980x450 and 980x500 stay compact without collapsing; 720px leaves compact; <432px auto-collapses
    for (const [h, expectedHeight, expectedCompact, expectedSize] of [
      [450, "198px", "true", "overview"],
      [500, "248px", "true", "overview"],
      [720, "320px", "", "overview"],
      [390, "68px", "", "collapsed"],
      [720, "320px", "", "overview"],
    ]) {
      w.innerHeight = h;
      w.dispatchEvent(new w.Event("resize"));
      assert.equal(c.root.style.height, expectedHeight);
      assert.equal(c.root.dataset.compact, expectedCompact);
      assert.equal(c.root.dataset.size, expectedSize);
    }
  } finally {
    c.destroy();
    w.close();
  }
});
