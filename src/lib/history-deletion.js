/**
 * Apply Chrome's history-deletion boundary to retained browsing telemetry.
 * Pure: returns replacement Maps and never edits live tabs or input records.
 * Partial deletion conservatively drops URL-less focus for affected tabs: after
 * removing a navigation, those timestamps must not attach to an earlier page.
 */
export function purgeDeletedHistory(state = {}, removed = {}) {
  const tabHistory = asMap(state.tabHistory);
  const tabActivityLog = asMap(state.tabActivityLog);
  const tabRelationships = asMap(state.tabRelationships);
  if (removed.allHistory) return {
    tabHistory: new Map(), tabActivityLog: new Map(), tabRelationships: new Map(),
    changed: tabHistory.size + tabActivityLog.size + tabRelationships.size > 0,
    affectedTabIds: [...new Set([...tabHistory.keys(), ...tabActivityLog.keys(), ...tabRelationships.keys()])]
  };
  const deleted = new Set(array(removed.urls).map(identity).filter(Boolean));
  const affected = new Set();
  const deletedLiveTabIds = new Set();
  let changed = false;
  if (!deleted.size) return { tabHistory, tabActivityLog, tabRelationships, changed, affectedTabIds: [] };
  const references = value => referencesDeletedUrl(value, deleted);
  for (const [tabId, tab] of asMap(state.tabs)) {
    if (deleted.has(identity(tab?.url))) {
      affected.add(String(tabId));
      deletedLiveTabIds.add(String(tabId));
    }
  }
  for (const [tabId, entries] of tabHistory) {
    const retained = array(entries).filter(entry => !references(entry));
    if (retained.length !== array(entries).length) {
      affected.add(String(tabId));
      changed = true;
      if (retained.length) tabHistory.set(tabId, retained);
      else tabHistory.delete(tabId);
    }
  }
  for (const [tabId, raw] of tabActivityLog) {
    const activity = Array.isArray(raw) ? { events: raw, navigations: [] } : raw || {};
    if (references(activity)) affected.add(String(tabId));
    if (!affected.has(String(tabId))) continue;
    const navigations = array(activity.navigations).filter(event => !references(event));
    const events = array(activity.events).filter(event => !references(event) && hasExplicitPage(event));
    const metadata = Object.fromEntries(Object.entries(activity)
      .filter(([key, value]) => key !== "events" && key !== "navigations" && !references(value)));
    tabActivityLog.set(tabId, {
      ...metadata, events, navigations, totalTimeSpent: 0, lastTouch: null, firstSeen: null
    });
    changed = true;
  }
  for (const [tabId, relationship] of tabRelationships) {
    // Preserve unrelated children when only a child destination was removed.
    const { childTabs, ...parent } = relationship || {};
    if (deletedLiveTabIds.has(String(tabId)) || references(parent)
      || deletedLiveTabIds.has(String(parent.referringTabId))) {
      tabRelationships.delete(tabId);
      changed = true;
      continue;
    }
    if (Array.isArray(childTabs)) {
      const retained = childTabs.filter(child => !references(child) && !deletedLiveTabIds.has(String(child?.tabId)));
      if (retained.length !== childTabs.length) {
        tabRelationships.set(tabId, { ...parent, childTabs: retained });
        changed = true;
      }
    }
  }
  return { tabHistory, tabActivityLog, tabRelationships, changed, affectedTabIds: [...affected] };
}

function referencesDeletedUrl(value, deleted, seen = new Set()) {
  if (typeof value === "string") return deleted.has(identity(value));
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some(item => referencesDeletedUrl(item, deleted, seen));
}

function hasExplicitPage(event) {
  return Boolean(identity(event?.url) || identity(event?.data?.sourceUrl));
}

function identity(value) {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    url.hash = "";
    return url.href;
  } catch { return ""; }
}

function array(value) { return Array.isArray(value) ? value : []; }
function asMap(value) { return new Map(value instanceof Map ? value : Array.isArray(value) ? value : Object.entries(value || {})); }
