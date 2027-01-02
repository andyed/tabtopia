import test from "node:test";
import assert from "node:assert/strict";
import { purgeDeletedHistory } from "../../src/lib/history-deletion.js";
import { buildBrowsingTrails } from "../../src/lib/browsing-trails.js";
import { createBrowsingSnapshot } from "../../src/lib/browsing-snapshot.js";

const OLD = "https://old.example/page";
const KEEP = "https://keep.example/page";
const NOW = Date.UTC(2026, 9, 21, 12);

function fixture() {
  return {
    tabs: new Map([[1, { id: 1, windowId: 1, url: KEEP, title: "Keep", lastAccessed: NOW }]]),
    tabHistory: new Map([
      [1, [{ url: OLD, timestamp: NOW - 20000 }, { url: KEEP, timestamp: NOW - 10000 }]],
      [2, [{ url: KEEP, timestamp: NOW - 5000 }]]
    ]),
    tabActivityLog: new Map([
      [1, { totalTimeSpent: 99999, firstSeen: NOW - 30000, lastTouch: NOW,
        events: [
          { type: "focus", timestamp: NOW - 15000 },
          { type: "focus", url: KEEP, timestamp: NOW - 5000 },
          { type: "link_interaction", data: { sourceUrl: KEEP, targetUrl: OLD } }
        ],
        navigations: [{ url: OLD, timestamp: NOW - 20000 }, { url: KEEP, timestamp: NOW - 10000 }]
      }],
      [2, { totalTimeSpent: 8, events: [{ type: "focus", timestamp: NOW - 1000 }] }]
    ]),
    tabRelationships: new Map([
      [1, { referringURL: OLD, referringTabId: 3 }],
      [2, { referringURL: KEEP, childTabs: [{ tabId: 3, url: OLD }, { tabId: 4, url: KEEP }] }]
    ])
  };
}

test("partial removal purges retained URLs and ambiguous focus without touching live tabs", () => {
  const state = fixture();
  const original = structuredClone(state);
  const result = purgeDeletedHistory(state, { urls: [OLD] });
  assert.deepEqual(result.tabHistory.get(1), [{ url: KEEP, timestamp: NOW - 10000 }]);
  assert.deepEqual(result.tabActivityLog.get(1).events, [{ type: "focus", url: KEEP, timestamp: NOW - 5000 }]);
  assert.deepEqual(result.tabActivityLog.get(1).navigations, [{ url: KEEP, timestamp: NOW - 10000 }]);
  assert.equal(result.tabActivityLog.get(1).lastTouch, null);
  assert.equal(result.tabActivityLog.get(1).firstSeen, null);
  assert.equal(result.tabActivityLog.get(1).totalTimeSpent, 0);
  assert.equal(result.tabRelationships.has(1), false);
  assert.deepEqual(result.tabRelationships.get(2).childTabs, [{ tabId: 4, url: KEEP }]);
  assert.deepEqual(result.tabActivityLog.get(2), original.tabActivityLog.get(2));
  assert.deepEqual(state, original, "input and live tabs are unchanged");
  assert.equal(result.changed, true);
});

test("full history deletion wipes telemetry but preserves current browser state", () => {
  const state = fixture();
  const result = purgeDeletedHistory(state, { allHistory: true });
  assert.equal(result.tabHistory.size, 0);
  assert.equal(result.tabActivityLog.size, 0);
  assert.equal(result.tabRelationships.size, 0);
  assert.equal(state.tabs.get(1).url, KEEP);
  const snapshot = createBrowsingSnapshot({ now: NOW, windows: [{ id: 1, tabs: [...state.tabs.values()] }] });
  const model = buildBrowsingTrails({ snapshot, tabHistory: result.tabHistory, activityByTab: result.tabActivityLog, now: NOW });
  assert.deepEqual(model.events.map(event => event.kind), ["current"]);
});

test("removed referrer and nested interaction URLs do not survive in navigation metadata", () => {
  const state = {
    tabHistory: [[1, [{ url: KEEP, referer: OLD, timestamp: NOW }]], [2, [{ url: KEEP, redirects: [{ url: OLD }] }]]],
    tabActivityLog: { 3: { events: [{ type: "link_interaction", data: { sourceUrl: OLD, targetUrl: KEEP } }],
      navigations: [], sourceUrl: OLD } },
    tabRelationships: { 3: { referringURL: KEEP, interactionData: { targetUrl: OLD } } }
  };
  const result = purgeDeletedHistory(state, { urls: [OLD] });
  assert.equal(result.tabHistory.size, 0);
  assert.deepEqual(result.tabActivityLog.get("3").events, []);
  assert.equal(result.tabActivityLog.get("3").sourceUrl, undefined);
  assert.equal(result.tabRelationships.size, 0);
});

test("partial deletion drops URL-less events even when only current live URL identifies the affected tab", () => {
  const state = { tabs: new Map([[1, { url: OLD }]]), tabActivityLog: new Map([[1, {
    lastTouch: NOW, events: [{ type: "focus", timestamp: NOW }]
  }]]), tabRelationships: new Map([[2, { referringTabId: 1 }]]) };
  const result = purgeDeletedHistory(state, { urls: [OLD] });
  assert.deepEqual(result.tabActivityLog.get(1).events, []);
  assert.equal(result.tabRelationships.size, 0);
});

test("URL fragments share deletion identity while different query strings remain distinct", () => {
  const result = purgeDeletedHistory({ tabHistory: [[1, [
    { url: `${OLD}#section` }, { url: `${OLD}?different=yes` }
  ]]] }, { urls: [OLD] });
  assert.deepEqual(result.tabHistory.get(1), [{ url: `${OLD}?different=yes` }]);
});

test("legacy activity arrays are filtered without destroying unrelated URL-bound events", () => {
  const result = purgeDeletedHistory({ tabActivityLog: [[1, [
    { url: OLD, type: "focus", timestamp: NOW - 2 },
    { url: KEEP, type: "focus", timestamp: NOW - 1 },
    { type: "focus", timestamp: NOW }
  ]]] }, { urls: [OLD] });
  assert.deepEqual(result.tabActivityLog.get(1).events, [{ url: KEEP, type: "focus", timestamp: NOW - 1 }]);
});

test("empty or unrelated deletion leaves telemetry semantically unchanged", () => {
  const state = fixture();
  for (const removed of [{}, { urls: [] }, { urls: ["https://absent.example/"] }]) {
    const result = purgeDeletedHistory(state, removed);
    assert.equal(result.changed, false);
    assert.deepEqual(result.tabHistory, state.tabHistory);
    assert.deepEqual(result.tabActivityLog, state.tabActivityLog);
    assert.deepEqual(result.tabRelationships, state.tabRelationships);
  }
});

test("reapplying a deletion remains idempotent", () => {
  const first = purgeDeletedHistory(fixture(), { urls: [OLD] });
  const second = purgeDeletedHistory(first, { urls: [OLD] });
  assert.deepEqual(second.tabHistory, first.tabHistory);
  assert.deepEqual(second.tabActivityLog, first.tabActivityLog);
  assert.deepEqual(second.tabRelationships, first.tabRelationships);
});
