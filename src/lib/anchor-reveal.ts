/**
 * Detail-page modules hide part of their content until asked: below `md` an
 * `EvidenceModule` tile folds to its header, and every module folds its
 * evidence behind native `<details>` (ModuleDisclosure). A hash jump that
 * lands on — or inside — a folded element must unfold the module and open
 * every enclosing disclosure first, or the navigation strands the user on a
 * closed fold with no signal of where the target went.
 *
 * Opened disclosures stay open (owner decision 2026-08-08): navigation is a
 * statement of intent, and auto-reclosing would fight the user.
 */
/**
 * DOM contract shared with `EvidenceModule` (`src/components/module-shell/evidence-module.tsx`):
 *
 * - Every `EvidenceModule` root is a `<section data-evidence-module="<layout>">`.
 * - A module that can fold below `md` also carries `data-expanded="true|false"`.
 *   The collapsed body is hidden by CSS keyed on that attribute (below `md`
 *   only), so flipping it reveals the body synchronously, before React
 *   re-renders. Modules that never fold carry no `data-expanded`.
 */
export const EVIDENCE_MODULE_EXPAND_EVENT = "pharos:evidence-module-expand";
const EVIDENCE_MODULE_SELECTOR = "[data-evidence-module]";
const EVIDENCE_MODULE_EXPANDED_ATTRIBUTE = "data-expanded";

/**
 * Expands the `EvidenceModule` that contains `target` (or is `target`). Call it
 * before scrolling to a hash target: below `md` the module may be folded, and
 * a target inside a `display: none` body has no position to scroll to.
 *
 * The reveal is synchronous (attribute flip); the event then syncs the
 * component's own state so its toggle keeps telling the truth. A no-op for
 * targets outside any module and for modules that never fold.
 */
export function expandEvidenceModuleFor(target: HTMLElement | null): void {
  const root = target?.closest<HTMLElement>(EVIDENCE_MODULE_SELECTOR);
  if (!root || root.getAttribute(EVIDENCE_MODULE_EXPANDED_ATTRIBUTE) !== "false") return;
  root.setAttribute(EVIDENCE_MODULE_EXPANDED_ATTRIBUTE, "true");
  root.dispatchEvent(new Event(EVIDENCE_MODULE_EXPAND_EVENT));
}

/** Dispatched on a hidden `[data-tab-panel]` that holds a hash target; its tab group selects it synchronously. */
export const TAB_PANEL_REVEAL_EVENT = "pharos:tab-panel-reveal";
export const HISTORY_PANEL_ANCHORS = { grade: "grade-history", depeg: "depeg-history", ddr: "ddr-track-record" };

/** Safely decode `window.location.hash` without the leading `#`; returns `""` on empty or malformed encoding. */
export function readLocationHashId(): string {
  try {
    return decodeURIComponent(window.location.hash.replace(/^#/, ""));
  } catch {
    return "";
  }
}

/** Mount only the deferred islands preceding or inside the requested longform zone. */
export function revealDeferredSectionsThroughAnchor(
  sectionId: string,
  zoneIds: readonly string[],
  root: HTMLElement | null,
): void {
  const target = document.getElementById(sectionId);
  if (!root || !target || !root.contains(target)) return;
  const zones = zoneIds.map((id) => document.getElementById(id))
    .filter((zone): zone is HTMLElement => zone !== null && root.contains(zone));
  const nextZone = zones.find((zone) => zone !== target
    && Boolean(target.compareDocumentPosition(zone) & Node.DOCUMENT_POSITION_FOLLOWING)
    && !zone.contains(target));
  for (const deferred of root.querySelectorAll<HTMLElement>("[data-lazy-section]")) {
    if (nextZone && !(deferred.compareDocumentPosition(nextZone) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
    deferred.dispatchEvent(new Event("pharos:lazy-section-reveal"));
  }
}

interface AnchorAlignmentOptions {
  /** Mount the intended islands before each measurement, including newly loaded descendants. */
  beforeAlign?: () => void;
  /** Scrollspy returns the visible target it aligned with its measured offset. */
  align?: () => HTMLElement | null;
  /** Explicit jumps transfer focus once, even if the destination mounts late. */
  focus?: boolean;
}

function revealAnchorTarget(target: HTMLElement | null): void {
  if (!target) return;

  // A target in (or on) an inactive tab panel: select the tab before measuring.
  const panel = target.closest<HTMLElement>("[data-tab-panel]");
  if (panel?.hidden) panel.dispatchEvent(new Event(TAB_PANEL_REVEAL_EVENT, { bubbles: true }));

  // Synchronous attribute flip, so the body is displayed before any scroll.
  expandEvidenceModuleFor(target);

  if (target instanceof HTMLDetailsElement) {
    target.open = true;
  }

  let node: HTMLElement | null = target.parentElement;
  while (node) {
    const details = node.closest("details");
    if (!details) break;
    details.open = true;
    node = details.parentElement;
  }
}

/**
 * Resolves a hash id to the element to scroll to, revealing it on the way.
 *
 * Some modules mount twice: the in-flow copy (below `xl`) owns the id, and the
 * `xl+` rail copy marks itself `data-anchor-twin="<id>"`. When the owner is
 * display-hidden at the current breakpoint (no `offsetParent` once its folds
 * are open), the visible twin stands in, so a cold `#collateralization` at xl
 * lands on the rail card instead of a `display: none` node.
 */
export function revealAnchorId(sectionId: string): HTMLElement | null {
  const target = document.getElementById(sectionId);
  revealAnchorTarget(target);
  if (target && target.offsetParent !== null) return target;
  // Inside a quoted attribute value only `"` and `\` need escaping.
  const twin = document.querySelector<HTMLElement>(`[data-anchor-twin="${sectionId.replace(/["\\]/g, "\\$&")}"]`);
  if (!twin) return target;
  revealAnchorTarget(twin);
  return twin;
}

function focusAnchor(target: HTMLElement) {
  const headingId = target.getAttribute("aria-labelledby");
  const heading = (headingId ? document.getElementById(headingId) : null)
    ?? target.querySelector<HTMLElement>("h1, h2, h3, h4, h5, h6")
    ?? target;
  if (!heading.hasAttribute("tabindex") && heading.tabIndex < 0) heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  return document.activeElement === heading;
}

function scrollDestination(sectionId: string, target: HTMLElement | null) {
  // A non-pilot profile gates the entire History shell. Bring it near,
  // then target the chosen panel once mounted, including its switcher.
  if (!target && Object.values(HISTORY_PANEL_ANCHORS).includes(sectionId)) return document.getElementById("history");
  if (target?.hasAttribute("data-tab-panel")) return target.closest<HTMLElement>("[data-tab-group]") ?? target;
  return target;
}

/** Initial hashes wait a frame. Clicks jump immediately, then both use instant corrections. */
export function alignAnchorAfterHydration(
  sectionId: string,
  alignOnNextFrame = true,
  { beforeAlign, align: alignTarget, focus = false }: AnchorAlignmentOptions = {},
): () => void {
  const initialHash = window.location.hash;
  let cancelled = false;
  let focusPending = focus;
  const align = (immediate = false) => {
    if (cancelled) return;
    if (window.location.hash !== initialHash) {
      stop();
      return;
    }
    // An initial-position correction must not animate through every lazy
    // section: CSS smooth scrolling delays mounting and retargets mid-flight.
    beforeAlign?.();
    const target = alignTarget ? alignTarget() : revealAnchorId(sectionId);
    if (!alignTarget) {
      const destination = scrollDestination(sectionId, target);
      destination?.scrollIntoView(immediate ? { block: "start" } : { block: "start", behavior: "instant" });
    }
    if (focusPending && target) focusPending = !focusAnchor(target);
  };
  const correct = () => align();
  // Match the bounded passport-link cadence; instant also respects reduced motion.
  const frame = alignOnNextFrame ? window.requestAnimationFrame(correct) : 0;
  const timers = [160, 480, 960, 1800].map((delay) => window.setTimeout(correct, delay));
  // Lazy sections above a deep anchor (reserves, charts) can keep growing past the
  // fixed cadence, so also re-align on every page-height change, for a bounded window.
  let pending = 0;
  const observer = typeof ResizeObserver === "undefined"
    ? null
    : new ResizeObserver(() => {
        window.cancelAnimationFrame(pending);
        pending = window.requestAnimationFrame(correct);
      });
  observer?.observe(document.body);
  // Chunk completion can mount another deferred child without changing the reserve's height.
  const mutations = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => {
    window.cancelAnimationFrame(pending);
    pending = window.requestAnimationFrame(correct);
  });
  mutations?.observe(document.body, { childList: true, subtree: true });
  const deadline = window.setTimeout(() => stop(), 15000);
  const stop = () => {
    cancelled = true;
    window.cancelAnimationFrame(frame);
    window.cancelAnimationFrame(pending);
    timers.forEach((timer) => window.clearTimeout(timer));
    window.clearTimeout(deadline);
    observer?.disconnect();
    mutations?.disconnect();
    window.removeEventListener("hashchange", stop);
    window.removeEventListener("popstate", stop);
    for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      window.removeEventListener(event, stop, true);
    }
  };
  // Never pull readers back after they take over navigation themselves.
  for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
    window.addEventListener(event, stop, { passive: true, capture: true });
  }
  window.addEventListener("hashchange", stop);
  window.addEventListener("popstate", stop);
  if (!alignOnNextFrame) align(true);
  return stop;
}
