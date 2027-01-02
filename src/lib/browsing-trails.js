import { isMeaningfulUrl } from "./browsing-snapshot.js";
import { urlIdentity } from "./browsing-neighborhoods.js";

const ACTIVITY_GAP_MS = 30 * 60 * 1000;
const DEFAULT_MAX_EVENTS = 6000;

/**
 * Read-only occurrence projection of the canonical browsing snapshot.
 *
 * Window lanes contain trails of tabs CURRENTLY in that window. This is not a
 * reconstruction of past window positions: historicalWindowId remains null
 * unless the event recorded it. Chrome URL history never acquires a window by
 * matching an open URL. No new collection or persistence is introduced here.
 *
 * Activity membership comes from canonical neighborhoods; a 30-minute pause
 * splits episodes. Links retain page-level scope because canonical edges do
 * not generally prove that two particular timestamped occurrences were linked.
 */
export function buildBrowsingTrails({
  snapshot = {}, tabHistory = [], activityByTab = {},
  startTime = 0, endTime, now = Date.now(), maxEvents = DEFAULT_MAX_EVENTS,
  activityGapMs = ACTIVITY_GAP_MS
} = {}) {
  const clock = positiveTime(now) || Date.now();
  const start = Math.max(0, Number(startTime) || 0);
  const end = Math.max(start, Math.min(positiveTime(endTime) || clock, clock));
  const historyByTab = keyedMap(tabHistory);
  const activityMap = keyedMap(activityByTab);
  const tabs = array(snapshot.tabs).filter(tab => !tab.incognito && isMeaningfulUrl(tab.url));
  const tabsById = new Map(tabs.map(tab => [String(tab.id), tab]));
  const windows = [snapshot.currentWindow, ...array(snapshot.otherWindows)].filter(Boolean);
  const lanesById = new Map(windows.filter(window => window.id != null).map(window => [
    `window:${window.id}`, {
      id: `window:${window.id}`, label: `Window ${window.id}`, type: "window",
      windowId: window.id, focused: Boolean(window.focused), open: true,
      attribution: "current-tab-window",
      tabCount: tabs.filter(tab => String(tab.windowId) === String(window.id)).length,
      eventIds: []
    }
  ]));
  const candidates = new Map();
  const { membership, pageKeysByUrl, neighborhoodsById } = neighborhoodIndex(snapshot.neighborhoods);
  let unplacedActivityCount = 0;

  function add(raw, origin) {
    if (!isMeaningfulUrl(raw.url)) return;
    let timestamp = positiveTime(raw.timestamp);
    if (timestamp > clock && raw.kind === "current") timestamp = null;
    if (timestamp > clock || (!timestamp && raw.kind !== "current")) return;
    const tab = tabsById.get(String(raw.tabId));
    const historicalWindowId = validWindowId(raw.historicalWindowId);
    const windowId = tab?.windowId ?? historicalWindowId;
    const laneId = windowId != null ? `window:${windowId}` : "history";
    if (!lanesById.has(laneId)) lanesById.set(laneId, {
      id: laneId, label: windowId != null ? `Recorded window ${windowId}` : "Browsing history",
      type: windowId != null ? "window" : "history", windowId: windowId ?? null,
      focused: false, open: Boolean(tab), attribution: tab ? "current-tab-window" : windowId != null ? "recorded-window" : "unknown-window",
      tabCount: 0, eventIds: []
    });
    const pageIdentity = urlIdentity(raw.url);
    // An old navigation within a live tab has the tab's family provenance.
    // URL-only history can share a canonical page identity but not its window.
    const pageKeys = tab && urlIdentity(tab.url) === pageIdentity ? [`tab:${tab.id}`]
      : (pageKeysByUrl.get(pageIdentity) || [`page:${pageIdentity}`]);
    const membershipKeys = tab ? [`tab:${tab.id}`] : pageKeys;
    const componentIds = [...new Set(membershipKeys.map(key => membership.get(key)).filter(Boolean))];
    const groupId = componentIds.length === 1 ? componentIds[0] : `unlinked:${tab ? `tab:${tab.id}` : pageIdentity}`;
    const id = raw.kind === "current" ? `current:${tab.id}`
      : raw.visitId != null ? `visit:${String(raw.visitId)}:${pageIdentity}:${timestamp}`
        : `${raw.kind === "visit" ? "visit" : "event"}:${JSON.stringify([raw.tabId ?? null, timestamp, raw.url, raw.kind === "visit" ? null : raw.kind])}`;
    const evidence = {
      origin, attribution: tab ? "current-tab-window" : historicalWindowId != null ? "recorded-window" : "unknown-window",
      historicalWindowId, ...(raw.transition ? { transition: raw.transition } : {})
    };
    const existing = candidates.get(id);
    if (existing) {
      if (!existing.evidence.some(item => item.origin === origin)) existing.evidence.push(evidence);
      return;
    }
    candidates.set(id, {
      id, url: String(raw.url), title: String(raw.title || (tab && urlIdentity(tab.url) === pageIdentity ? tab.title : "") || domain(raw.url)),
      timestamp, laneId, windowId: windowId ?? null, historicalWindowId,
      tabId: raw.tabId ?? null, open: Boolean(tab && raw.kind === "current"),
      active: Boolean(tab?.active && raw.kind === "current"),
      kind: raw.kind, evidence: [evidence], activityId: null,
      isLocal: raw.isLocal, pageKeys, groupId
    });
  }

  for (const tab of tabs) add({ ...tab, tabId: tab.id, timestamp: tab.lastAccessed, kind: "current" }, "current-tab-last-activity");

  // Tab-bound navigation records are retained separately from URL history.
  // Their timestamps identify navigation occurrences, not merely latest URLs.
  const knownTabIds = new Set([...historyByTab.keys(), ...activityMap.keys()]);
  for (const tabId of knownTabIds) {
    const tab = tabsById.get(tabId);
    const activity = activityMap.get(tabId) || {};
    const navigations = [
      ...array(historyByTab.get(tabId)).map(item => ({ ...item, origin: "tab-history" })),
      ...array(activity.navigations).map(item => ({ ...item, origin: "tab-navigation" }))
    ].filter(item => isMeaningfulUrl(item?.url) && positiveTime(item.timestamp))
      .sort((a, b) => a.timestamp - b.timestamp || a.url.localeCompare(b.url));
    for (const navigation of navigations) add({
      ...navigation, tabId: tab?.id ?? tabId, kind: "navigation",
      historicalWindowId: navigation.windowId, transition: navigation.transitionType
    }, navigation.origin);

    for (const event of array(activity.events)) {
      // Focus has no URL in the canonical log. Resolve it against preceding
      // recorded navigation; never paint every old focus with today's URL.
      if (!["focus", "blur", "return", "qualified-return", "qualified_return"].includes(event?.type)) continue;
      const timestamp = positiveTime(event.timestamp);
      if (!timestamp) continue;
      const preceding = precedingNavigation(navigations, timestamp);
      const url = event.url || preceding?.url;
      if (!url) { unplacedActivityCount += 1; continue; }
      add({
        ...event, url, title: event.title || preceding?.title, timestamp,
        tabId: tab?.id ?? tabId, kind: event.type === "blur" ? "departure" : "focus",
        historicalWindowId: event.windowId
      }, event.url ? "tab-activity" : "tab-activity-navigation-context");
    }
  }

  for (const visit of array(snapshot.history?.items)) add({
    ...visit, timestamp: visit.visitTime, tabId: null, kind: "visit",
    historicalWindowId: visit.windowId
  }, "chrome-history");

  // Bound output while preserving every current-tab marker. This is a display
  // cap, distinct from the bounded telemetry/history that supplied the model.
  const cap = Math.max(1, Math.floor(Number(maxEvents) || DEFAULT_MAX_EVENTS));
  const all = [...candidates.values()];
  // Segment before applying range/cap so selecting a time range does not
  // rename the activities or destabilize a pinned selection.
  const activities = groupActivities(all, neighborhoodsById, Math.max(1, Number(activityGapMs) || ACTIVITY_GAP_MS));
  // Identify each window by the beginning of its available recorded trail,
  // before range/display filtering; this is not an invented creation time.
  const firstByLane = new Map();
  for (const event of all) {
    if (event.timestamp !== null) firstByLane.set(event.laneId,
      Math.min(firstByLane.get(event.laneId) ?? Infinity, event.timestamp));
  }
  for (const lane of lanesById.values()) lane.startTime = firstByLane.get(lane.id) ?? null;
  const inRange = all.filter(event => event.timestamp === null || (event.timestamp >= start && event.timestamp <= end));
  const current = inRange.filter(event => event.kind === "current");
  const dated = inRange.filter(event => event.kind !== "current").sort(compareNewest);
  const retained = [...current, ...dated.slice(0, Math.max(0, cap - current.length))];
  const events = retained.sort(compareEvents);
  const visibleIds = new Set(events.map(event => event.id));
  const visibleActivities = activities.map(activity => {
    const included = activity.eventIds.filter(id => visibleIds.has(id));
    return { ...activity, eventIds: included };
  }).filter(activity => activity.eventIds.length > 0);
  const links = projectLinks(events, snapshot.neighborhoods);
  for (const event of events) lanesById.get(event.laneId).eventIds.push(event.id);
  const lanes = [...lanesById.values()].filter(lane => lane.open || lane.eventIds.length)
    .sort((a, b) => Number(b.focused) - Number(a.focused)
      || Number(b.type === "window") - Number(a.type === "window") || a.id.localeCompare(b.id, undefined, { numeric: true }));
  const times = events.map(event => event.timestamp).filter(Boolean);
  const extent = { startTime: times.length ? Math.min(...times) : start, endTime: times.length ? Math.max(...times) : end };
  for (const event of events) { delete event.groupId; delete event.pageKeys; }
  return {
    lanes, events, activities: visibleActivities, links, extent,
    counts: {
      events: events.length, visits: events.filter(event => event.kind === "visit").length,
      windows: lanes.filter(lane => lane.type === "window").length,
      activities: visibleActivities.length, openTabs: tabs.length,
      unknownTime: events.filter(event => event.timestamp === null).length,
      unknownWindow: events.filter(event => event.laneId === "history").length
    },
    coverage: {
      bounded: true, historicalWindowPositions: false,
      windowAttribution: "current-tab-window", unplacedActivityCount,
      inputEventCount: all.length, omittedEventCount: Math.max(0, inRange.length - retained.length),
      truncated: inRange.length > retained.length, maxEvents: cap,
      startTime: start, endTime: end
    }
  };
}

function groupActivities(events, neighborhoods, gap) {
  const groups = new Map();
  for (const event of events) {
    if (!groups.has(event.groupId)) groups.set(event.groupId, []);
    groups.get(event.groupId).push(event);
  }
  const result = [];
  for (const [groupId, members] of groups) {
    const timed = members.filter(event => event.timestamp !== null).sort(compareEvents);
    const segments = [];
    for (const event of timed) {
      const last = segments.at(-1);
      if (!last || event.timestamp - last.at(-1).timestamp > gap) segments.push([event]);
      else last.push(event);
    }
    const unknown = members.filter(event => event.timestamp === null).sort(compareEvents);
    if (unknown.length) segments.push(unknown);
    for (const segment of segments) {
      const id = `activity:${groupId}:${segment[0].id}`;
      const neighborhood = neighborhoods.get(groupId);
      const pageKeys = new Set(segment.flatMap(event => event.pageKeys));
      const edges = array(neighborhood?.edges).filter(edge => pageKeys.has(edge.source) && pageKeys.has(edge.target));
      const labels = [...new Set(segment.map(event => domain(event.url)))];
      for (const event of segment) event.activityId = id;
      result.push({
        id, label: labels.slice(0, 2).join(" · ") + (labels.length > 2 ? ` +${labels.length - 2}` : ""),
        eventIds: segment.map(event => event.id), startTime: segment[0].timestamp,
        endTime: segment.at(-1).timestamp,
        windowIds: [...new Set(segment.map(event => event.windowId).filter(id => id != null))],
        structuralEdgeCount: edges.filter(edge => edge.types.some(type => type === "spawn" || type === "referrer")).length,
        temporalEdgeCount: edges.filter(edge => edge.types.includes("temporal")).length,
        neighborhoodId: neighborhood?.id ?? null,
        inferred: true
      });
    }
  }
  return result.sort((a, b) => (b.endTime || 0) - (a.endTime || 0) || a.id.localeCompare(b.id));
}

function projectLinks(events, neighborhoods) {
  const representatives = new Map();
  for (const event of events.slice().sort(compareNewest)) {
    for (const key of event.pageKeys) if (!representatives.has(key)) representatives.set(key, event);
  }
  return array(neighborhoods).flatMap(neighborhood => array(neighborhood.edges).flatMap(edge => {
    const source = representatives.get(edge.source);
    const target = representatives.get(edge.target);
    if (!source || !target || source.id === target.id) return [];
    return [{
      id: edge.id || `${edge.source}::${edge.target}`, source: source.id, target: target.id,
      sourceKey: edge.source, targetKey: edge.target, scope: "page", directed: false,
      types: [...array(edge.types)], evidence: array(edge.evidence).map(item => ({ ...item }))
    }];
  }));
}

function neighborhoodIndex(neighborhoods) {
  const membership = new Map();
  const pageKeysByUrl = new Map();
  const neighborhoodsById = new Map();
  for (const neighborhood of array(neighborhoods)) {
    neighborhoodsById.set(neighborhood.id, neighborhood);
    for (const item of array(neighborhood.items)) {
      membership.set(item.key, neighborhood.id);
      const identity = urlIdentity(item.url);
      if (!pageKeysByUrl.has(identity)) pageKeysByUrl.set(identity, []);
      pageKeysByUrl.get(identity).push(item.key);
    }
  }
  return { membership, pageKeysByUrl, neighborhoodsById };
}

function precedingNavigation(navigations, timestamp) {
  let low = 0;
  let high = navigations.length - 1;
  let found = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (navigations[middle].timestamp <= timestamp) { found = navigations[middle]; low = middle + 1; }
    else high = middle - 1;
  }
  return found;
}

function keyedMap(value) {
  const entries = value instanceof Map ? [...value] : Array.isArray(value) ? value : Object.entries(value || {});
  return new Map(entries.filter(entry => Array.isArray(entry) && entry.length >= 2).map(([id, item]) => [String(id), item]));
}

function array(value) { return Array.isArray(value) ? value : []; }
function positiveTime(value) { const time = Number(value); return Number.isFinite(time) && time > 0 ? time : null; }
function validWindowId(value) { return Number.isInteger(value) && value >= 0 ? value : null; }
function compareEvents(a, b) { return (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity) || a.id.localeCompare(b.id); }
function compareNewest(a, b) { return (b.timestamp || 0) - (a.timestamp || 0) || a.id.localeCompare(b.id); }
function domain(url) { try { return new URL(url).hostname.replace(/^www\./u, "") || "Local file"; } catch { return "Page"; } }
