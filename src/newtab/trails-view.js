/**
 * Window trails are a projection of browsing-trails, never a second history store.
 * Hover previews; selection pins; zoom only moves the viewport. All browser
 * actions leave through callbacks and require an explicit Open/Switch action.
 */
import { packTrailSegments } from "../lib/trail-layout.js";
import { buildTrailMarks, trailDetailLevel } from "../lib/trail-detail.js";

const MIN_SPAN = 60 * 1000;
const COLORS = ["#9ff7d2", "#c3c6ff", "#ffcbaf", "#e0e8aa", "#a9ddf2"];
const time = value => value == null ? "Open tab" : new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const date = value => new Date(value).toLocaleDateString([], { month: "short", day: "numeric" });
const fullTime = value => value == null ? "Open tab" : new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const laneLabel = lane => lane?.type === "history" ? "Browsing history"
    : lane?.startTime != null ? time(lane.startTime) : lane?.focused ? "This window" : "Open window";
const durationLabel = events => {
    const times = events.map(event => event.timestamp).filter(value => value != null);
    if (!times.length) return "Open tabs";
    const minutes = Math.round((Math.max(...times) - Math.min(...times)) / 60000);
    if (minutes < 1) return "Brief visit";
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
};
const dateRangeLabel = events => {
    const times = events.map(event => event.timestamp).filter(value => value != null);
    if (!times.length) return "Open tabs";
    const first = Math.min(...times), last = Math.max(...times);
    const options = { month: "short", day: "numeric" };
    if (new Date(first).getFullYear() !== new Date(last).getFullYear()) options.year = "numeric";
    const format = value => new Date(value).toLocaleDateString([], options);
    return format(first) === format(last) ? format(first) : `${format(first)} — ${format(last)}`;
};
const applyIntensity = (node, events) => {
    const strength = Math.min(1, Math.log2(Math.max(1, events.length)) / 6);
    node.style.setProperty("--activity-border", `${1 + strength * 2}px`);
    node.style.setProperty("--activity-strength", `${40 + strength * 60}%`);
};
const domain = url => { try { return new URL(url).hostname || new URL(url).protocol; } catch { return "Page"; } };
const siteRepresentatives = events => {
    const sites = new Map();
    for (const event of events) {
        const host = domain(event.url);
        if (!sites.has(host)) sites.set(host, event);
        if (sites.size === 4) break;
    }
    return [...sites.values()];
};
const describeEvents = events => {
    if (events.length === 1) return events[0].title || domain(events[0].url);
    const sites = siteRepresentatives(events);
    return sites.slice(0, 3).map(event => domain(event.url)).join(" · ") + (sites.length > 3 ? " …" : "");
};
const eventTimeRange = events => {
    const times = events.map(event => event.timestamp).filter(value => value != null);
    if (!times.length) return "Open tabs";
    const first = Math.min(...times), last = Math.max(...times);
    return first === last ? fullTime(first) : `${fullTime(first)} – ${fullTime(last)}`;
};
const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
};
const button = (text, action, callback, className = "") => {
    const node = el("button", className, text);
    node.type = "button";
    if (action) node.dataset.action = action;
    node.addEventListener("click", callback);
    return node;
};
const favicon = event => {
    const holder = el("span", "trails-icon");
    holder.setAttribute("aria-hidden", "true");
    // Use Chrome's local favicon cache; never send browsing URLs to a CDN.
    if (typeof chrome !== "undefined" && chrome.runtime?.getURL) {
        const url = new URL(chrome.runtime.getURL("/_favicon/"));
        url.searchParams.set("pageUrl", event.url);
        url.searchParams.set("size", "32");
        const img = el("img");
        img.alt = "";
        img.loading = "lazy";
        img.src = url.href;
        img.addEventListener("error", () => img.remove(), { once: true });
        img.addEventListener("load", () => holder.classList.add("is-loaded"), { once: true });
        holder.append(img);
    }
    return holder;
};
const EVIDENCE_LABELS = {
    "current-tab-last-activity": "Last recorded tab activity", "tab-history": "Recorded tab history",
    "tab-navigation": "Recorded navigation", "tab-activity": "Recorded tab activity",
    "tab-activity-navigation-context": "Tab activity matched to its preceding navigation",
    "chrome-history": "Browser history", "current-tab-window": "Current window membership",
    "recorded-window": "Recorded window membership", "unknown-window": "Window not recorded"
};
const readableEvidence = evidence => {
    if (Array.isArray(evidence)) return evidence.map(item => typeof item === "string" ? (EVIDENCE_LABELS[item] || item) : EVIDENCE_LABELS[item?.origin] || EVIDENCE_LABELS[item?.attribution] || item?.type || item?.kind).filter(Boolean).join(", ");
    if (typeof evidence === "string") return evidence;
    return evidence?.type || evidence?.attribution || "Recorded activity";
};

export function createTrailsView(root, { onFocusWindow, onRefresh, onRangeChange } = {}) {
    let model = { lanes: [], events: [], activities: [], links: [], extent: {} };
    let eventById = new Map();
    let activityById = new Map();
    let viewport = null;
    let followBounds = true;
    let pendingRangeFit = false;
    let hasLoadedModel = false;
    let selection = null;
    let hoverIds = [];
    let grouping = "windows";
    let detailLevel;
    let rangeDays = 7;
    let loading = true;
    let error = null;
    let pageLimit = 40;
    let laneLimit = 40;
    let destroyed = false;
    let resizeFrame = null;
    let wheelFrame = null;
    let lastWidth = 0;
    let preview;
    let status;
    let drag = null;
    const faviconCache = new Map();
    let usedFavicons = new Set();
    function faviconFor(event, key) {
        usedFavicons.add(key);
        let cached = faviconCache.get(key);
        if (!cached || cached.url !== event.url) {
            cached = { url: event.url, node: favicon(event) };
            faviconCache.set(key, cached);
        }
        return cached.node;
    }
    const shell = el("div", "trails");
    root.replaceChildren(shell);

    function bounds() {
        const end = Number(model.extent?.endTime) || Date.now();
        const start = Number(model.extent?.startTime) || end - 86400000;
        return { start: Math.min(start, end - MIN_SPAN), end };
    }
    function clampViewport(start, end) {
        const full = bounds();
        const span = Math.min(full.end - full.start, Math.max(MIN_SPAN, end - start));
        start = Math.max(full.start, Math.min(start, full.end - span));
        return { start, end: start + span };
    }
    function moveViewport(start, end, defer = false) {
        viewport = clampViewport(start, end);
        const full = bounds();
        followBounds = Math.abs(viewport.start - full.start) < 1 && Math.abs(viewport.end - full.end) < 1;
        if (defer) {
            wheelFrame ||= requestAnimationFrame(() => { wheelFrame = null; render(); });
        } else render();
    }
    function zoom(factor) {
        const center = (viewport.start + viewport.end) / 2;
        const half = (viewport.end - viewport.start) * factor / 2;
        moveViewport(center - half, center + half);
    }
    function pan(direction) {
        const delta = (viewport.end - viewport.start) * .4 * direction;
        moveViewport(viewport.start + delta, viewport.end + delta);
    }
    function choose(next) {
        selection = next;
        pageLimit = 40;
        hoverIds = [];
        render();
        status.textContent = next ? "Selection pinned." : "Selection cleared.";
    }
    function selectedEvents() {
        if (!selection) return model.events;
        if (selection.kind === "event") return model.events.filter(event => event.id === selection.id);
        if (selection.kind === "activity") return model.events.filter(event => event.activityId === selection.id);
        if (selection.kind === "lane") return model.events.filter(event => event.laneId === selection.id);
        const ids = new Set(selection.ids || []);
        return model.events.filter(event => ids.has(event.id));
    }
    function detailEvents() {
        if (selection?.kind === "event") {
            const selected = eventById.get(selection.id);
            if (selected?.activityId) return model.events.filter(event => event.activityId === selected.activityId);
        }
        return selectedEvents();
    }
    function isSelected(event) {
        if (!selection) return false;
        if (selection.kind === "event") return selection.id === event.id;
        if (selection.kind === "activity") return selection.id === event.activityId;
        if (selection.kind === "lane") return selection.id === event.laneId;
        return selection.ids?.includes(event.id);
    }
    function previewEvents(events) {
        hoverIds = events.map(event => event.id);
        const ids = new Set(hoverIds);
        shell.querySelectorAll("[data-event-ids]").forEach(node => {
            node.classList.toggle("is-preview", node.dataset.eventIds.split(" ").some(id => ids.has(id)));
        });
        if (!preview) return;
        preview.replaceChildren();
        const shown = events.length ? events : selection ? selectedEvents()
            : model.events.filter(event => event.timestamp == null || (event.timestamp >= viewport.start && event.timestamp <= viewport.end));
        preview.hidden = !shown.length;
        if (!shown.length) return;
        const icons = el("span", "trails-preview-icons");
        for (const event of siteRepresentatives(shown).slice(0, 3)) icons.append(faviconFor(event, `preview:${event.id}`));
        preview.append(icons, el("strong", "", describeEvents(shown)), el("span", "trails-meta", eventTimeRange(shown)));
    }
    function bindPreview(node, events) {
        node.dataset.eventIds = events.map(event => event.id).join(" ");
        node.addEventListener("pointerenter", () => previewEvents(events));
        node.addEventListener("pointerleave", () => previewEvents([]));
        node.addEventListener("focus", () => previewEvents(events));
        node.addEventListener("blur", () => previewEvents([]));
    }
    function action(text, name, callback, className) {
        return button(text, name, callback, className);
    }
    function renderHeading() {
        const heading = el("div", "trails-heading");
        const copy = el("div", "trails-heading-copy");
        copy.append(el("h1", "", "Trails"), el("p", "trails-subtitle", "Find your way back through the things you were doing."));
        heading.append(copy);
        shell.append(heading);
    }
    function renderToolbar() {
        const bar = el("div", "trails-toolbar");
        const groupingControls = el("div", "trails-control-group");
        groupingControls.setAttribute("aria-label", "Timeline grouping");
        for (const [key, label] of [["windows", "Windows"], ["activities", "Activities"]]) {
            const control = action(label, `group-${key}`, () => { grouping = key; laneLimit = 40; render(); });
            control.setAttribute("aria-label", `Group by ${key}`);
            control.setAttribute("aria-pressed", String(grouping === key));
            groupingControls.append(control);
        }
        const zoomControls = el("div", "trails-control-group trails-zoom");
        for (const [label, name, title, callback] of [
            ["←", "earlier", "Earlier", () => pan(-1)],
            ["−", "zoom-out", "Zoom out", () => zoom(2)],
            ["+", "zoom-in", "Zoom in", () => zoom(.5)],
            ["→", "later", "Later", () => pan(1)],
            ["Fit", "fit", "Fit timeline", () => { viewport = bounds(); followBounds = true; render(); }]
        ]) {
            const control = action(label, name, callback);
            control.setAttribute("aria-label", title);
            control.title = title;
            if (name === "zoom-in") control.disabled = viewport.end - viewport.start <= MIN_SPAN;
            zoomControls.append(control);
        }
        const period = el("div", "trails-control-group");
        const label = el("label", "", "History");
        label.htmlFor = "trails-range";
        const select = el("select");
        select.id = "trails-range";
        for (const [value, name] of [[1, "Past 24 hours"], [7, "Past 7 days"], [30, "Past 30 days"]]) {
            const option = el("option", "", name);
            option.value = value;
            option.selected = rangeDays === value;
            select.append(option);
        }
        select.addEventListener("change", () => {
            rangeDays = Number(select.value);
            // The controller first republishes old data as loading. Fit only
            // when the accepted collection for this range has completed.
            pendingRangeFit = true;
            onRangeChange?.(rangeDays);
        });
        const refresh = action("Refresh", "refresh", () => onRefresh?.());
        refresh.setAttribute("aria-label", "Refresh trails");
        refresh.disabled = loading;
        period.append(label, select, refresh);
        bar.append(groupingControls, zoomControls, period);
        shell.append(bar);
    }
    function trailSegments() {
        const result = grouping === "windows"
            ? model.lanes.map(lane => ({ ...lane, label: laneLabel(lane), events: model.events.filter(event => event.laneId === lane.id) }))
            : model.activities.map(activity => ({
            id: activity.id, label: activity.label, type: "activity", activity,
            events: model.events.filter(event => event.activityId === activity.id)
        }));
        const ungrouped = grouping === "windows" ? [] : model.events.filter(event => !event.activityId);
        if (ungrouped.length) result.push({ id: "ungrouped", label: "Other recorded activity", type: "ungrouped", events: ungrouped });
        return result.filter(segment => segment.events.length).map(segment => {
            const times = segment.events.map(event => event.timestamp).filter(value => value != null);
            return {
                ...segment,
                startTime: segment.startTime ?? (times.length ? Math.min(...times) : null),
                endTime: segment.open && times.length ? bounds().end : times.length ? Math.max(...times) : null,
                separate: segment.type === "history" || segment.type === "ungrouped"
                    || segment.events.some(event => event.timestamp == null)
            };
        });
    }
    function renderEventMark(events, left, parent, presentation) {
        const representative = events.find(isSelected) || events.find(event => event.active) || events.at(-1);
        const label = describeEvents(events);
        const mark = action("", "", () => choose(events.length === 1 ? { kind: "event", id: representative.id } : { kind: "events", ids: events.map(event => event.id), label }), "trails-event");
        mark.dataset.eventId = representative.id;
        mark.dataset.key = `mark-${representative.id}`;
        mark.title = `${label} · ${eventTimeRange(events)}`;
        mark.setAttribute("aria-label", mark.title);
        const selectedCount = events.filter(isSelected).length;
        mark.setAttribute("aria-pressed", String(selectedCount === events.length));
        mark.classList.toggle("is-selected", selectedCount === events.length);
        mark.classList.toggle("is-partial", selectedCount > 0 && selectedCount < events.length);
        if (selectedCount && events.length > 1) mark.setAttribute("aria-label", `${mark.title} · includes your pinned selection`);
        mark.classList.toggle("is-open", events.some(event => event.open));
        if (presentation?.level === "overview") {
            mark.classList.add("trails-summary");
            mark.style.width = `${presentation.targetWidth}px`;
            mark.style.setProperty("--summary-span", `${Math.max(16, presentation.spanWidth)}px`);
        }
        mark.append(faviconFor(representative, `timeline:${representative.id}`));
        mark.classList.toggle("is-cluster", events.length > 1);
        applyIntensity(mark, events);
        if (left != null) mark.style.left = `${left}%`;
        bindPreview(mark, events);
        parent.append(mark);
    }
    function renderTimeline() {
        const frame = el("section", "trails-timeline-frame");
        frame.setAttribute("aria-label", "Favicon timeline");
        const scroll = el("div", "trails-timeline-scroll");
        const timeline = el("div", "trails-timeline");
        timeline.tabIndex = 0;
        timeline.setAttribute("role", "region");
        timeline.setAttribute("aria-label", "Browsing timeline. Scroll sideways to pan; scroll up or down to zoom. Left and right arrows pan; plus and minus zoom; Home fits the timeline.");
        timeline.addEventListener("keydown", event => {
            if (event.target !== timeline) return;
            const actions = { ArrowLeft: () => pan(-1), ArrowRight: () => pan(1), "+": () => zoom(.5), "=": () => zoom(.5), "-": () => zoom(2), Home: () => { viewport = bounds(); followBounds = true; render(); } };
            if (actions[event.key]) { event.preventDefault(); actions[event.key](); shell.querySelector(".trails-timeline")?.focus({ preventScroll: true }); }
        });
        const hasUndated = model.events.some(event => event.timestamp == null);
        timeline.classList.toggle("has-undated", hasUndated);
        const axisRow = el("div", "trails-axis-row");
        const axis = el("div", "trails-axis");
        const span = viewport.end - viewport.start;
        detailLevel = trailDetailLevel(span, detailLevel);
        timeline.dataset.detailLevel = detailLevel;
        const width = Math.max(680, shell.clientWidth - 2) - (hasUndated ? 148 : 48);
        const tickIntervals = width < 550 ? 2 : 4;
        for (let i = 0; i <= tickIntervals; i++) {
            const timestamp = viewport.start + span * i / tickIntervals;
            const tick = el("span", "trails-tick", span >= 4 * 86400000 ? date(timestamp) : time(timestamp));
            if (span > 86400000 && span < 4 * 86400000) tick.prepend(el("span", "trails-tick-date", date(timestamp)));
            tick.style.left = `${i * 100 / tickIntervals}%`;
            tick.title = fullTime(timestamp);
            axis.append(tick);
        }
        axisRow.append(axis);
        if (hasUndated) axisRow.append(el("div", "trails-undated-label", "Open tabs"));
        timeline.append(axisRow);
        const x = timestamp => Math.max(0, Math.min(100, (timestamp - viewport.start) / span * 100));
        const bins = Math.max(4, Math.floor(width / 44));
        const full = bounds();
        const fitPixel = (full.end - full.start) / width;
        const allRows = packTrailSegments(trailSegments(), { gap: 44 * fitPixel, minSpan: 0 });
        for (const [index, packed] of allRows.slice(0, laneLimit).entries()) {
            const lane = el("div", "trails-lane");
            lane.dataset.row = index;
            const track = el("div", "trails-track");
            const undated = el("div", "trails-undated");
            for (const row of packed) {
                const undatedEvents = row.events.filter(event => event.timestamp == null);
                const intersects = row.startTime != null && row.startTime <= viewport.end && row.endTime >= viewport.start;
                if (!intersects && !undatedEvents.length) continue;
                const segmentNode = el("div", "trails-segment");
                segmentNode.dataset.laneId = row.id;
                segmentNode.style.setProperty("--lane-color", COLORS[[...row.id].reduce((sum, character) => sum + character.charCodeAt(0), 0) % COLORS.length]);
                const start = row.startTime == null ? 0 : x(row.startTime);
                const end = row.endTime == null ? 100 : x(row.endTime);
                segmentNode.style.setProperty("--segment-start", `${start}%`);
                segmentNode.style.setProperty("--segment-end", `${100 - end}%`);
                segmentNode.classList.toggle("is-open", Boolean(row.open));
                segmentNode.classList.toggle("is-undated", row.startTime == null);
                const labelText = row.type === "window" && row.startTime != null
                    ? `${date(row.startTime)} · ${time(row.startTime)}` : row.label;
                const select = action("", "", () => choose(row.type === "activity" ? { kind: "activity", id: row.id } : row.type === "ungrouped" ? { kind: "events", ids: row.events.map(event => event.id), label: row.label } : { kind: "lane", id: row.id }), "trails-segment-label");
                select.append(el("span", "", labelText));
                select.dataset.key = `lane-${row.id}`;
                select.classList.toggle("is-selected", selection?.id === row.id);
                select.title = row.type === "window" && row.startTime != null
                    ? `Window activity from ${fullTime(row.startTime)}${row.focused ? " · current window" : ""}`
                    : `${row.label} · ${dateRangeLabel(row.events)}`;
                select.setAttribute("aria-label", select.title);
                select.setAttribute("aria-pressed", String(selection?.id === row.id));
                select.style.left = `clamp(0px, ${start}%, calc(100% - 40px))`;
                const labelWidth = row.separate ? width : Math.max(40, (end - start) / 100 * width);
                if (row.separate) {
                    select.style.left = "0";
                    select.style.maxWidth = "100%";
                }
                select.style.width = `${labelWidth}px`;
                // Short intervals keep their accessible target and tooltip;
                // text appears only when it fits, never as clipped initials.
                select.classList.toggle("is-compact", labelWidth < 180);
                segmentNode.append(select);
                const visible = row.events.filter(event => event.timestamp != null && event.timestamp >= viewport.start && event.timestamp <= viewport.end).sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
                const segments = [];
                for (const event of visible) {
                    const previous = segments.at(-1);
                    if (event.activityId && previous?.id === event.activityId) previous.events.push(event);
                    else segments.push({ id: event.activityId, events: [event] });
                }
                const occupiedBands = new Set();
                for (const segment of segments) {
                    if (detailLevel === "overview") break;
                    if (!segment.id) continue;
                    const bandBucket = Math.min(bins - 1, Math.floor(x(segment.events[0].timestamp) / 100 * bins));
                    if (occupiedBands.has(bandBucket) && selection?.id !== segment.id) continue;
                    const activity = activityById.get(segment.id);
                    const start = x(segment.events[0].timestamp);
                    const end = x(segment.events.at(-1).timestamp);
                    // Short stretches communicate through the favicon border. Only
                    // draw a connecting span when it has actual horizontal extent.
                    if ((end - start) / 100 * width < 44) continue;
                    occupiedBands.add(bandBucket);
                    const band = action("", "", () => choose({ kind: "activity", id: segment.id }), "trails-activity");
                    band.dataset.activityId = segment.id;
                    band.dataset.key = `activity-${row.id}-${segment.events[0].id}`;
                    band.style.left = `${start}%`;
                    band.style.width = `${end - start}%`;
                    band.title = `${activity?.label || "Activity"} · ${durationLabel(segment.events)}`;
                    applyIntensity(band, segment.events);
                    band.setAttribute("aria-label", band.title);
                    // Dense bands have equivalent, full-sized activity controls below.
                    band.tabIndex = -1;
                    band.classList.toggle("is-selected", selection?.id === segment.id || eventById.get(selection?.id)?.activityId === segment.id);
                    bindPreview(band, segment.events);
                    segmentNode.append(band);
                }
                for (const mark of buildTrailMarks(row.events, { ...viewport, width, level: detailLevel })) {
                    renderEventMark(mark.events, mark.center / width * 100, segmentNode, { ...mark, level: detailLevel });
                }
                if (undatedEvents.length) renderEventMark(undatedEvents, null, undated);
                track.append(segmentNode);
            }
            lane.append(track);
            if (hasUndated) lane.append(undated);
            timeline.append(lane);
        }
        // Dragging the bare axis/track pans. Controls retain their click meaning.
        timeline.addEventListener("pointerdown", event => {
            if (!event.target.closest(".trails-axis, .trails-track") || event.target.closest("button") || event.button !== 0) return;
            drag = { x: event.clientX, start: viewport.start, end: viewport.end, width, pointerId: event.pointerId };
            timeline.setPointerCapture(event.pointerId);
        });
        timeline.addEventListener("pointerup", event => {
            if (!drag || drag.pointerId !== event.pointerId) return;
            const delta = (drag.x - event.clientX) / drag.width * (drag.end - drag.start);
            const previous = drag;
            drag = null;
            if (Math.abs(event.clientX - previous.x) > 4) moveViewport(previous.start + delta, previous.end + delta);
        });
        timeline.addEventListener("pointercancel", () => { drag = null; });
        timeline.addEventListener("lostpointercapture", () => { drag = null; });
        scroll.append(timeline);
        preview = el("div", "trails-preview");
        frame.append(scroll, preview);
        shell.append(frame);
        if (allRows.length > laneLimit) {
            const more = action("Show more trails", "more-lanes", () => { laneLimit += 40; render(); }, "trails-more");
            shell.append(more);
        }
        previewEvents([]);
        const explainer = el("div", "trails-explainer");
        const legend = el("span");
        const levelLabels = { overview: "Overview", activities: "Activities", visits: "Visits" };
        legend.append(el("span", "trails-detail-level", levelLabels[detailLevel]), document.createTextNode(" · "), el("span", "trails-legend-dot"), document.createTextNode("Open tab · stronger borders show more activity"));
        explainer.append(el("span", "trails-range-label", `${fullTime(viewport.start)} — ${fullTime(viewport.end)}`), legend);
        shell.append(explainer);
    }
    function selectionLabel() {
        if (!selection) return "Recent pages";
        if (selection.kind === "event") return activityById.get(eventById.get(selection.id)?.activityId)?.label || "Selected page";
        if (selection.kind === "activity") return activityById.get(selection.id)?.label || "Selected activity";
        if (selection.kind === "lane") return laneLabel(model.lanes.find(lane => lane.id === selection.id));
        return selection.label || "Selected events";
    }
    function renderDetails() {
        const detail = el("section", "trails-detail");
        detail.setAttribute("aria-label", "Trail details");
        const pages = el("div");
        const header = el("div", "trails-detail-header");
        const title = el("div", "trails-detail-title");
        const events = [...detailEvents()].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0) || a.id.localeCompare(b.id));
        title.append(el("h2", "", selectionLabel()), el("p", "trails-meta", `${selection?.kind === "event" || selection?.kind === "activity" ? durationLabel(events) : dateRangeLabel(events)}${selection ? " · Pinned" : ""}`));
        header.append(title);
        if (selection) header.append(action("Clear selection", "clear-selection", () => choose(null)));
        pages.append(header);
        const list = el("ol", "trails-page-list");
        for (const event of events.slice(0, pageLimit)) {
            const row = el("li", "trails-page");
            row.dataset.eventId = event.id;
            const icon = el("div", "trails-page-icon");
            icon.append(faviconFor(event, `page:${event.id}`));
            const copy = el("div");
            const inspect = action(event.title || event.url, "", () => choose({ kind: "event", id: event.id }), "trails-page-title");
            inspect.dataset.key = `page-${event.id}`;
            inspect.classList.toggle("is-selected", selection?.kind === "event" && selection.id === event.id);
            inspect.setAttribute("aria-pressed", String(selection?.kind === "event" && selection.id === event.id));
            const meta = el("div", "trails-page-meta");
            meta.append(el("span", "", domain(event.url)), el("span", "", fullTime(event.timestamp)));
            if (event.open) meta.append(el("span", "", "Open tab"));
            copy.append(inspect, meta);
            row.append(icon, copy);
            bindPreview(inspect, [event]);
            row.dataset.eventIds = event.id;
            list.append(row);
        }
        pages.append(list);
        if (!events.length) pages.append(el("p", "trails-meta", "This selection is outside the loaded history. Expand the history range or clear the selection."));
        if (events.length > pageLimit) pages.append(action(`Show more (${events.length - pageLimit} remaining)`, "show-more", () => { pageLimit += 40; render(); }, "trails-more"));
        const inspector = el("aside", "trails-inspector");
        inspector.id = "trails-inspector";
        inspector.setAttribute("aria-label", "Selection details");
        renderInspector(inspector);
        detail.append(pages, inspector);
        shell.append(detail);
    }
    function renderInspector(inspector) {
        const selected = selection?.kind === "event" ? eventById.get(selection.id) : null;
        const activity = activityById.get(selection?.kind === "activity" ? selection.id : selected?.activityId);
        const lane = selection?.kind === "lane" ? model.lanes.find(item => item.id === selection.id) : null;
        inspector.append(el("h2", "", selected ? "Pinned page" : activity ? "Activity context" : lane ? "Window context" : "Activities"));
        if (selected) {
            inspector.append(el("h3", "", selected.title || selected.url), el("p", "trails-meta", selected.url));
            inspector.append(el("p", "", `${fullTime(selected.timestamp)} · ${{ current: "Current tab", navigation: "Navigation", focus: "Tab focus", departure: "Left tab", visit: "Browser visit" }[selected.kind] || "Recorded visit"}`));
            const outside = selected.timestamp != null && (selected.timestamp < viewport.start || selected.timestamp > viewport.end);
            if (outside) {
                inspector.append(el("p", "trails-meta", "Pinned page is outside the visible timeline."));
                inspector.append(action("Show on timeline", "reveal-selection", () => {
                    const span = viewport.end - viewport.start;
                    moveViewport(selected.timestamp - span / 2, selected.timestamp + span / 2);
                }));
            }
            if (readableEvidence(selected.evidence)) inspector.append(el("p", "trails-meta", `Evidence: ${readableEvidence(selected.evidence).replaceAll("-", " ")}`));
        }
        if (activity) {
            const container = el("div", "trails-relation");
            const select = action(activity.label || "Activity", "", () => choose({ kind: "activity", id: activity.id }));
            select.dataset.key = `inspect-activity-${activity.id}`;
            select.dataset.activityId = activity.id;
            container.append(select, el("span", "trails-meta", durationLabel(model.events.filter(event => event.activityId === activity.id))));
            inspector.append(container);
        }
        const relevantWindows = lane ? [lane] : [...new Set((selected ? [selected] : selectedEvents()).map(event => event.windowId))].map(id => model.lanes.find(item => item.windowId === id && item.type === "window")).filter(Boolean);
        if (selection && relevantWindows.length) {
            const actions = el("div", "trails-inspector-actions");
            for (const windowLane of relevantWindows.filter(item => item.open).slice(0, 8)) {
                const switcher = action(`Switch to window · ${laneLabel(windowLane)}`, "", () => onFocusWindow?.(windowLane.windowId));
                switcher.dataset.windowId = windowLane.windowId;
                switcher.dataset.key = `window-${windowLane.windowId}`;
                actions.append(switcher);
            }
            inspector.append(actions);
        }
        if (lane?.description) inspector.append(el("p", "trails-meta", lane.description));
        if (selected) {
            const connections = model.links.filter(link => link.source === selected.id || link.target === selected.id);
            inspector.append(el("h3", "", "Connected pages"));
            if (!connections.length) inspector.append(el("p", "trails-meta", "No recorded connection for this event."));
            for (const link of connections.slice(0, 12)) {
                const neighbor = eventById.get(link.source === selected.id ? link.target : link.source);
                if (!neighbor) continue;
                const relation = el("div", "trails-relation");
                const control = action(neighbor.title || domain(neighbor.url), "", () => choose({ kind: "event", id: neighbor.id }));
                control.dataset.key = `related-${neighbor.id}`;
                bindPreview(control, [neighbor]);
                const types = (link.types || [link.type || "Recorded relationship"]).map(type => ({ spawn: "Tab opening", referrer: "Recorded referral", temporal: "Nearby in time (inferred)" }[type] || type)).join(" · ");
                relation.append(control, el("span", "trails-relation-kind", types));
                inspector.append(relation);
            }
            if (connections.length > 12) inspector.append(el("p", "trails-meta", `${connections.length - 12} more connections in this activity.`));
        } else {
            const related = selection ? new Set(selectedEvents().map(event => event.activityId)) : null;
            const activities = model.activities.filter(item => !related || related.has(item.id));
            for (const item of activities.slice(0, 12)) {
                if (item.id === activity?.id) continue;
                const relation = el("div", "trails-relation");
                const control = action(item.label || "Activity", "", () => choose({ kind: "activity", id: item.id }));
                control.dataset.activityId = item.id;
                control.dataset.key = `list-activity-${item.id}`;
                relation.append(control, el("span", "trails-relation-kind", durationLabel(model.events.filter(event => event.activityId === item.id))));
                inspector.append(relation);
            }
            if (activities.length > 12) inspector.append(action("See all activity lanes", "all-activities", () => { grouping = "activities"; render(); shell.querySelector(".trails-timeline-frame")?.scrollIntoView({ behavior: "instant", block: "start" }); }));
        }
    }
    function renderCoverage() {
        const coverage = el("details", "trails-coverage");
        coverage.append(el("summary", "", "About this trail · recorded history, window membership & activity grouping"));
        coverage.append(el("p", "", "Window segments collect the recorded trails of tabs currently in each window. Rows are unlabeled layout space: non-overlapping segments share a row. Start labels identify available recorded activity, not an unrecorded window creation time. Past window positions are shown only when recorded; moving a tab does not prove where its earlier visits happened."));
        coverage.append(el("p", "", "Other browser history stays in its own lane. Activities use recorded navigation relationships and nearby activity; they are inferred groups you can inspect, not named tasks. At wide scales, activity bands summarize the visible stretches; the Activities view and page list expose every loaded group. Open tabs without a timestamp appear beside the timeline."));
        coverage.append(el("p", "", "Tab and activity histories are bounded. This view shows available records, not a complete replay of every past browser state. Border weight and color show relative activity. Connecting spans follow time; select a favicon or span to read its pages."));
        if (model.coverage?.omittedEventCount) coverage.append(el("p", "", `${model.coverage.omittedEventCount} older events were omitted from this bounded view.`));
        const collection = model.coverage?.collection;
        if (collection) {
            coverage.append(el("p", "", `History collection covers up to ${collection.historyLimit || 500} URLs and ${collection.visitLimit || 64} visits per URL over ${collection.days || rangeDays} days. Relationship evidence uses the most recent ${collection.relationshipHorizonHours || 24} hours.`));
            if (collection.historyAtLimit || collection.cappedUrls || model.coverage?.truncated) coverage.append(el("p", "", "This history reached a collection limit. Some older records are omitted; narrow the history range to explore a smaller stretch."));
            if (collection.historyAvailable === false) coverage.append(el("p", "", "Browser history is unavailable. These trails show the available Tabtopia records."));
            if (collection.backgroundAvailable === false) coverage.append(el("p", "", "Current window state is unavailable. Refresh to try reconnecting to Tabtopia."));
            if (collection.visitFailures) coverage.append(el("p", "", `Visit details could not be loaded for ${collection.visitFailures} URLs.`));
        }
        if (Array.isArray(model.coverage?.notes)) for (const note of model.coverage.notes) coverage.append(el("p", "", note));
        shell.append(coverage);
    }
    function render() {
        if (destroyed) return;
        const focused = document.activeElement;
        const focusKey = shell.contains(focused) ? focused.dataset?.key || focused.dataset?.action || focused.id : null;
        const focusedEventIds = shell.contains(focused) ? focused.dataset?.eventIds?.split(" ") : null;
        const scrollLeft = shell.querySelector(".trails-timeline-scroll")?.scrollLeft || 0;
        const coverageOpen = shell.querySelector(".trails-coverage")?.open || false;
        usedFavicons = new Set();
        shell.replaceChildren();
        viewport ||= bounds();
        renderHeading();
        renderToolbar();
        status = el("div", "trails-status", loading ? (model.events.length ? "Refreshing recorded activity…" : "Loading recorded activity…") : "");
        if (!loading && (model.coverage?.truncated || model.coverage?.collection?.historyAtLimit || model.coverage?.collection?.cappedUrls)) status.textContent = "Showing bounded history. Collection limits and coverage are listed below.";
        if (!loading && (model.coverage?.collection?.historyAvailable === false || model.coverage?.collection?.backgroundAvailable === false || model.coverage?.collection?.visitFailures)) status.textContent = "Some browsing sources are unavailable. Available records are shown; see coverage below.";
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        shell.append(status);
        root.setAttribute("aria-busy", String(loading));
        if (error) {
            const notice = el("div", "trails-error", typeof error === "string" ? error : error.message || "Could not load browsing activity. Try refreshing.");
            notice.setAttribute("role", "alert");
            shell.append(notice);
        }
        if (model.events.length) { renderTimeline(); renderDetails(); }
        else if (!loading) {
            const empty = el("section", "trails-empty");
            empty.append(el("h2", "", "Your browsing trail starts here"), el("p", "", "Open a few pages, then refresh. Try a wider history range to find an earlier stretch of browsing."));
            empty.append(action("Refresh trails", "empty-refresh", () => onRefresh?.()));
            shell.append(empty);
        }
        renderCoverage();
        shell.querySelector(".trails-coverage").open = coverageOpen;
        // Keep only visible icons, reattaching their loaded images on the next
        // draw instead of recreating loading placeholders on every wheel tick.
        for (const key of faviconCache.keys()) {
            if (!usedFavicons.has(key)) faviconCache.delete(key);
        }
        const scroll = shell.querySelector(".trails-timeline-scroll");
        if (scroll) scroll.scrollLeft = scrollLeft;
        if (focusKey) {
            const target = [...shell.querySelectorAll("[data-key], [data-action], [id]")].find(node => node.dataset.key === focusKey || node.dataset.action === focusKey || node.id === focusKey)
                || (focusedEventIds && [...shell.querySelectorAll(".trails-event")].find(node => node.dataset.eventIds.split(" ").some(id => focusedEventIds.includes(id))))
                || shell.querySelector(".trails-timeline");
            target?.focus({ preventScroll: true });
        }
    }
    // Keep the listener on the persistent root: wheel redraws replace the
    // timeline children. A gesture changes the viewport, never the pinned page.
    const onWheel = event => {
        const scroll = event.target.closest?.(".trails-timeline-scroll");
        if (!scroll || !root.contains(scroll) || !viewport || destroyed) return;
        const axis = scroll.querySelector(".trails-axis").getBoundingClientRect();
        if (!axis.width || (!event.deltaX && !event.deltaY)) return;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scroll.clientWidth : 1;
        const dx = event.deltaX * unit;
        const dy = event.deltaY * unit;
        event.preventDefault();
        const span = viewport.end - viewport.start;
        if (event.shiftKey || Math.abs(dx) > Math.abs(dy)) {
            let delta = event.shiftKey ? dx || dy : dx;
            // On a narrow screen, first reveal the physically clipped track.
            // Further horizontal scrolling pans time at the current zoom.
            const before = scroll.scrollLeft;
            scroll.scrollLeft += delta;
            delta -= scroll.scrollLeft - before;
            if (Math.abs(delta) > .5) {
                const offset = delta / axis.width * span;
                moveViewport(viewport.start + offset, viewport.end + offset, true);
            }
        } else {
            const fraction = Math.max(0, Math.min(1, (event.clientX - axis.left) / axis.width));
            const anchor = viewport.start + fraction * span;
            const full = bounds();
            const nextSpan = Math.min(full.end - full.start, Math.max(MIN_SPAN,
                span * Math.exp(Math.max(-2, Math.min(2, dy * .002)))));
            const start = anchor - fraction * nextSpan;
            moveViewport(start, start + nextSpan, true);
        }
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    const onKeydown = event => { if (event.key === "Escape" && selection) { choose(null); } };
    root.addEventListener("keydown", onKeydown);
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(entries => {
        const width = Math.round(entries[0]?.contentRect.width || 0);
        if (width === lastWidth || !width) return;
        lastWidth = width;
        if (resizeFrame) cancelAnimationFrame(resizeFrame);
        resizeFrame = requestAnimationFrame(() => { resizeFrame = null; render(); });
    });
    resizeObserver?.observe(root);
    render();
    return {
        update(nextModel, options = {}) {
            if (destroyed) return;
            if (nextModel) {
                model = { lanes: [], events: [], activities: [], links: [], extent: {}, ...nextModel };
                eventById = new Map(model.events.map(event => [event.id, event]));
                activityById = new Map(model.activities.map(activity => [activity.id, activity]));
                if (!options.loading && !options.error) {
                    if (pendingRangeFit || followBounds || !hasLoadedModel) {
                        viewport = bounds();
                        followBounds = true;
                        pendingRangeFit = false;
                    } else {
                        // Keep deliberate inspection stable through refresh,
                        // but prevent an obsolete viewport outside new coverage.
                        viewport = clampViewport(viewport.start, viewport.end);
                        const full = bounds();
                        followBounds = Math.abs(viewport.start - full.start) < 1 && Math.abs(viewport.end - full.end) < 1;
                    }
                    hasLoadedModel = true;
                }
            }
            loading = options.loading ?? false;
            error = options.error || null;
            if (options.rangeDays) rangeDays = options.rangeDays;
            render();
        },
        getState: () => ({ grouping, detailLevel, viewport: viewport && { ...viewport }, selection: selection && { ...selection }, rangeDays }),
        destroy() {
            destroyed = true;
            resizeObserver?.disconnect();
            if (resizeFrame) cancelAnimationFrame(resizeFrame);
            if (wheelFrame) cancelAnimationFrame(wheelFrame);
            root.removeEventListener("wheel", onWheel);
            root.removeEventListener("keydown", onKeydown);
            faviconCache.clear();
            root.replaceChildren();
        }
    };
}
