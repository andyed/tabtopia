import test from "node:test";
import assert from "node:assert/strict";

import {
  hasSearch, parseSearchQuery, passesFilters, requiresState, bookmarkFacts
} from "../../src/lib/search-operators.js";

const PAGE = {
  title: "Starting a WebGL Shader Notebook",
  url: "https://docs.github.com/en/pull/42?tab=files%20changed",
  summary: "Camera effects, explained step by step",
  tags: ["creative coding"],
  open: true,
  starred: false
};
const passes = (query, page = PAGE) => passesFilters(parseSearchQuery(query), page);

test("separates words from filters in any order and case", () => {
  const parsed = parseSearchQuery("  webgl IS:Starred  notes site:GitHub.com ");
  assert.equal(parsed.text, "webgl notes");
  assert.deepEqual(parsed.tokens, ["webgl", "notes"]);
  assert.deepEqual(parsed.filters.map(filter => `${filter.field}:${filter.value}`), ["is:starred", "site:github.com"]);
  assert.equal(requiresState(parsed, "starred"), true);
  assert.equal(requiresState(parseSearchQuery("-is:starred"), "starred"), false);
});

test("leaves ordinary text alone", () => {
  for (const text of ["starred", "is:star", "this:starred", "tag:graphics", "is:starred.html", "well-known", "Subtitle:foo", "5\" pipe", "--flag"]) {
    const parsed = parseSearchQuery(text);
    assert.equal(parsed.text, text);
    assert.deepEqual(parsed.filters, []);
  }
  for (const text of [null, "", "title:", "-", "\"\""]) {
    const parsed = parseSearchQuery(text);
    assert.equal(parsed.text, "");
    assert.deepEqual(parsed.filters, []);
  }
});

test("title: looks only at the title", () => {
  assert.equal(passes("title:shad"), true);
  assert.equal(passes("title:camera"), false);
  assert.equal(passes("title:\"webgl shader\""), true);
  assert.equal(passes("title:\"shader webgl\""), false);
});

test("site: covers subdomains but not lookalike hosts", () => {
  for (const query of ["site:github.com", "site:docs.github.com", "site:github", "site:https://www.github.com/en"]) {
    assert.equal(passes(query), true, query);
  }
  assert.equal(passes("site:hub.com"), false);
  assert.equal(passes("site:github.com", { ...PAGE, url: "https://github.com.evil.example/" }), false);
  assert.equal(passes("-site:github.com"), false);
});

test("url: matches anywhere in the address, encoded or not", () => {
  assert.equal(passes("url:/pull/"), true);
  assert.equal(passes("url:\"files changed\""), true);
  assert.equal(passes("url:notebook"), false);
});

test("quoted phrases match whole words, loosening only while being typed", () => {
  assert.equal(passes("\"webgl shader\""), true);
  assert.equal(passes("“step by step”"), true);
  assert.equal(passes("\"webgl shad\""), false);
  assert.equal(passes("\"webgl shad"), true);
});

test("excluded words match whole words across title, address, summary and tags", () => {
  assert.equal(passes("-art"), true);
  assert.equal(passes("-shader"), false);
  assert.equal(passes("-camera"), false);
  assert.equal(passes("-pull"), false);
  assert.equal(passes("-coding"), false);
  assert.equal(passes("-\"step by step\""), false);
});

test("is:open and is:starred combine and negate", () => {
  assert.equal(passes("is:open -is:starred"), true);
  assert.equal(passes("is:starred"), false);
  assert.equal(passes("-is:open"), false);
});

test("sends Chrome History plain words and never the excluded ones", () => {
  assert.equal(parseSearchQuery("notes site:github.com -draft is:starred").historyText, "notes github.com");
  assert.equal(parseSearchQuery("site:127.0.0.1").historyText, "127.0.0.1");
  assert.equal(parseSearchQuery("\"step by step\"").historyText, "step by");
  assert.equal(parseSearchQuery("url:\"files changed\"").historyText, "");
});

test("finds saved pages inside nested bookmark folders", () => {
  const factsFor = bookmarkFacts([{ children: [{ title: "Folder", children: [
    { title: "Saved", url: "https://example.com/saved", dateAdded: 5 }
  ] }] }]);
  assert.deepEqual(factsFor("https://example.com/saved"), { starred: true, savedAt: 5 });
  assert.deepEqual(factsFor("https://example.com/other"), { starred: false, savedAt: 0 });
  assert.equal(factsFor("").starred, false);
});

const NOON = new Date(2027, 0, 1, 12).getTime();
const at = (...date) => new Date(...date).getTime();
const dated = (query, page) => passesFilters(parseSearchQuery(query, NOON), { ...PAGE, open: false, ...page });

test("after: includes its date and before: excludes it, in local time", () => {
  const visited = (...date) => ({ visitTimes: [at(...date)] });
  assert.equal(dated("after:2026-12-05", visited(2026, 11, 5, 0)), true);
  assert.equal(dated("after:2026-12-05", visited(2026, 11, 4, 23)), false);
  assert.equal(dated("before:2026-12-05", visited(2026, 11, 5, 0)), false);
  assert.equal(dated("after:2026-12 before:2027", visited(2026, 11, 31, 23)), true);
  assert.equal(dated("after:2026/12/5", visited(2026, 11, 5)), true);
  assert.equal(dated("after:today", visited(2026, 11, 31, 23)), false);
  assert.equal(dated("after:yesterday before:today", visited(2026, 11, 31, 23)), true);
});

test("ages count back from now, clamping short months", () => {
  const start = (query, now = NOON) => parseSearchQuery(query, now).historyRange.startTime;
  assert.equal(start("last:12h"), at(2027, 0, 1, 0));
  assert.equal(start("last:2w"), at(2026, 11, 18, 12));
  assert.equal(start("last:1m", at(2027, 2, 31, 12)), at(2027, 1, 28, 12));
  assert.equal(start("last:1y"), at(2026, 0, 1, 12));
  assert.equal(parseSearchQuery("before:30d", NOON).historyRange.endTime, at(2026, 11, 2, 12));
});

test("both dates must hold for the same visit", () => {
  const page = { visitTimes: [at(2026, 9, 1), at(2026, 11, 20)] };
  assert.equal(dated("after:2026-11 before:2026-12", page), false);
  assert.equal(dated("after:2026-11 before:2026-12", { ...page, visitedInRange: true }), true);
  assert.equal(dated("-last:7d", page), true);
  assert.equal(dated("-last:30d", page), false);
  assert.equal(dated("-last:7d", {}), false);
});

test("dates mean saved for is:starred and last used for is:open", () => {
  const page = { starred: true, open: true, savedAt: at(2026, 5, 1), lastAccessed: at(2026, 11, 1), visitTimes: [NOON], visitedInRange: true };
  assert.equal(dated("last:7d", page), true);
  assert.equal(dated("is:starred last:7d", page), false);
  assert.equal(dated("is:starred before:2026-07", page), true);
  assert.equal(dated("is:open last:7d", page), false);
  assert.equal(dated("is:open before:2026-12-02", page), true);
});

test("asks Chrome for the span the dates leave", () => {
  const range = query => parseSearchQuery(query, NOON).historyRange;
  assert.equal(range("shader"), null);
  assert.deepEqual(range("after:2026-11 before:2026-12"), { startTime: at(2026, 10, 1), endTime: at(2026, 11, 1) });
  assert.deepEqual(range("-after:2026-12"), { startTime: 0, endTime: at(2026, 11, 1) });
  assert.deepEqual(range("-before:2026-12"), { startTime: at(2026, 11, 1), endTime: undefined });
});

test("unfinished dates wait, impossible ones stay text", () => {
  for (const query of ["after:20", "after:2026-", "after:2026-12-0", "before:yes", "last:7", ":", "- :"]) {
    assert.equal(hasSearch(parseSearchQuery(query)), false, query);
  }
  for (const query of ["after:2026-13", "after:2026-02-30", "last:fm", "last:0d", "after:20 notes"]) {
    const parsed = parseSearchQuery(query);
    assert.deepEqual(parsed.filters, [], query);
    assert.equal(parsed.text, query);
  }
});
