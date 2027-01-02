import { searchTimelineEvents, searchTimelineExtent, searchTimelineRows } from "../lib/search-timeline.js";
import { trailDetailLevel } from "../lib/trail-detail.js";
import { recentHistoryCacheConfig } from "../lib/history-cache.js";
import { getLocalFaviconUrl } from "./utility.js";

const FALLBACK_ICON = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><g fill="none" stroke="#b9c9bf" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18M5 6h14M5 18h14"/></g></svg>'
);

export function createSearchTimeline({ onHighlight = () => {}, loadVisits = url => chrome.history.getVisits({ url }) } = {}) {
  const root = node("section", "search-timeline");
  root.setAttribute("aria-label", "Search results timeline");
  root.hidden = true;
  const toolbar = node("div", "search-timeline__toolbar");
  const range = node("span", "search-timeline__range");
  const controls = node("div", "search-timeline__controls");
  const plot = node("div", "search-timeline__plot");
  plot.tabIndex = 0;
  plot.setAttribute("role", "group");
  plot.setAttribute("aria-label", "Search chronology");
  const axis = node("div", "search-timeline__axis");
  const marksRoot = node("div", "search-timeline__marks");
  const preview = node("div", "search-timeline__preview");
  const previewText = node("span");
  const clearPin = button("×", "Clear timeline selection", () => { pinned = []; paintSelection(); });
  preview.append(previewText, clearPin);
  for (const [text, label, action] of [
    ["←", "Earlier", () => pan(-.25)], ["−", "Zoom out", () => zoom(1.7)],
    ["+", "Zoom in", () => zoom(1 / 1.7)], ["→", "Later", () => pan(.25)],
    ["Fit", "Fit search timeline", () => { adjusted = false; viewport = extent && { ...extent }; draw(); }]
  ]) controls.append(button(text, label, action));
  toolbar.append(range, controls);
  plot.append(axis, marksRoot);
  root.append(toolbar, plot, preview);
  let query = "", results = [], events = [], visits = new Map(), revision = 0;
  let viewport = null, extent = null, level, adjusted = false, pinned = [], hovered = [];
  let raf = 0;
  const icons = new Map();
  const observer = new ResizeObserver(scheduleDraw);
  observer.observe(plot);

  function scheduleDraw() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); });
  }

  function rebuild() {
    events = searchTimelineEvents(results, visits, { since: Date.now() - recentHistoryCacheConfig.horizonMs });
    extent = searchTimelineExtent(events);
    if (!adjusted || !viewport) viewport = extent && { ...extent };
    root.hidden = !extent;
    draw();
  }

  async function update(nextQuery, nextResults) {
    const ticket = ++revision;
    if (nextQuery !== query) {
      query = nextQuery; visits = new Map(); icons.clear();
      pinned = []; hovered = []; adjusted = false; level = undefined;
    }
    results = nextResults;
    rebuild();
    // Bound concurrent history calls, and reject results from an old query or
    // an invalidated history generation before touching visible state.
    const pending = results.filter(result => !visits.has(result.id));
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (index < pending.length && ticket === revision) {
        const result = pending[index++];
        try {
          const rows = await loadVisits(result.url);
          if (ticket !== revision) return;
          visits.set(result.id, Array.isArray(rows) ? rows : []);
        } catch { /* Keep only the known dated evidence when history is unavailable. */ }
      }
    }));
    if (ticket === revision) rebuild();
  }

  function clear() {
    revision++; query = ""; results = []; events = []; visits.clear(); icons.clear();
    pinned = []; hovered = []; viewport = null; extent = null; adjusted = false;
    root.hidden = true; marksRoot.replaceChildren(); paintSelection();
  }

  function changeViewport(start, span) {
    if (!extent) return;
    const full = extent.end - extent.start;
    span = Math.max(Math.min(60000, full), Math.min(full, span));
    start = Math.max(extent.start, Math.min(extent.end - span, start));
    viewport = { start, end: start + span }; adjusted = true; hovered = [];
    scheduleDraw();
  }
  function zoom(factor, anchor = .5) {
    if (!viewport) return;
    const span = viewport.end - viewport.start;
    const next = Math.max(60000, Math.min(extent.end - extent.start, span * factor));
    changeViewport(viewport.start + span * anchor - next * anchor, next);
  }
  function pan(fraction) {
    if (viewport) changeViewport(viewport.start + (viewport.end - viewport.start) * fraction, viewport.end - viewport.start);
  }

  plot.addEventListener("wheel", event => {
    if (!viewport || event.ctrlKey) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? plot.clientWidth : 1;
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || event.shiftKey) {
      pan((event.deltaX || event.deltaY) * scale / Math.max(1, plot.clientWidth));
    } else {
      const box = plot.getBoundingClientRect();
      zoom(Math.exp(Math.max(-.5, Math.min(.5, event.deltaY * scale * .002))), Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)));
    }
  }, { passive: false });
  root.addEventListener("keydown", event => {
    if (event.key === "Escape" && pinned.length) {
      pinned = []; hovered = []; paintSelection(); event.preventDefault(); event.stopPropagation();
    } else if (event.target === plot) {
      const actions = { "+": () => zoom(1 / 1.7), "=": () => zoom(1 / 1.7), "-": () => zoom(1.7),
        ArrowLeft: () => pan(-.25), ArrowRight: () => pan(.25), Home: () => { adjusted = false; viewport = { ...extent }; draw(); } };
      if (actions[event.key] && extent) { actions[event.key](); event.preventDefault(); }
    }
    // The list's arrow-key handler must not steal focus from chronology controls.
    if (event.key.startsWith("Arrow")) event.stopPropagation();
  });
  marksRoot.addEventListener("pointerleave", () => { hovered = []; paintSelection(); });
  marksRoot.addEventListener("focusout", event => {
    if (!marksRoot.contains(event.relatedTarget)) { hovered = []; paintSelection(); }
  });

  function icon(event) {
    let img = icons.get(event.id);
    if (!img) {
      img = node("img", "search-timeline__icon"); img.alt = "";
      img.addEventListener("error", () => { img.src = FALLBACK_ICON; }, { once: true });
      img.src = getLocalFaviconUrl(event.url, 32); icons.set(event.id, img);
    }
    return img;
  }

  function draw() {
    if (!viewport || root.hidden) return;
    const focusedIds = document.activeElement?.closest?.(".search-timeline__mark")?.dataset.eventIds;
    const width = Math.max(40, plot.clientWidth);
    level = trailDetailLevel(viewport.end - viewport.start, level);
    root.dataset.detail = level;
    range.textContent = `${date(viewport.start)} – ${date(viewport.end)}`;
    axis.replaceChildren();
    const ticks = Math.max(2, Math.min(5, Math.floor(width / 180)));
    for (let index = 0; index < ticks; index++) {
      const tick = node("span", "search-timeline__tick", tickDate(viewport.start + (viewport.end - viewport.start) * index / (ticks - 1), viewport.end - viewport.start));
      tick.style.left = `${index / (ticks - 1) * 100}%`;
      axis.append(tick);
    }
    const rows = searchTimelineRows(events, viewport, width, level);
    marksRoot.style.height = `${Math.max(1, rows.length) * 44}px`;
    root.dataset.rows = String(rows.length);
    const fragment = document.createDocumentFragment();
    for (const [row, marks] of rows.entries()) for (const mark of marks) {
      const first = mark.events[0], last = mark.events.at(-1);
      const target = button("", `${first.title} · ${first.kind} ${moment(first.timestamp)}${first !== last ? ` – ${moment(last.timestamp)}` : ""}`, () => {
        const ids = mark.events.map(event => event.id);
        pinned = sameIds(pinned, ids) ? [] : ids;
        hovered = []; paintSelection();
      });
      target.className = "search-timeline__mark";
      target.dataset.eventIds = JSON.stringify(mark.events.map(event => event.id));
      target.dataset.resultId = first.resultId;
      target.style.left = `${mark.center - mark.targetWidth / 2}px`;
      target.style.top = `${row * 44}px`;
      target.style.width = `${mark.targetWidth}px`;
      const intensity = Math.min(1, Math.log2(mark.events.length) / 5);
      target.style.setProperty("--mark-weight", `${1 + intensity * 2}px`);
      target.style.setProperty("--mark-border", intensity > .4 ? "var(--serp-route)" : "var(--serp-line)");
      target.append(icon(first));
      const hover = () => { hovered = mark.events.map(event => event.id); paintSelection(); };
      target.addEventListener("pointerenter", hover); target.addEventListener("focus", hover);
      fragment.append(target);
    }
    marksRoot.replaceChildren(fragment);
    if (focusedIds) {
      const ids = JSON.parse(focusedIds);
      const replacement = [...marksRoot.children].find(mark => JSON.parse(mark.dataset.eventIds).some(id => ids.includes(id)));
      (replacement || plot).focus({ preventScroll: true });
    }
    paintSelection();
  }

  function paintSelection() {
    const selected = new Set(pinned);
    const inspected = new Set(hovered.length ? hovered : pinned);
    const active = events.filter(event => inspected.has(event.id));
    for (const mark of marksRoot.children) {
      const ids = JSON.parse(mark.dataset.eventIds);
      mark.setAttribute("aria-pressed", String(ids.some(id => selected.has(id))));
      mark.classList.toggle("is-inspected", ids.some(id => inspected.has(id)));
    }
    previewText.textContent = active.length ? `${active[0].title} · ${active[0].kind} ${moment(active[0].timestamp)}${active.length > 1 ? ` – ${moment(active.at(-1).timestamp)}` : ""}` : "";
    clearPin.hidden = !pinned.length;
    onHighlight(new Set(active.map(event => event.resultId)), new Set(events.filter(event => selected.has(event.id)).map(event => event.resultId)));
  }

  function highlightResult(id) {
    hovered = id ? events.filter(event => event.resultId === id).map(event => event.id) : [];
    paintSelection();
  }
  function historyRemoved(info) {
    visits.clear(); pinned = []; hovered = [];
    // Do not redisplay a stale last-visit fallback during the async refresh.
    results = results.map(result => info.allHistory || info.urls?.includes(result.url)
      ? { ...result, historyLastVisitedAt: 0 } : result);
    if (query) void update(query, results);
  }
  globalThis.chrome?.history?.onVisitRemoved?.addListener(historyRemoved);
  function destroy() {
    clear(); observer.disconnect(); cancelAnimationFrame(raf);
    globalThis.chrome?.history?.onVisitRemoved?.removeListener(historyRemoved);
  }
  return { root, update, clear, highlightResult, destroy,
    getState: () => ({ query, viewport, level, pinned: [...pinned], events: events.map(event => ({ ...event })) }) };
}

function node(tag, className = "", text = "") {
  const element = document.createElement(tag); element.className = className; element.textContent = text; return element;
}
function button(text, label, action) {
  const target = node("button", "", text); target.type = "button";
  target.setAttribute("aria-label", label); target.title = label; target.addEventListener("click", action); return target;
}
function sameIds(a, b) { return a.length === b.length && a.every(id => b.includes(id)); }
function date(timestamp) { return new Date(timestamp).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" }); }
function moment(timestamp) { return new Date(timestamp).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); }
function tickDate(timestamp, span) {
  return span <= 24 * 3600000 ? new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : new Date(timestamp).toLocaleDateString([], { month: "short", day: "numeric" });
}
