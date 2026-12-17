// Native X photo-lightbox presentation helper (ISOLATED world only).
//
// Responsibilities:
//  1. Reliably identify X's native lightbox stage + attached post sidebar pair
//     inside #layers (using structural semantics such as section[role="region"]
//     so recognition works even when X's virtual list is empty/loading) and tag
//     them with extension-owned attributes so CSS hides the sidebar out-of-flow
//     without display:none (avoiding virtualizer unmount/remount feedback loops)
//     while isolating focus/a11y via inert + aria-hidden.
//     Zero fake clicks, zero X preference mutations, zero DOM moves/clones.
//     Fails closed: if the exact sibling pair cannot be identified, no attribute
//     is written and X's native photo viewer renders untouched.
//  2. Conservatively hide the native sidebar-collapse toggle button while our
//     hidden-sidebar presentation is active so users never see a dead control,
//     without touching close, carousel prev/next, or bottom action buttons.
//  3. Remember the photo trigger inside primaryColumn and restore focus with
//     preventScroll:true when the lightbox closes if X left focus on <body>.

import { isOverlayNode } from "../constants.js";

const STAGE_ATTR = "data-peek-photo-stage";
const SIDEBAR_ATTR = "data-peek-photo-sidebar";
const TOGGLE_ATTR = "data-peek-photo-sidebar-toggle";

const SIDEBAR_SELECTOR = 'section[role="region"], [data-testid="cellInnerDiv"], article[data-testid="tweet"]';
const SWIPE_SELECTOR = '#layers [data-testid="swipe-to-dismiss"], [role="dialog"] [data-testid="swipe-to-dismiss"]';
const CLOSE_SELECTOR = '[data-testid="app-bar-close"], button[aria-label="Close"], button[aria-label="关闭"]';
const ACTION_BAR_CHILD_SELECTOR = '[data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"], [data-testid="bookmark"], [data-testid="removeBookmark"]';
const SIDEBAR_TOGGLE_LABEL_RE = /^(?:hide|show)\s+(?:post|tweet|replies)$|^(?:隐藏|显示)(?:帖子|推文|回复)$/i;
const NAV_RE = /previous|next|close|上一|下一|关闭/i;

function isTweetActionBar(node) {
  let group = node?.closest?.('[role="group"]');
  while (group) {
    if (!group.querySelector('[data-testid="swipe-to-dismiss"]') && group.querySelector(ACTION_BAR_CHILD_SELECTOR)) {
      return true;
    }
    group = group.parentElement?.closest?.('[role="group"]');
  }
  return false;
}

export function findLightboxDialog(doc = document) {
  const swipe = doc?.querySelector?.(SWIPE_SELECTOR);
  if (!swipe) return null;
  const dialog = swipe.closest('[role="dialog"], [aria-modal="true"]') || swipe.closest("#layers > div");
  return dialog ? { dialog, swipe } : null;
}

export function findLightboxPair(doc = document) {
  const found = findLightboxDialog(doc);
  if (!found) return null;
  const { dialog, swipe } = found;
  let stage = swipe;
  while (stage && stage !== dialog && stage !== doc.body) {
    const parent = stage.parentElement;
    if (!parent) break;
    const sidebar = [...parent.children].find((sibling) =>
      sibling !== stage &&
      sibling.nodeType === 1 &&
      !sibling.contains(swipe) &&
      (sibling.matches?.(SIDEBAR_SELECTOR) || Boolean(sibling.querySelector(SIDEBAR_SELECTOR)))
    );
    if (sidebar) return { dialog, stage, sidebar, swipe };
    stage = parent;
  }
  return null;
}

export function findSidebarToggle(scope, sidebar) {
  if (!scope) return null;
  const candidates = scope.querySelectorAll('button[aria-label], [role="button"][aria-label]');
  for (const btn of candidates) {
    if (btn.nodeType !== 1) continue;
    if (sidebar?.contains(btn)) continue;
    if (btn.matches(CLOSE_SELECTOR)) continue;
    if (isTweetActionBar(btn)) continue;
    const label = (btn.getAttribute("aria-label") || "").trim();
    if (!label || NAV_RE.test(label)) continue;
    if (SIDEBAR_TOGGLE_LABEL_RE.test(label)) return btn;
  }
  return null;
}

let activeDoc = null;
let observer = null;
let taggedDialog = null;
let taggedStage = null;
let taggedSidebar = null;
let taggedToggle = null;
let prevSidebarAriaHidden = null;
let prevSidebarInert = false;
let prevToggleAriaHidden = null;
let prevToggleInert = false;
let overlayOpen = false;
let triggerEl = null;
let syncScheduled = false;

function clearToggleTag() {
  if (taggedToggle) {
    try {
      taggedToggle.removeAttribute(TOGGLE_ATTR);
      taggedToggle.inert = prevToggleInert;
      if (prevToggleAriaHidden === null) taggedToggle.removeAttribute("aria-hidden");
      else taggedToggle.setAttribute("aria-hidden", prevToggleAriaHidden);
    } catch { /* detached */ }
  }
  taggedToggle = null;
  prevToggleAriaHidden = null;
  prevToggleInert = false;
}

function clearPairTags() {
  try { taggedStage?.removeAttribute(STAGE_ATTR); } catch { /* detached */ }
  if (taggedSidebar) {
    try {
      taggedSidebar.removeAttribute(SIDEBAR_ATTR);
      taggedSidebar.inert = prevSidebarInert;
      if (prevSidebarAriaHidden === null) taggedSidebar.removeAttribute("aria-hidden");
      else taggedSidebar.setAttribute("aria-hidden", prevSidebarAriaHidden);
    } catch { /* detached */ }
  }
  taggedDialog = null;
  taggedStage = null;
  taggedSidebar = null;
  prevSidebarAriaHidden = null;
  prevSidebarInert = false;
}

function clearTags() {
  clearPairTags();
  clearToggleTag();
}

function captureTrigger(event) {
  const target = event?.target;
  if (!target || target.nodeType !== 1 || isOverlayNode(target)) return;
  if (!target.closest?.('[data-testid="primaryColumn"]')) return;
  const photoTarget = target.closest('a[href*="/photo/"], [data-testid="tweetPhoto"]');
  if (!photoTarget) return;
  triggerEl = photoTarget.closest('a[href*="/photo/"], button, [role="button"], [tabindex]') || photoTarget;
}

function onKeyCapture(event) {
  if (event.key === "Enter" || event.key === " ") captureTrigger(event);
}

function activePairStillValid(swipe) {
  return Boolean(
    swipe &&
    taggedDialog?.isConnected &&
    taggedStage?.isConnected &&
    taggedSidebar?.isConnected &&
    taggedDialog.contains(swipe) &&
    taggedStage.contains(swipe) &&
    taggedStage.parentElement &&
    taggedStage.parentElement === taggedSidebar.parentElement
  );
}

function syncToggleTag(scope, sidebar) {
  const nextToggle = findSidebarToggle(scope, sidebar);
  if (nextToggle === taggedToggle) return;
  clearToggleTag();
  if (nextToggle) {
    prevToggleAriaHidden = nextToggle.getAttribute("aria-hidden");
    prevToggleInert = Boolean(nextToggle.inert);
    nextToggle.setAttribute(TOGGLE_ATTR, "hidden");
    nextToggle.setAttribute("aria-hidden", "true");
    nextToggle.inert = true;
    taggedToggle = nextToggle;
  }
}

export function syncPhotoOverlay(doc = activeDoc || document) {
  const found = findLightboxDialog(doc);
  if (found) {
    const { dialog, swipe } = found;
    overlayOpen = true;
    // Keep existing stage/sidebar tags stable while the same dialog/stage/sidebar
    // remain connected in the same sibling relationship — never revoke due to
    // virtual list unmounts or transient loading states inside the sidebar.
    if (activePairStillValid(swipe)) {
      syncToggleTag(dialog, taggedSidebar);
      return;
    }
    const pair = findLightboxPair(doc);
    if (!pair) {
      clearPairTags();
      // Even when X opens the lightbox with its sidebar already collapsed (no
      // sidebar DOM), hide the reverse "Show post" / "显示帖子" double-arrow
      // button inside the confirmed photo lightbox.
      syncToggleTag(dialog, null);
      return;
    }
    if (taggedStage !== pair.stage || taggedSidebar !== pair.sidebar) {
      clearPairTags();
      prevSidebarAriaHidden = pair.sidebar.getAttribute("aria-hidden");
      prevSidebarInert = Boolean(pair.sidebar.inert);
      pair.stage.setAttribute(STAGE_ATTR, "expanded");
      pair.sidebar.setAttribute(SIDEBAR_ATTR, "hidden");
      pair.sidebar.setAttribute("aria-hidden", "true");
      pair.sidebar.inert = true;
      taggedDialog = pair.dialog;
      taggedStage = pair.stage;
      taggedSidebar = pair.sidebar;
    }
    syncToggleTag(dialog, pair.sidebar);
    return;
  }
  clearTags();
  if (overlayOpen) {
    overlayOpen = false;
    const restoreTarget = triggerEl;
    triggerEl = null;
    if (restoreTarget) {
      queueMicrotask(() => {
        if (!activeDoc || activeDoc !== doc) return;
        if (doc.querySelector('[data-testid="swipe-to-dismiss"]')) return;
        const active = doc.activeElement;
        if (restoreTarget.isConnected && (!active || active === doc.body || active === doc.documentElement)) {
          try { restoreTarget.focus({ preventScroll: true }); } catch { /* best-effort */ }
        }
      });
    }
  }
}

function scheduleSync() {
  if (!activeDoc) return;
  // Apply immediately when a lightbox first mounts so stage expands and toggle
  // hides without an intermediate frame; coalesce steady-state mutations.
  if ((!taggedSidebar || !taggedToggle) && activeDoc.querySelector?.(SWIPE_SELECTOR)) {
    syncPhotoOverlay(activeDoc);
    return;
  }
  if (syncScheduled) return;
  syncScheduled = true;
  queueMicrotask(() => {
    syncScheduled = false;
    if (activeDoc) syncPhotoOverlay(activeDoc);
  });
}

export function startPhotoOverlayWatch(doc = document) {
  stopPhotoOverlayWatch();
  activeDoc = doc;
  overlayOpen = false;
  triggerEl = null;
  const target = doc.body || doc;
  target.addEventListener("click", captureTrigger, true);
  target.addEventListener("keydown", onKeyCapture, true);
  if (typeof MutationObserver !== "undefined" && doc.body) {
    observer = new MutationObserver(scheduleSync);
    const layers = doc.getElementById("layers");
    observer.observe(layers || doc.body, { childList: true, subtree: true });
  }
  syncPhotoOverlay(doc);
}

export function stopPhotoOverlayWatch() {
  if (activeDoc) {
    const target = activeDoc.body || activeDoc;
    target.removeEventListener("click", captureTrigger, true);
    target.removeEventListener("keydown", onKeyCapture, true);
  }
  try { observer?.disconnect(); } catch { /* already gone */ }
  observer = null;
  clearTags();
  overlayOpen = false;
  triggerEl = null;
  syncScheduled = false;
  activeDoc = null;
}
