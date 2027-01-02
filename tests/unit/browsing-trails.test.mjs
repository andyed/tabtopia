import test from "node:test";
import assert from "node:assert/strict";
import { buildBrowsingTrails } from "../../src/lib/browsing-trails.js";
import { createBrowsingSnapshot } from "../../src/lib/browsing-snapshot.js";

const NOW = Date.UTC(2026, 9, 21, 12);
const MINUTE = 60000;
const url = name => `https://${name}.example/`;
const tab = (id, name, windowId = 1, ago = 1) => ({
  id, url: url(name), title: name, windowId, lastAccessed: NOW - ago * MINUTE,
  active: id === 1
});
function model(options = {}) {
  const { windows = [], historyItems = [], visitsByUrl = {}, tabHistory = [], activityByTab = {}, ...rest } = options;
  const snapshot = createBrowsingSnapshot({ now: NOW, windows, historyItems, visitsByUrl, tabHistory, activityByTab });
  return buildBrowsingTrails({ snapshot, tabHistory, activityByTab, now: NOW, ...rest });
}

test("window lanes retain current containers and cross-window activity provenance", () => {
  const result = model({ windows: [
    { id: 1, focused: true, tabs: [tab(1, "source", 1, 4)] },
    { id: 2, tabs: [{ ...tab(2, "child", 2, 3), openerTabId: 1 }] }
  ] });
  assert.deepEqual(result.lanes.map(lane => [lane.id, lane.tabCount, lane.open]), [["window:1", 1, true], ["window:2", 1, true]]);
  assert.equal(result.activities.length, 1);
  assert.deepEqual(result.activities[0].windowIds, [1, 2]);
  assert.equal(result.activities[0].structuralEdgeCount, 1);
  assert.equal(result.links.length, 1);
  assert.equal(result.links[0].scope, "page");
  assert.equal(result.links[0].directed, false);
  assert.ok(result.events.every(event => event.historicalWindowId === null));
});

test("individual repeated Chrome visits stay in unknown-window lane even when URL is open", () => {
  const result = model({
    windows: [{ id: 1, tabs: [tab(1, "repeat")] }],
    historyItems: [{ url: url("repeat"), title: "Repeat" }],
    visitsByUrl: { [url("repeat")]: [
      { visitId: "a", visitTime: NOW - 3 * MINUTE },
      { visitId: "b", visitTime: NOW - MINUTE }
    ] }
  });
  const visits = result.events.filter(event => event.kind === "visit");
  assert.equal(visits.length, 2);
  assert.equal(new Set(visits.map(event => event.id)).size, 2);
  assert.ok(visits.every(event => event.laneId === "history" && event.windowId === null && event.tabId === null));
  assert.equal(result.events.filter(event => event.kind === "current").length, 1);
});

test("tab navigation trails use current container without claiming historical window position", () => {
  const result = model({
    windows: [{ id: 2, tabs: [tab(7, "new", 2)] }],
    tabHistory: [[7, [
      { url: url("old"), timestamp: NOW - 6 * MINUTE },
      { url: url("new"), timestamp: NOW - 2 * MINUTE, windowId: 1 }
    ]]]
  });
  const navigation = result.events.filter(event => event.kind === "navigation");
  assert.ok(navigation.every(event => event.laneId === "window:2" && event.open === false));
  assert.deepEqual(navigation.map(event => event.historicalWindowId), [null, 1]);
  assert.equal(navigation[0].title, "old.example", "old URL does not inherit current page title");
  assert.equal(navigation[0].evidence[0].attribution, "current-tab-window");
});

test("focus resolves the page at that time rather than painting all focus with current URL", () => {
  const result = model({
    windows: [{ id: 1, tabs: [tab(1, "new")] }],
    tabHistory: { 1: [
      { url: url("old"), timestamp: NOW - 10 * MINUTE },
      { url: url("new"), timestamp: NOW - 3 * MINUTE }
    ] },
    activityByTab: { 1: { events: [
      { type: "focus", timestamp: NOW - 20 * MINUTE },
      { type: "focus", timestamp: NOW - 8 * MINUTE },
      { type: "focus", timestamp: NOW - MINUTE },
      { type: "link_interaction", timestamp: NOW - MINUTE, data: { targetUrl: url("unvisited") } }
    ] } }
  });
  assert.deepEqual(result.events.filter(event => event.kind === "focus").map(event => event.url), [url("old"), url("new")]);
  assert.equal(result.coverage.unplacedActivityCount, 1);
  assert.ok(result.events.every(event => event.url !== url("unvisited")));
});

test("duplicate navigation sources merge exact occurrences but preserve repeated visits", () => {
  const visit = { url: url("again"), timestamp: NOW - 2 * MINUTE };
  const result = model({
    windows: [{ id: 1, tabs: [tab(1, "again")] }],
    tabHistory: new Map([[1, [visit, { ...visit, timestamp: NOW - 4 * MINUTE }]]]),
    activityByTab: new Map([[1, { navigations: [visit] }]])
  });
  const navigation = result.events.filter(event => event.kind === "navigation");
  assert.equal(navigation.length, 2);
  assert.equal(navigation[1].evidence.length, 2);
});

test("unknown-time current tabs remain honest and are not stamped with now", () => {
  const result = model({ windows: [{ id: 9, tabs: [{ id: 1, windowId: 9, url: url("untimed"), title: "Untimed" }] }] });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].timestamp, null);
  assert.equal(result.events[0].kind, "current");
  assert.equal(result.events[0].open, true);
  assert.equal(result.counts.unknownTime, 1);
});

test("closed tab records use recorded windows only, while unrecorded ones remain unknown", () => {
  const result = model({ tabHistory: [[99, [
    { url: url("closed-known"), timestamp: NOW - 3 * MINUTE, windowId: 77 },
    { url: url("closed-unknown"), timestamp: NOW - 2 * MINUTE }
  ]]] });
  assert.equal(result.events[0].laneId, "window:77");
  assert.equal(result.events[1].laneId, "history");
  assert.ok(result.lanes.every(lane => lane.open === false));
});

test("clock-skewed live activity remains a current tab with unknown time", () => {
  const result = model({ windows: [{ id: 1, tabs: [{ ...tab(1, "future-tab"), lastAccessed: NOW + MINUTE }] }] });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].timestamp, null);
  assert.equal(result.events[0].open, true);
});

test("unsafe schemes, malformed URLs, invalid dates and future dates never become events", () => {
  const badUrls = ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "chrome://settings", "not a url"];
  const result = model({
    windows: [{ id: 1, tabs: badUrls.map((url, i) => ({ id: i + 1, windowId: 1, url })) }],
    tabHistory: [[8, [
      ...badUrls.map(url => ({ url, timestamp: NOW })),
      { url: url("future"), timestamp: NOW + MINUTE },
      { url: url("invalid"), timestamp: NaN },
      { url: url("zero"), timestamp: 0 }
    ]]],
    historyItems: badUrls.map(url => ({ url, lastVisitTime: NOW }))
  });
  assert.deepEqual(result.events, []);
});

test("a long pause splits the same tab family into distinct activity segments", () => {
  const result = model({
    windows: [{ id: 1, tabs: [tab(1, "return")] }],
    tabHistory: [[1, [
      { url: url("return"), timestamp: NOW - 100 * MINUTE },
      { url: url("return"), timestamp: NOW - 98 * MINUTE },
      { url: url("return"), timestamp: NOW - 2 * MINUTE }
    ]]]
  });
  assert.equal(result.activities.length, 2);
  assert.deepEqual(result.activities.map(activity => activity.eventIds.length).sort(), [2, 2]);
});

test("identities survive source order and time-range changes; deleted history stays deleted", () => {
  const historyItems = [
    { url: url("one"), lastVisitTime: NOW - 3 * MINUTE },
    { url: url("two"), lastVisitTime: NOW - MINUTE }
  ];
  const full = model({ historyItems });
  const reversed = model({ historyItems: [...historyItems].reverse() });
  assert.deepEqual(full, reversed);
  const limited = model({ historyItems, startTime: NOW - 2 * MINUTE, endTime: NOW });
  const remaining = full.events.find(event => event.url === url("two"));
  assert.equal(limited.events[0].id, remaining.id);
  assert.equal(limited.events[0].activityId, remaining.activityId);
  assert.equal(limited.events.length, 1);
  assert.equal(model().events.length, 0);
});

test("event cap applies within selected time range, retains live tabs, and reports truncation", () => {
  const historyItems = Array.from({ length: 20 }, (_, index) => ({ url: url(`page${index}`), lastVisitTime: NOW - index * MINUTE }));
  const result = model({
    historyItems, maxEvents: 3, startTime: NOW - 19 * MINUTE, endTime: NOW - 10 * MINUTE
  });
  assert.equal(result.events.length, 3);
  assert.ok(result.events.every(event => event.timestamp <= NOW - 10 * MINUTE));
  assert.equal(result.coverage.omittedEventCount, 7);
  assert.equal(result.coverage.truncated, true);
  const current = model({ historyItems, maxEvents: 1, windows: [{ id: 1, tabs: [tab(1, "old", 1, 100), tab(2, "other", 1, 90)] }] });
  assert.equal(current.events.length, 2, "current tab markers survive the display cap");
  assert.ok(current.events.every(event => event.kind === "current"));
});

test("projection does not mutate snapshot or activity input", () => {
  const tabHistory = [[1, [{ url: url("one"), timestamp: NOW - MINUTE }]]];
  const activityByTab = { 1: { events: [{ type: "focus", timestamp: NOW }] } };
  const snapshot = createBrowsingSnapshot({ now: NOW, windows: [{ id: 1, tabs: [tab(1, "one")] }], tabHistory, activityByTab });
  const before = JSON.stringify({ snapshot, tabHistory, activityByTab });
  buildBrowsingTrails({ snapshot, tabHistory, activityByTab, now: NOW });
  assert.equal(JSON.stringify({ snapshot, tabHistory, activityByTab }), before);
});

test("old URLs in a live tab do not masquerade as the current page's structural endpoints", () => {
  const result = model({
    windows: [{ id: 1, tabs: [tab(1, "source", 1, 4), { ...tab(2, "child", 1, 3), openerTabId: 1 }] }],
    tabHistory: [[1, [{ url: url("different"), timestamp: NOW - MINUTE }]]]
  });
  const byId = new Map(result.events.map(event => [event.id, event]));
  assert.equal(result.links.length, 1);
  const linkedUrls = result.links.flatMap(link => [byId.get(link.source).url, byId.get(link.target).url]);
  assert.deepEqual(linkedUrls.sort(), [url("source"), url("child")].sort());
});


test("window trail start remains stable when the visible history range narrows", () => {
  const options = {
    windows: [{ id: 1, tabs: [tab(1, "current")] }],
    tabHistory: [[1, [{ url: url("first"), timestamp: NOW - 60 * MINUTE }]]]
  };
  const full = model(options);
  const narrowed = model({ ...options, startTime: NOW - 5 * MINUTE });
  assert.equal(full.lanes[0].startTime, NOW - 60 * MINUTE);
  assert.equal(narrowed.lanes[0].startTime, full.lanes[0].startTime);
});
