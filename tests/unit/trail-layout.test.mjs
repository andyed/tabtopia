import test from "node:test";
import assert from "node:assert/strict";
import { packTrailSegments } from "../../src/lib/trail-layout.js";

const segment = (id, startTime, endTime, extra = {}) => ({ id, startTime, endTime, ...extra });
const ids = rows => rows.map(row => row.map(item => item.id));

test("successive windows reuse a row while overlapping windows remain separate", () => {
  const input = [segment("c", 30, 40), segment("b", 5, 15), segment("a", 0, 10)];
  assert.deepEqual(ids(packTrailSegments(input)), [["a", "c"], ["b"]]);
  assert.deepEqual(input.map(item => item.id), ["c", "b", "a"]);
});

test("a month of successive windows does not require a month of rows", () => {
  const windows = Array.from({ length: 30 }, (_, day) => segment(`day-${day}`, day * 100, day * 100 + 20));
  assert.deepEqual(packTrailSegments(windows).map(row => row.length), [30]);
});

test("touching intervals and favicon target clearance do not collide", () => {
  const input = [segment("a", 0, 10), segment("b", 10, 20), segment("c", 21, 30)];
  assert.deepEqual(ids(packTrailSegments(input, { gap: 12 })), [["a"], ["b"], ["c"]]);
});

test("unattributed history and undated tabs cannot be packed into known windows", () => {
  const input = [segment("live", 1, 10), segment("history", 20, 30, { separate: true }), segment("undated", null, null)];
  assert.deepEqual(ids(packTrailSegments(input)), [["live"], ["history"], ["undated"]]);
});
