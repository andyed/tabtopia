import test from "node:test";
import assert from "node:assert/strict";
import { collectTrails, createTrailsController } from "../../src/newtab/trails-controller.js";

const NOW = Date.UTC(2026, 9, 21, 16);
const URL = "https://example.com/page";
function apiFixture() {
  return {
    windows: {
      getAll: async () => [{ id: 1, focused: true, tabs: [{ id: 10, windowId: 1, url: URL, title: "A", lastAccessed: NOW - 100 }] }],
      getCurrent: async () => ({ id: 1 })
    },
    runtime: { sendMessage: async () => ({ tabHistory: [], tabActivityLog: [], tabRelationships: [] }) },
    history: { getVisits: async () => [] }, tabs: {}
  };
}
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test("collector preserves repeated visits without assigning Chrome URL history to an open window", async () => {
  const api = apiFixture();
  api.history.getVisits = async () => [
    { visitId: "a", visitTime: NOW - 3000, isLocal: true },
    { visitId: "b", visitTime: NOW - 1000, isLocal: true }
  ];
  const model = await collectTrails({ api, now: NOW, history: async () => [{ url: URL, title: "A", lastVisitTime: NOW - 1000 }] });
  assert.equal(model.events.filter(event => event.kind === "visit").length, 2);
  assert.ok(model.events.filter(event => event.kind === "visit").every(event => event.laneId === "history"));
  assert.equal(model.events.find(event => event.kind === "current").laneId, "window:1");
});

test("collector reports failed sources, excludes private windows, and retains usable live state", async () => {
  const api = apiFixture();
  const publicWindows = await api.windows.getAll();
  api.windows.getAll = async () => [...publicWindows, { id: 2, incognito: true, tabs: [{ id: 20, windowId: 2, url: "https://private.test" }] }];
  api.runtime.sendMessage = async () => { throw new Error("Unavailable"); };
  const model = await collectTrails({ api, now: NOW, history: async () => { throw new Error("Unavailable"); } });
  assert.equal(model.events.length, 1);
  assert.equal(model.coverage.collection.historyAvailable, false);
  assert.equal(model.coverage.collection.backgroundAvailable, false);
  assert.ok(!model.lanes.some(lane => lane.windowId === 2));
});

test("collector bounds per-URL visits and marks missing provenance", async () => {
  const api = apiFixture();
  api.history.getVisits = async ({ url }) => {
    if (url.endsWith("failed")) throw new Error("Unavailable");
    return Array.from({ length: 100 }, (_, i) => ({ visitId: String(i), visitTime: NOW - 100000 + i * 100 }));
  };
  const model = await collectTrails({ api, now: NOW, history: async () => [
    { url: URL, lastVisitTime: NOW - 1000 }, { url: "https://example.com/failed", lastVisitTime: NOW - 500 }
  ] });
  assert.equal(model.events.filter(event => event.kind === "visit" && event.url === URL).length, 64);
  assert.equal(model.coverage.collection.cappedUrls, 1);
  assert.equal(model.coverage.collection.visitFailures, 1);
});

test("range changes invalidate in-flight data and coalesce refreshes", async () => {
  const first = deferred();
  const calls = [];
  const updates = [];
  const controller = createTrailsController({
    api: apiFixture(), view: { update: (model, state) => updates.push({ model, state }) },
    collect: async ({ days }) => { calls.push(days); return calls.length === 1 ? first.promise : { days }; }
  });
  const refresh = controller.refresh();
  controller.setRange(30);
  controller.setRange(1);
  first.resolve({ days: 7 });
  await refresh;
  assert.deepEqual(calls, [7, 1]);
  assert.deepEqual(updates.filter(update => !update.state.loading).map(update => update.model), [{ days: 1 }]);
  controller.destroy();
});

test("destroy removes subscriptions and suppresses an in-flight render", async () => {
  const api = apiFixture();
  const listeners = new Set();
  api.tabs.onCreated = { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) };
  const pending = deferred();
  const updates = [];
  const controller = createTrailsController({ api, view: { update: (...args) => updates.push(args) }, collect: () => pending.promise });
  const ready = controller.start();
  assert.equal(listeners.size, 1);
  controller.destroy();
  assert.equal(listeners.size, 0);
  pending.resolve({ events: [] });
  await ready;
  assert.equal(updates.length, 1);
});


test("private and stale tab telemetry cannot reappear as unassigned history", async () => {
  const api = apiFixture();
  const publicWindows = await api.windows.getAll();
  api.windows.getAll = async () => [...publicWindows, { id: 2, incognito: true, tabs: [{ id: 20, windowId: 2, url: "https://private.test" }] }];
  api.runtime.sendMessage = async () => ({
    tabHistory: [[20, [{ url: "https://private.test", timestamp: NOW - 500 }]], [99, [{ url: "https://stale.test", timestamp: NOW - 500 }]]],
    tabActivityLog: [[20, { events: [{ type: "focus", url: "https://private.test", timestamp: NOW - 300 }] }]],
    tabRelationships: []
  });
  const model = await collectTrails({ api, now: NOW, history: async () => [] });
  assert.equal(model.events.length, 1);
  assert.ok(model.events.every(event => event.url === URL));
});

test("successful empty provenance does not resurrect cached deleted history", async () => {
  const model = await collectTrails({ api: apiFixture(), now: NOW, history: async () => [{ url: "https://deleted.test", lastVisitTime: NOW - 100 }] });
  assert.ok(!model.events.some(event => event.url === "https://deleted.test"));
});


test("visit enrichment is reused for unchanged live refreshes and expires on changed history", async () => {
  const api = apiFixture();
  let calls = 0;
  api.history.getVisits = async () => { calls++; return [{ visitId: "a", visitTime: NOW - 100 }]; };
  const visitCache = new Map();
  let latest = NOW - 100;
  const history = async () => [{ url: URL, lastVisitTime: latest, visitCount: 1 }];
  await collectTrails({ api, now: NOW, history, visitCache });
  await collectTrails({ api, now: NOW + 100, history, visitCache });
  assert.equal(calls, 1);
  latest = NOW + 200;
  await collectTrails({ api, now: NOW + 200, history, visitCache });
  assert.equal(calls, 2);
  await collectTrails({ api, now: NOW + 31000, history, visitCache });
  assert.equal(calls, 3);
});
