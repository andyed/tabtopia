import test from "node:test";
import assert from "node:assert/strict";
import { buildTrailMarks, trailDetailLevel } from "../../src/lib/trail-detail.js";

const MINUTE = 60000;
const HOUR = 60 * MINUTE;
const event = (id, minute, host = "a", activityId = "activity:a", laneId = "window:1") => ({
  id, timestamp: minute * MINUTE, url: `https://${host}.example/${id}`, activityId, laneId
});
const ids = marks => marks.map(mark => mark.events.map(item => item.id));

test("visible duration selects semantic detail with hysteresis at both boundaries", () => {
  assert.equal(trailDetailLevel(30 * MINUTE), "visits");
  assert.equal(trailDetailLevel(12 * HOUR), "activities");
  assert.equal(trailDetailLevel(7 * 24 * HOUR), "overview");
  assert.equal(trailDetailLevel(2.05 * HOUR, "visits"), "visits");
  assert.equal(trailDetailLevel(1.95 * HOUR, "activities"), "activities");
  assert.equal(trailDetailLevel(2.2 * HOUR, "visits"), "activities");
  assert.equal(trailDetailLevel(1.8 * HOUR, "activities"), "visits");
  assert.equal(trailDetailLevel(74 * HOUR, "activities"), "activities");
  assert.equal(trailDetailLevel(70 * HOUR, "overview"), "overview");
  assert.equal(trailDetailLevel(79 * HOUR, "activities"), "overview");
  assert.equal(trailDetailLevel(65 * HOUR, "overview"), "activities");
});

test("same geometry reveals activity, site runs, then individual returns", () => {
  const events = [event("a", 10), event("b", 20), event("c", 30, "b"), event("d", 40)];
  const view = { start: 0, end: 60 * MINUTE, width: 1200 };
  assert.deepEqual(ids(buildTrailMarks(events, { ...view, level: "overview" })), [["a", "b", "c", "d"]]);
  assert.deepEqual(ids(buildTrailMarks(events, { ...view, level: "activities" })), [["a", "b"], ["c"], ["d"]]);
  assert.deepEqual(ids(buildTrailMarks(events, { ...view, level: "visits" })), [["a"], ["b"], ["c"], ["d"]]);
});

test("overview respects activity boundaries, idle gaps, and window provenance", () => {
  const events = [event("a", 10), event("b", 20, "a", "activity:b"), event("c", 30, "a", "activity:b", "window:2"), event("d", 70, "a", "activity:b", "window:2")];
  assert.deepEqual(ids(buildTrailMarks(events, { start: 0, end: 90 * MINUTE, width: 1200, level: "overview" })), [["a"], ["b"], ["c"], ["d"]]);
});

test("dense collision summaries retain every visible ID exactly once without mutating source", () => {
  const events = Array.from({ length: 80 }, (_, i) => event(`dense-${i}`, 20 + i / 1000));
  events.push(event("outside", 90), { ...event("undated", 0), timestamp: null });
  const original = structuredClone(events);
  for (const level of ["overview", "activities", "visits"]) {
    const marks = buildTrailMarks(events, { start: 0, end: HOUR, width: 680, level });
    assert.equal(marks.length, 1);
    assert.deepEqual(marks.flatMap(mark => mark.events.map(item => item.id)).sort(), events.slice(0, 80).map(item => item.id).sort());
  }
  assert.deepEqual(events, original);
});
