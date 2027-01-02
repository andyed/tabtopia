// Deliberately synthetic history, rendered through the same snapshot -> trails
// projection as the controller. Chrome integration is covered in graph.spec.js.
function chronologyFixture({ dense = false, empty = false } = {}) {
  const now = Date.UTC(2026, 9, 21, 19);
  if (empty) return { now, windows: [], historyItems: [], tabHistory: [], activityByTab: {} };
  const minute = 60000;
  const url = slug => `https://trails-fixture.example/${slug}`;
  const history = [
    { title: "Alpha research", url: url("alpha"), timestamp: now - 70 * minute },
    { title: "Alpha research", url: url("alpha"), timestamp: now - 60 * minute },
    { title: "Alpha research", url: url("alpha"), timestamp: now - 12 * minute }
  ];
  if (dense) {
    for (let index = 0; index < 80; index++) {
      history.push({ title: `Dense visit ${index + 1}`, url: url(`dense-${index}`), timestamp: now - 10 * minute + index * 100 });
    }
  }
  return {
    now,
    currentWindowId: 10,
    windows: [
      { id: 10, focused: true, tabs: [
        { id: 101, windowId: 10, title: "Alpha research", url: url("alpha"), lastAccessed: now - 12 * minute, active: true },
        { id: 102, windowId: 10, title: "Beta evidence", url: url("beta"), lastAccessed: now - 11 * minute, openerTabId: 101 }
      ] },
      { id: 20, focused: false, tabs: [
        { id: 201, windowId: 20, title: "Music exploration", url: "https://music-fixture.example/album", lastAccessed: now - 45 * minute, active: true }
      ] }
    ],
    tabHistory: [[101, history], [102, [{ title: "Beta evidence", url: url("beta"), timestamp: now - 11 * minute, referer: url("alpha") }]]],
    activityByTab: {},
    historyItems: [{ title: "Closed history page", url: "https://history-fixture.example/closed", lastVisitTime: now - 30 * minute }],
    visitsByUrl: { "https://history-fixture.example/closed": [{ visitId: "closed-1", visitTime: now - 30 * minute, transition: "typed" }] }
  };
}

async function mountChronology(page, fixture, options = {}) {
  return page.evaluate(async ({ fixture, options }) => {
    const { createBrowsingSnapshot } = await import("../lib/browsing-snapshot.js");
    const { buildBrowsingTrails } = await import("../lib/browsing-trails.js");
    const { createTrailsView } = await import("./trails-view.js");
    const original = document.querySelector("#graph");
    original.hidden = true;
    original.style.display = "none";
    original.id = "original-graph";
    const host = document.createElement("div");
    host.id = "graph";
    host.dataset.testid = "fixture-trails";
    document.body.appendChild(host);
    const snapshot = createBrowsingSnapshot(fixture);
    const model = buildBrowsingTrails({ snapshot, tabHistory: fixture.tabHistory, activityByTab: fixture.activityByTab, now: fixture.now });
    const calls = [];
    window.fixtureTrailCalls = calls;
    window.fixtureTrailView = createTrailsView(host, {
      onFocusWindow: (...args) => calls.push({ type: "window", args }),
      ...options
    });
    window.fixtureTrailView.update(model);
    return model;
  }, { fixture, options });
}

module.exports = { chronologyFixture, mountChronology };
