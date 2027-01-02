import { createBrowsingSnapshot, isMeaningfulUrl } from "../lib/browsing-snapshot.js";
import { buildBrowsingTrails } from "../lib/browsing-trails.js";
import { getRecentHistory, clearRecentHistoryCache } from "../lib/history-cache.js";

const DAY = 24 * 60 * 60 * 1000;
const HISTORY_LIMIT = 500;
const VISIT_LIMIT = 64;

// Read the same live browser state as Home. No second archive or background owner.
export async function collectTrails({ api = chrome, history = getRecentHistory, days = 7, now = Date.now(), visitCache = new Map() } = {}) {
    const startTime = now - days * DAY;
    const results = await Promise.allSettled([
        api.windows.getAll({ populate: true, windowTypes: ["normal"] }),
        api.windows.getCurrent(),
        history({ text: "", startTime, maxResults: HISTORY_LIMIT }),
        withTimeout(api.runtime.sendMessage({ action: "getState" }), 3000)
    ]);
    if (results[0].status === "rejected") throw new Error("Your open windows could not be read. Try refreshing Trails.");
    const windows = results[0].value.filter(window => !window.incognito);
    const currentWindow = results[1].status === "fulfilled" ? results[1].value : null;
    const historyItems = (results[2].status === "fulfilled" ? results[2].value : [])
        .filter(item => isMeaningfulUrl(item.url));
    const background = results[3].status === "fulfilled" ? results[3].value : {};
    // Background telemetry may include private or transient tabs. Only project
    // histories whose live normal-window owner is present in this snapshot.
    const allowedTabIds = new Set(windows.flatMap(window => (window.tabs || [])
        .filter(tab => !tab.incognito).map(tab => String(tab.id))));
    const liveEntries = entries => (entries || []).filter(([id]) => allowedTabIds.has(String(id)));
    const activityByTab = Object.fromEntries(liveEntries(background?.tabActivityLog));
    const visitsByUrl = {};
    let nextIndex = 0;
    let visitFailures = 0;
    let cappedUrls = 0;
    // Keep getVisits bounded without serializing hundreds of Chrome IPC calls.
    await Promise.all(Array.from({ length: Math.min(8, historyItems.length) }, async () => {
        while (nextIndex < historyItems.length) {
            const item = historyItems[nextIndex++];
            try {
                const cacheKey = `${days}:${item.url}`;
                let cached = visitCache.get(cacheKey);
                if (!cached || now - cached.fetchedAt > 30000
                    || cached.lastVisitTime !== item.lastVisitTime || cached.visitCount !== item.visitCount) {
                    const visits = (await api.history.getVisits({ url: item.url }))
                        .filter(visit => visit.visitTime >= startTime && visit.visitTime <= now)
                        .sort((a, b) => a.visitTime - b.visitTime);
                    cached = { visits: visits.slice(-VISIT_LIMIT), capped: visits.length > VISIT_LIMIT,
                        fetchedAt: now, lastVisitTime: item.lastVisitTime, visitCount: item.visitCount };
                    if (visitCache.size >= HISTORY_LIMIT) visitCache.delete(visitCache.keys().next().value);
                    visitCache.set(cacheKey, cached);
                }
                if (cached.capped) cappedUrls++;
                visitsByUrl[item.url] = cached.visits.filter(visit => visit.visitTime >= startTime && visit.visitTime <= now);
            } catch {
                // Snapshot falls back to HistoryItem.lastVisitTime when provenance is unavailable.
                visitFailures++;
            }
        }
    }));
    const tabHistory = liveEntries(background?.tabHistory);
    // A successful empty visit result is evidence of absence (including a
    // concurrent deletion), not permission to revive a cached latest visit.
    const confirmedHistory = historyItems.filter(item =>
        !Object.hasOwn(visitsByUrl, item.url) || visitsByUrl[item.url].length > 0);
    const snapshot = createBrowsingSnapshot({
        now, currentWindowId: currentWindow?.id, windows, historyItems: confirmedHistory, visitsByUrl,
        activityByTab, tabHistory, tabRelationships: liveEntries(background?.tabRelationships)
    });
    const model = buildBrowsingTrails({ snapshot, tabHistory, activityByTab, startTime, endTime: now, now });
    model.coverage.collection = {
        days, historyLimit: HISTORY_LIMIT, visitLimit: VISIT_LIMIT,
        historyAtLimit: historyItems.length >= HISTORY_LIMIT, cappedUrls, visitFailures,
        historyAvailable: results[2].status === "fulfilled",
        backgroundAvailable: results[3].status === "fulfilled" && Boolean(background),
        relationshipHorizonHours: 24
    };
    return model;
}

// Serialize refreshes: a range change during collection invalidates that result,
// and exactly one follow-up reads the newest state. Never publish a stale range.
export function createTrailsController({ view, api = chrome, collect = collectTrails, onUpdated = () => {} } = {}) {
    let days = 7;
    let model = null;
    let destroyed = false;
    let revision = 0;
    let pending = false;
    let running = null;
    let timer = null;
    const subscriptions = [];
    let visitCache = new Map();

    function refresh(force = true) {
        if (force) visitCache = new Map();
        if (destroyed) return Promise.resolve();
        pending = true;
        revision++;
        if (running) return running;
        running = (async () => {
            while (pending && !destroyed) {
                pending = false;
                const requestRevision = revision;
                view.update(model, { loading: true, error: null });
                try {
                    const next = await collect({ api, days, visitCache });
                    if (!destroyed && requestRevision === revision) {
                        model = next;
                        view.update(model, { loading: false, error: null });
                        onUpdated(model);
                    }
                } catch {
                    if (!destroyed && requestRevision === revision) {
                        view.update(model, { loading: false, error: "Trails could not refresh. Your previous view is still here. Try Refresh." });
                    }
                }
            }
        })().finally(() => { running = null; });
        return running;
    }

    function schedule() {
        clearTimeout(timer);
        timer = setTimeout(() => refresh(false), 400);
    }
    function subscribe(event, callback) {
        if (!event?.addListener) return;
        event.addListener(callback);
        subscriptions.push(() => event.removeListener(callback));
    }
    function historyChanged() {
        // In-flight work keeps its old cache reference and cannot repopulate
        // the next refresh after a deletion or new visit.
        visitCache = new Map();
        revision++;
        clearRecentHistoryCache().catch(() => {});
        schedule();
    }
    function start() {
        for (const event of [api.tabs.onCreated, api.tabs.onRemoved, api.tabs.onActivated,
            api.tabs.onAttached, api.tabs.onDetached, api.tabs.onMoved,
            api.windows.onCreated, api.windows.onRemoved, api.windows.onFocusChanged]) {
            subscribe(event, schedule);
        }
        subscribe(api.tabs.onUpdated, (_id, changes) => {
            if (changes.url || changes.title || changes.status === "complete") schedule();
        });
        subscribe(api.history.onVisited, historyChanged);
        subscribe(api.history.onVisitRemoved, historyChanged);
        return refresh();
    }
    function setRange(value) {
        if (![1, 7, 30].includes(Number(value))) return;
        days = Number(value);
        return refresh(false);
    }
    function destroy() {
        destroyed = true;
        clearTimeout(timer);
        subscriptions.forEach(remove => remove());
        visitCache.clear();
    }
    return { start, refresh, setRange, destroy };
}

function withTimeout(promise, ms) {
    let timeout;
    return Promise.race([
        promise,
        new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("State unavailable")), ms); })
    ]).finally(() => clearTimeout(timeout));
}
