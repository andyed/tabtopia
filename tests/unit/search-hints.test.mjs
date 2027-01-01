import test from "node:test";
import assert from "node:assert/strict";

import { searchHints } from "../../src/lib/search-hints.js";

const NOW = new Date(2027, 0, 1, 12).getTime();
const SOURCES = {
  openItems: [{ url: "https://www.github.com/a" }, { url: "chrome://settings" }],
  bookmarkItems: [{ url: "https://github.com/b" }, { url: "https://example.com/" }]
};
const hints = (text, sources = SOURCES) => searchHints(text, sources, NOW);
const syntax = (text, sources) => hints(text, sources)?.options.map(option => option.syntax);

test("a colon lists every filter, with or without a space or other words", () => {
  const all = ["title:", "site:", "url:", "is:", "last:", "after:", "before:"];
  for (const text of [":", ": ", "shader :"]) assert.deepEqual(syntax(text), all, text);
  assert.deepEqual(syntax(":t"), ["title:"]);
  assert.deepEqual(syntax("-:is"), ["-is:"]);
});

test("a prefix lists its values", () => {
  assert.deepEqual(syntax("is:"), ["is:open", "is:starred"]);
  assert.deepEqual(syntax("notes -IS:s"), ["-is:starred"]);
  assert.deepEqual(syntax("last:"), ["last:24h", "last:7d", "last:30d", "last:3m"]);
  assert.deepEqual(syntax("last:5"), ["last:5h", "last:5d", "last:5w", "last:5m", "last:5y"]);
  assert.deepEqual(syntax("after:"), ["after:today", "after:yesterday", "after:2026-12-25", "after:2027-01", "after:2027"]);
  assert.deepEqual(syntax("site:"), ["site:github.com", "site:example.com"]);
});

test("prefixes without known values explain themselves", () => {
  assert.equal(hints("title:").options[0].insert, "");
  assert.equal(hints("site:", {}).options[0].insert, "");
});

test("replaces only the word at the caret and highlights only an empty value", () => {
  assert.equal(hints("shader -is:o").start, 7);
  assert.equal(hints("x site:git").start, 2);
  assert.equal(hints("shader : ").start, 7);
  assert.equal(hints("is:").preselect, true);
  assert.equal(hints("site:git").preselect, false);
});

test("stays out of the way of ordinary text and finished filters", () => {
  for (const text of ["", "shader", "is:open", "is:open ", "re: ", "http://", "12:30", "title:shader", "tag:", "site:nowhere"]) {
    assert.equal(hints(text), null, text);
  }
});
