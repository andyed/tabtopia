import test from "node:test";
import assert from "node:assert/strict";

import {
  pageMatcher, parseSearchQuery, passesFilters, requiresState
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
  for (const text of ["starred", "is:star", "this:starred", "is:starred.html", "well-known", "Subtitle:foo", "5\" pipe", "--flag"]) {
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

test("matches pages inside nested bookmark folders", () => {
  const isStarred = pageMatcher([{ children: [{ title: "Folder", children: [
    { title: "Saved", url: "https://example.com/saved" }
  ] }] }]);
  assert.equal(isStarred("https://example.com/saved"), true);
  assert.equal(isStarred("https://example.com/other"), false);
  assert.equal(isStarred(""), false);
});
