import test from "node:test";
import assert from "node:assert/strict";

import { parseSearchOperators, starredPageMatcher } from "../../src/lib/search-operators.js";

test("reads is:starred anywhere in the query, in any case", () => {
  assert.deepEqual(parseSearchOperators("is:starred"), { text: "", starred: true });
  assert.deepEqual(parseSearchOperators("  webgl IS:Starred  notes "), { text: "webgl notes", starred: true });
});

test("leaves ordinary text and half-typed operators alone", () => {
  for (const text of ["starred", "is:star", "is: starred", "this:starred", "is:starred.html"]) {
    assert.deepEqual(parseSearchOperators(text), { text, starred: false });
  }
  assert.deepEqual(parseSearchOperators(null), { text: "", starred: false });
});

test("matches starred pages inside nested bookmark folders", () => {
  const isStarred = starredPageMatcher([{ children: [{ title: "Folder", children: [
    { title: "Saved", url: "https://example.com/saved" }
  ] }] }]);
  assert.equal(isStarred("https://example.com/saved"), true);
  assert.equal(isStarred("https://example.com/other"), false);
  assert.equal(isStarred(""), false);
});
