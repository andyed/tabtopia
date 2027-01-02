import test from "node:test";
import assert from "node:assert/strict";
import { searchTimelineEvents, searchTimelineExtent, searchTimelineRows } from "../../src/lib/search-timeline.js";
const now = 10000000;
const result = (id, time) => ({ id, title: id, url: `https://${id}.example/`, historyLastVisitedAt: time });

test("dates come from browsing evidence, never saved or archived timestamps", () => {
  const records = [result("history", 1000), { ...result("open"), open: true, lastAccessed: 2000 },
    { ...result("saved"), lastVisitTime: 3000, bookmarkSavedAt: 3000, lastAccessed: 4000 },
    { ...result("tag"), lastVisitTime: 5000, taggedAt: 5000 }, result("future", now + 1)];
  assert.deepEqual(searchTimelineEvents(records, new Map(), { now }).map(event => [event.resultId, event.kind]), [["history", "Visited"], ["open", "Active"]]);
  assert.equal(searchTimelineEvents(records, new Map(), { since: 1500, now }).length, 1);
});

test("repeat visits stay distinct; enrichment retains a last-visit identity; empty is authoritative", () => {
  const records = [result("a", 3000)];
  const before = searchTimelineEvents(records, new Map(), { now });
  const visits = new Map([["a", [{ visitId: "1", visitTime: 1000 }, { visitId: "2", visitTime: 3000 }, { visitTime: 3000 }]]]);
  const after = searchTimelineEvents(records, visits, { now });
  assert.equal(after.length, 2);
  assert.equal(after[1].id, before[0].id);
  assert.equal(searchTimelineEvents(records, new Map([["a", []]]), { now }).length, 0);
});

test("nonoverlapping pages use one row; only collisions add rows; no events are lost", () => {
  const records = [result("a", 1000), result("b", 50000), result("c", 99000)];
  const events = searchTimelineEvents(records, new Map(), { now });
  const viewport = { start: 0, end: 100000 };
  assert.equal(searchTimelineRows(events, viewport, 1000, "visits").length, 1);
  const overlapping = [...events, { ...events[1], id: "other", resultId: "other" }];
  const rows = searchTimelineRows(overlapping, viewport, 1000, "visits");
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.flatMap(row => row.flatMap(mark => mark.events.map(event => event.id))).sort(), overlapping.map(event => event.id).sort());
});

test("single occurrence gets a usable extent; dense returns merge losslessly", () => {
  assert.equal(searchTimelineExtent([]), null);
  const events = Array.from({ length: 50 }, (_, i) => ({ id: String(i), resultId: "a", url: "https://a.example/", timestamp: 100000 + i, laneId: "a", activityId: "a" }));
  const extent = searchTimelineExtent(events);
  assert.ok(extent.end - extent.start >= 60000);
  const rows = searchTimelineRows(events, extent, 300, "overview");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].length, 1);
  assert.equal(rows[0][0].events.length, events.length);
});
