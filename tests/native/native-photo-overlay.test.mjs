import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { build } from "esbuild";
import { makeEnv, buildCell } from "./native-env.mjs";
import { focalCellByStatusId, isRouteKeepingFocus } from "../../native-extension/src/focal-extractor.js";
import { isPhotoOverlayPath, isOverlayNode } from "../../native-extension/src/constants.js";
import {
  startPhotoOverlayWatch,
  stopPhotoOverlayWatch,
  syncPhotoOverlay,
  findLightboxPair,
} from "../../native-extension/src/layout-adapter/photo-overlay.js";
import { skinCss } from "../../native-extension/src/layout-adapter/reader-skin.js";
import * as core from "../../native-extension/src/layout-adapter/adapter-core.js";
import { DEFAULTS } from "../../native-extension/src/ai/preferences.js";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn) {
  for (let i = 0; i < 100 && !fn(); i++) await wait(15);
  assert.ok(fn(), "expected condition within timeout");
}

const aiControllerBundle = (
  await build({
    stdin: {
      contents: 'import {initAIReader} from "./native-extension/src/ai/controller.js"; initAIReader();',
      resolveDir: process.cwd(),
    },
    bundle: true,
    write: false,
    format: "iife",
  })
).outputFiles[0].text;

const layoutCss = readFileSync("native-extension/src/layout-adapter/controller.js", "utf8")
  .split("const LAYOUT_CSS = `")[1]
  .split("`;")[0]
  .replaceAll("${HTML_ATTR}", "data-peek-lad");
const aiCss = readFileSync("native-extension/ai.css", "utf8");

function makeVirtualizer(list) {
  const cells = new Map();
  let visibleIds = list.map((x) => x.id);
  const instance = {
    props: { list },
    _cells: cells,
    _getFinalRenderedItems() {
      return list
        .filter((x) => visibleIds.includes(x.id))
        .map((item, idx) => ({ item, offset: idx * 200, visible: true }));
    },
  };
  return {
    instance,
    cells,
    hideFocus() {
      visibleIds = list.slice(1).map((x) => x.id);
    },
  };
}

function mountLightbox(doc, { statusId, withSidebar = true, emptySection = false, withControls = false, toggleLabel = "Hide post" }) {
  let layers = doc.getElementById("layers");
  if (!layers) {
    layers = doc.createElement("div");
    layers.id = "layers";
    doc.body.appendChild(layers);
  }
  const dialog = doc.createElement("div");
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "true");
  // Mirror real X DOM: an outer role="group" wraps stage, swipe-to-dismiss,
  // and separately nested Close / double-arrow toggle buttons (no aria-expanded or testid).
  const outerGroup = doc.createElement("div");
  outerGroup.setAttribute("role", "group");
  const row = doc.createElement("div");
  const stage = doc.createElement("div");
  let closeBtn = null, toggleBtn = null, moreBtn = null, prevBtn = null, nextBtn = null, likeBtn = null;
  if (withControls) {
    const closeWrap = doc.createElement("div");
    const closeInner = doc.createElement("div");
    closeBtn = doc.createElement("button");
    closeBtn.setAttribute("data-testid", "app-bar-close");
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.innerHTML = "<svg></svg>";
    closeInner.appendChild(closeBtn);
    closeWrap.appendChild(closeInner);

    const toggleWrap = doc.createElement("div");
    const toggleInner = doc.createElement("div");
    toggleBtn = doc.createElement("button");
    toggleBtn.setAttribute("aria-label", toggleLabel);
    toggleBtn.innerHTML = "<svg></svg>";
    toggleInner.appendChild(toggleBtn);
    toggleWrap.appendChild(toggleInner);

    moreBtn = doc.createElement("button");
    moreBtn.setAttribute("aria-expanded", "false");
    moreBtn.setAttribute("aria-label", "More");
    moreBtn.innerHTML = "<svg></svg>";

    stage.append(closeWrap, toggleWrap, moreBtn);
  }
  const swipe = doc.createElement("div");
  swipe.setAttribute("data-testid", "swipe-to-dismiss");
  swipe.innerHTML = '<img src="https://pbs.twimg.com/media/sample.jpg" alt="photo">';
  if (withControls) {
    prevBtn = doc.createElement("button");
    prevBtn.setAttribute("aria-label", "Previous slide");
    nextBtn = doc.createElement("button");
    nextBtn.setAttribute("aria-label", "Next slide");
    swipe.append(prevBtn, nextBtn);
  }
  stage.appendChild(swipe);
  if (withControls) {
    const actions = doc.createElement("div");
    actions.setAttribute("role", "group");
    likeBtn = doc.createElement("button");
    likeBtn.setAttribute("data-testid", "like");
    likeBtn.setAttribute("aria-label", "Like");
    actions.appendChild(likeBtn);
    stage.appendChild(actions);
  }
  row.appendChild(stage);

  let sidebar = null;
  let region = null;
  let sidebarCell = null;
  if (withSidebar) {
    sidebar = doc.createElement("div");
    region = doc.createElement("section");
    region.setAttribute("role", "region");
    if (!emptySection) {
      sidebarCell = doc.createElement("div");
      sidebarCell.setAttribute("data-testid", "cellInnerDiv");
      sidebarCell.innerHTML = `<article data-testid="tweet"><a href="/user/status/${statusId}"><time datetime="2026-12-17T00:00:00Z">now</time></a><div data-testid="tweetText">Lightbox sidebar post</div></article>`;
      region.appendChild(sidebarCell);
    }
    sidebar.appendChild(region);
    row.appendChild(sidebar);
  }
  outerGroup.appendChild(row);
  dialog.appendChild(outerGroup);
  layers.appendChild(dialog);
  return { layers, dialog, stage, swipe, sidebar, region, sidebarCell, closeBtn, toggleBtn, moreBtn, prevBtn, nextBtn, likeBtn };
}

const unwrapMinWidth980 = (css) =>
  css.replace(/@media\s*\(\s*min-width:\s*980px\s*\)\s*\{([\s\S]*)\}\s*$/m, "$1");

function withGlobals(env, fn) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    history: globalThis.history,
    MutationObserver: globalThis.MutationObserver,
  };
  Object.assign(globalThis, {
    window: env.window,
    document: env.document,
    location: env.location,
    history: env.window.history,
    MutationObserver: env.window.MutationObserver,
  });
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (e) {
    restore();
    throw e;
  }
}

test("Photo overlay CSS scopes dual-column rules to primaryColumn, collapses lightbox sidebar by default, fails safe without sidebar, and restores trigger focus on close", async () => {
  assert.doesNotMatch(
    layoutCss,
    /html\[data-peek-lad="on"\]\s+\[data-testid="cellInnerDiv"\]/,
    "LAYOUT_CSS must not apply dual-column cell rules outside primaryColumn",
  );
  assert.doesNotMatch(
    skinCss(),
    /html\[data-peek-lad="on"\]\s+\[data-testid="cellInnerDiv"\]/,
    "skinCss must not apply dual-column cell rules outside primaryColumn",
  );
  const w = new JSDOM(
    `<html data-peek-lad="on" data-peek-lad-state="active"><head><style>${unwrapMinWidth980(layoutCss)}\n${unwrapMinWidth980(skinCss())}\n${aiCss}</style></head><body><div id="peek-reader-topbar"></div><main><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article data-testid="tweet" data-peek-lad-focal><a href="/AI_Jasonyu/status/2133479100321038660"><time>now</time></a><a id="photo-trigger" href="/AI_Jasonyu/status/2133479100321038660/photo/1"><div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/a.jpg"></div></a></article></div><div data-testid="cellInnerDiv" id="comment-cell"><article data-testid="tweet"><a href="/yangfourier/status/2133486015277072434"><time>now</time></a></article></div></div></main><div id="layers"></div></body></html>`,
    { url: "https://x.com/AI_Jasonyu/status/2133479100321038660", pretendToBeVisual: true },
  ).window;
  const d = w.document;
  try {
    startPhotoOverlayWatch(d);
    const trigger = d.getElementById("photo-trigger");
    let focusedWithPreventScroll = false;
    const origFocus = trigger.focus.bind(trigger);
    trigger.focus = (opts) => {
      if (opts?.preventScroll === true) focusedWithPreventScroll = true;
      origFocus(opts);
    };

    // Click photo trigger -> open lightbox with EMPTY section[role="region"] first (before virtual list cells mount)
    // and real-X Chinese aria-label="隐藏帖子" inside outer role="group" with no aria-expanded/testid.
    trigger.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    const lb = mountLightbox(d, {
      statusId: "2133479100321038660",
      withSidebar: true,
      emptySection: true,
      withControls: true,
      toggleLabel: "隐藏帖子",
    });
    syncPhotoOverlay(d);

    // 1. Recognized immediately even with empty section[role="region"], using out-of-flow visibility (NOT display:none)
    assert.equal(lb.stage.getAttribute("data-peek-photo-stage"), "expanded");
    assert.equal(lb.sidebar.getAttribute("data-peek-photo-sidebar"), "hidden");
    assert.equal(lb.sidebar.getAttribute("aria-hidden"), "true");
    assert.equal(lb.sidebar.inert, true);
    const sbStyle = w.getComputedStyle(lb.sidebar);
    assert.notEqual(sbStyle.display, "none", "must not use display:none which triggers X virtualizer flicker");
    assert.equal(sbStyle.position, "absolute");
    assert.equal(sbStyle.visibility, "hidden");
    assert.equal(sbStyle.pointerEvents, "none");
    assert.equal(sbStyle.height, "100%");
    assert.equal(sbStyle.overflow, "hidden");
    assert.equal(w.getComputedStyle(lb.stage).width, "100%");
    assert.equal(w.getComputedStyle(lb.layers).zIndex, "100");

    // 2. Native sidebar toggle ("隐藏帖子", no aria-expanded, inside outer role="group") is hidden & inert,
    //    its dedicated single-child padding wrapper also exits layout/hit-testing,
    //    while other aria-expanded ("More"), Close, Prev/Next carousel, and bottom actions stay intact
    assert.equal(lb.toggleBtn.getAttribute("data-peek-photo-sidebar-toggle"), "hidden");
    assert.equal(lb.toggleBtn.getAttribute("aria-hidden"), "true");
    assert.equal(lb.toggleBtn.inert, true);
    assert.equal(w.getComputedStyle(lb.toggleBtn).display, "none");
    assert.equal(w.getComputedStyle(lb.toggleBtn).pointerEvents, "none");
    const dedicatedWrap = lb.toggleBtn.parentElement;
    assert.equal(w.getComputedStyle(dedicatedWrap).display, "none");
    assert.equal(w.getComputedStyle(dedicatedWrap).pointerEvents, "none");
    // Shared parent with a sibling button must NOT be hidden
    const sharedSibling = d.createElement("button");
    sharedSibling.setAttribute("aria-label", "Other control");
    dedicatedWrap.appendChild(sharedSibling);
    assert.notEqual(w.getComputedStyle(dedicatedWrap).display, "none");
    sharedSibling.remove();
    assert.equal(w.getComputedStyle(dedicatedWrap).display, "none");
    assert.equal(lb.moreBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(lb.closeBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(lb.prevBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(lb.nextBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(lb.likeBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);

    // 2b. Re-rendering the toggle button (e.g. English "Hide post") cleans old node and tags new node
    const oldToggle = lb.toggleBtn;
    const nextToggle = d.createElement("button");
    nextToggle.setAttribute("aria-label", "Hide post");
    nextToggle.innerHTML = "<svg></svg>";
    oldToggle.replaceWith(nextToggle);
    syncPhotoOverlay(d);
    assert.equal(oldToggle.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(oldToggle.inert, false);
    assert.equal(nextToggle.getAttribute("data-peek-photo-sidebar-toggle"), "hidden");
    assert.equal(nextToggle.inert, true);

    // 3. Virtual-list lifecycle: append cell -> clear all cells -> remount cell -> tags stay stable with zero flicker
    const cell1 = d.createElement("div");
    cell1.setAttribute("data-testid", "cellInnerDiv");
    cell1.innerHTML = '<article data-testid="tweet"><a href="/user/status/2133479100321038660"><time>now</time></a></article>';
    lb.region.appendChild(cell1);
    syncPhotoOverlay(d);
    assert.notEqual(w.getComputedStyle(cell1).marginLeft, "52vw");
    assert.equal(isOverlayNode(cell1), true);
    assert.equal(lb.sidebar.getAttribute("data-peek-photo-sidebar"), "hidden");

    lb.region.replaceChildren(); // simulate virtual list clearing all cells
    syncPhotoOverlay(d);
    assert.equal(lb.sidebar.getAttribute("data-peek-photo-sidebar"), "hidden", "clearing cells must not revoke tag");
    assert.equal(lb.stage.getAttribute("data-peek-photo-stage"), "expanded");

    lb.region.appendChild(cell1); // remount cell
    syncPhotoOverlay(d);
    assert.equal(lb.sidebar.getAttribute("data-peek-photo-sidebar"), "hidden");

    // 4. Replacing dialog cleanly transfers tags and cleans old nodes
    lb.dialog.remove();
    const lbReplaced = mountLightbox(d, { statusId: "2133479100321038660", withSidebar: true, withControls: true });
    syncPhotoOverlay(d);
    assert.equal(lb.sidebar.hasAttribute("data-peek-photo-sidebar"), false);
    assert.equal(lb.sidebar.inert, false);
    assert.equal(lb.toggleBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(lbReplaced.sidebar.getAttribute("data-peek-photo-sidebar"), "hidden");

    // 5. Close lightbox -> cleans attributes/inert/aria-hidden and restores focus to trigger without scrolling
    d.body.focus();
    lbReplaced.dialog.remove();
    syncPhotoOverlay(d);
    await wait(10);
    assert.equal(lbReplaced.stage.hasAttribute("data-peek-photo-stage"), false);
    assert.equal(lbReplaced.sidebar.hasAttribute("data-peek-photo-sidebar"), false);
    assert.equal(lbReplaced.sidebar.hasAttribute("aria-hidden"), false);
    assert.equal(lbReplaced.sidebar.inert, false);
    assert.equal(lbReplaced.toggleBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
    assert.equal(focusedWithPreventScroll, true);
    assert.equal(d.activeElement, trigger);

    // 6. Other non-lightbox dialog (no swipe-to-dismiss, even with a "Hide post" button) is untouched
    const otherDialog = d.createElement("div");
    otherDialog.setAttribute("role", "dialog");
    otherDialog.innerHTML = '<div><button aria-label="Hide post"></button><section role="region"><div data-testid="cellInnerDiv">Menu</div></section></div>';
    lb.layers.appendChild(otherDialog);
    syncPhotoOverlay(d);
    assert.equal(otherDialog.querySelector("[data-peek-photo-sidebar]"), null);
    assert.equal(otherDialog.querySelector("[data-peek-photo-sidebar-toggle]"), null);
    otherDialog.remove();

    // 7. No-sidebar lightbox (X remembered collapsed state -> reverse "显示帖子" / "Show post" toggle):
    //    stage is not falsely tagged, AND reverse double-arrow toggle IS hidden & cleaned on close.
    for (const reverseLabel of ["显示帖子", "Show post"]) {
      const noSide = mountLightbox(d, {
        statusId: "2133479100321038660",
        withSidebar: false,
        withControls: true,
        toggleLabel: reverseLabel,
      });
      assert.equal(findLightboxPair(d), null);
      syncPhotoOverlay(d);
      assert.equal(noSide.stage.hasAttribute("data-peek-photo-stage"), false);
      assert.equal(noSide.toggleBtn.getAttribute("data-peek-photo-sidebar-toggle"), "hidden");
      assert.equal(noSide.toggleBtn.inert, true);
      assert.equal(noSide.moreBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
      assert.equal(noSide.closeBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
      noSide.dialog.remove();
      syncPhotoOverlay(d);
      assert.equal(noSide.toggleBtn.hasAttribute("data-peek-photo-sidebar-toggle"), false);
      assert.equal(noSide.toggleBtn.inert, false);
    }
  } finally {
    stopPhotoOverlayWatch();
    w.close();
  }
});

test("MAIN adapter-core & focal-extractor keep focal post active across focal photo, comment photo (different ID), photo flip, and close; exit on real route change", () => {
  const env = makeEnv({ url: "/AI_Jasonyu/status/2133479100321038660" });
  withGlobals(env, () => {
    try {
    const main = env.document.createElement("main");
    const col = env.document.createElement("div");
    col.setAttribute("data-testid", "primaryColumn");
    main.appendChild(col);
    env.document.body.appendChild(main);

    const focal = buildCell({ statusId: "2133479100321038660" });
    const comment = buildCell({ statusId: "2133486015277072434" });
    col.append(focal.cell, comment.cell);

    const v = makeVirtualizer([
      { id: "2133479100321038660" },
      { id: "2133486015277072434" },
    ]);
    focal.cell.__reactFiber$peekTest = { stateNode: v.instance, return: null };
    v.cells.set("2133479100321038660", { getElement: () => focal.cell });
    v.cells.set("2133486015277072434", { getElement: () => comment.cell });

    const res = core.install({ focusUrlId: "2133479100321038660" });
    assert.equal(res.type, "ACTIVE");
    assert.equal(focal.art.hasAttribute("data-peek-lad-focal"), true);

    // Open COMMENT photo (different status ID!) BEFORE #layers mounts (URL-first race)
    env.location.pathname = "/yangfourier/status/2133486015277072434/photo/1";
    assert.equal(isPhotoOverlayPath(), true);
    assert.equal(isRouteKeepingFocus("2133479100321038660"), true);
    core.healthTick();
    assert.equal(core.query().phase, "active", "MAIN must not uninstall on comment photo overlay");

    // Now mount #layers lightbox with comment's article in its sidebar
    const lb = mountLightbox(env.document, { statusId: "2133486015277072434", withSidebar: true });
    assert.equal(focalCellByStatusId("2133479100321038660"), focal.cell);
    assert.equal(focalCellByStatusId("2133486015277072434"), comment.cell, "must never select #layers cell");
    assert.equal(lb.sidebarCell.querySelector("article").hasAttribute("data-peek-lad-focal"), false);

    // Virtualizer wrapper must still inject focal post while comment photo is open
    v.hideFocus();
    const rendered = v.instance._getFinalRenderedItems();
    assert.equal(rendered[0].item.id, "2133479100321038660");

    // Flip to /photo/2 and close back to focal post
    env.location.pathname = "/yangfourier/status/2133486015277072434/photo/2";
    core.healthTick();
    assert.equal(core.query().phase, "active");
    lb.dialog.remove();
    env.location.pathname = "/AI_Jasonyu/status/2133479100321038660";
    core.healthTick();
    assert.equal(core.query().phase, "active");
    assert.equal(focal.art.hasAttribute("data-peek-lad-focal"), true);

    // Real navigation to another post (non-photo) must uninstall cleanly
    env.location.pathname = "/other/status/999999";
    assert.equal(isRouteKeepingFocus("2133479100321038660"), false);
    core.healthTick();
    assert.equal(core.query().phase, "idle");
    assert.equal(focal.art.hasAttribute("data-peek-lad-focal"), false);
  } finally {
    core.uninstall({ reason: "test-cleanup" });
    env.window.close();
  }
  });
});

test("Direct visit to /photo/1 stays dormant; AI controller preserves active/stopped session across comment photo open, flip, and close", async () => {
  const dom = new JSDOM(
    '<html data-peek-lad="on" data-peek-lad-state="active"><body><main><div data-testid="primaryColumn"><div data-testid="cellInnerDiv"><article data-testid="tweet"><a href="/AI_Jasonyu/status/2133479100321038660"><time>now</time></a><div data-testid="tweetText">' +
      "source ".repeat(200) +
      '</div></article></div></div></main><div id="layers"></div></body></html>',
    { url: "https://x.com/AI_Jasonyu/status/2133479100321038660", runScripts: "dangerously", pretendToBeVisual: true },
  );
  const w = dom.window;
  const calls = [],
    pending = [];
  w.innerWidth = 1280;
  w.chrome = {
    runtime: {
      id: "ours",
      onMessage: { addListener() {} },
      sendMessage: async (m) => {
        calls.push(m);
        if (m.action === "preferences") return { ok: true, value: DEFAULTS };
        if (m.action === "status") return { ok: true, value: { state: "ready", connectionId: "c1" } };
        if (m.action === "generate") return new Promise((resolve) => pending.push({ m, resolve }));
        return { ok: true, value: null };
      },
    },
  };
  try {
    w.eval(aiControllerBundle);
    await until(() => pending.length === 1);
    const card = w.document.getElementById("peek-ai-card");

    // Open comment photo (different status ID) + mount lightbox + trigger focus/resize sync
    w.history.pushState({}, "", "/yangfourier/status/2133486015277072434/photo/1");
    const lb = mountLightbox(w.document, { statusId: "2133486015277072434", withSidebar: true });
    w.dispatchEvent(new w.Event("focus"));
    await wait(50);

    // Flip to /photo/2 and close back to focal post
    w.history.pushState({}, "", "/yangfourier/status/2133486015277072434/photo/2");
    await wait(30);
    lb.dialog.remove();
    w.history.pushState({}, "", "/AI_Jasonyu/status/2133479100321038660");
    w.dispatchEvent(new w.Event("focus"));
    await wait(50);

    assert.equal(w.document.getElementById("peek-ai-card"), card, "AI card must survive comment photo overlay");
    assert.equal(pending.length, 1, "photo overlay must not trigger extra generate requests");
    assert.equal(calls.some((m) => m.action === "cancel"), false, "photo overlay must not cancel running AI task");

    // Stop AI, then open/close comment photo again -> must stay stopped with 0 new requests
    w.document.getElementById("pk-ai-stop").click();
    await until(() =>
      w.document.querySelector(".pk-ai-toolbar [role=status]").textContent.includes("Stopped"),
    );
    w.history.pushState({}, "", "/yangfourier/status/2133486015277072434/photo/1");
    const lb2 = mountLightbox(w.document, { statusId: "2133486015277072434", withSidebar: true });
    w.dispatchEvent(new w.Event("focus"));
    await wait(40);
    lb2.dialog.remove();
    w.history.pushState({}, "", "/AI_Jasonyu/status/2133479100321038660");
    w.dispatchEvent(new w.Event("focus"));
    await wait(40);
    assert.equal(pending.length, 1);
    assert.ok(w.document.querySelector(".pk-ai-toolbar [role=status]").textContent.includes("Stopped"));
  } finally {
    w.close();
  }
});

test("route-observer stays dormant on direct /photo/1 visit, keeps active post across comment photo overlay, and switches on real post navigation", async () => {
  const env = makeEnv({ url: "/yangfourier/status/2133486015277072434/photo/1" });
  globalThis.__PEEK_LAYOUT_ADAPTER__ = false;
  globalThis.__PEEK_DIAG_STAMPS__ = false;
  globalThis.__PEEK_DIAG_DELAY_MS__ = 0;
  await withGlobals(env, async () => {
    try {
    const route = await import(`../../native-extension/src/route-observer.js?photo-test=${Date.now()}`);
    const main = env.document.createElement("main");
    const col = env.document.createElement("div");
    col.setAttribute("data-testid", "primaryColumn");
    main.appendChild(col);
    env.document.body.appendChild(main);

    const focal = buildCell({ statusId: "2133479100321038660" });
    const comment = buildCell({ statusId: "2133486015277072434" });
    col.append(focal.cell, comment.cell);

    // 1. Direct visit to /photo/1 stays dormant (activeStatusId remains null)
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), null);

    // 2. Navigate to real detail post -> activates focal post
    env.location.pathname = "/AI_Jasonyu/status/2133479100321038660";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), "2133479100321038660");

    // 3. Open comment photo (different ID) -> activeStatusId stays on focal post
    env.location.pathname = "/yangfourier/status/2133486015277072434/photo/1";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), "2133479100321038660");

    // 4. Flip to photo/2 and close back to focal post -> still focal post
    env.location.pathname = "/yangfourier/status/2133486015277072434/photo/2";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), "2133479100321038660");
    env.location.pathname = "/AI_Jasonyu/status/2133479100321038660";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), "2133479100321038660");

    // 5. Real navigation to another post switches activeStatusId
    env.location.pathname = "/yangfourier/status/2133486015277072434";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), "2133486015277072434");

    // 6. Leaving detail route tears down cleanly
    env.location.pathname = "/home";
    route.checkRoute();
    assert.equal(route.getActiveStatusId(), null);
  } finally {
    env.window.close();
  }
  });
});
