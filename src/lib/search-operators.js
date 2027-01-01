import { normalizeIdentity } from "./revisit-model.js";
import { normalizeQuery } from "./tab-recall.js";

// One query part: optional "-", optional field, then a quoted phrase or a word.
// Curly quotes count because macOS substitutes them while typing. A quote still
// being typed has no closing mark and runs to the end of the query.
const PART = /(-(?=[^\s-]))?(?:(title|site|url|is):)?(?:["“”]([^"“”]*)(["“”]|$)|(\S*))/giu;
const IS_VALUES = new Set(["starred", "open"]);

/**
 * Split a search box query into free text and filters.
 *
 *   title:word  site:github.com  url:/pull/  is:open  is:starred
 *   "exact phrase"  -word  (and "-" before any of the above)
 *
 * Every filter must pass. Unquoted values match inside words, like free text
 * does, so results narrow as you type; quoted and excluded words match whole
 * words, so `-art` does not also remove "start". A field with no value yet is
 * ignored, and an unknown `is:` value stays free text. "Starred" means a Chrome
 * bookmark, the same pages the Stars view maps.
 */
export function parseSearchQuery(query) {
  const words = [];
  const filters = [];
  for (const [part, minus, rawField, phrase, closing, word] of String(query || "").matchAll(PART)) {
    if (!part.trim() || part === "-") continue;
    const quoted = phrase !== undefined;
    const value = clean(quoted ? phrase : word);
    const negated = Boolean(minus);
    let field = rawField?.toLowerCase() || "";
    if (!value) continue;
    if (field === "is" && !IS_VALUES.has(value)) {
      words.push(part);
      continue;
    }
    if (!field && !quoted && !negated) {
      words.push(part);
      continue;
    }
    if (field === "site") {
      const host = siteHost(value);
      if (host) filters.push({ field, negated, value: host });
      continue;
    }
    if (!field) field = "text";
    filters.push({ field, negated, value, quoted, complete: !quoted || closing !== "" });
  }

  const text = words.join(" ");
  const phrases = filters.filter(filter => filter.field === "text" && !filter.negated);
  return {
    text,
    filters,
    // Words that score and admit a page. A phrase alone is still a text search.
    tokens: normalizeQuery(text || phrases.map(filter => filter.value).join(" ")),
    historyText: historyText(text, filters)
  };
}

// chrome.history understands plain words only, so this asks it for a superset
// and the filters re-check the answers. Values go in as typed: split into
// "127 0 0 1", a host finds nothing, because Chrome rejects repeated words. Its
// URLs are percent-encoded, so a url: phrase with spaces would find nothing too.
function historyText(text, filters) {
  const values = filters
    .filter(filter => !filter.negated && filter.field !== "is")
    .filter(filter => !(filter.field === "url" && filter.value.includes(" ")))
    .map(filter => filter.value);
  return [...new Set(clean([text, ...values].join(" ")).split(" "))].join(" ");
}

/** True when the query limits results to pages with this `is:` state. */
export function requiresState(parsed, state) {
  return parsed.filters.some(filter => filter.field === "is" && filter.value === state && !filter.negated);
}

/** Test a `{ title, url, summary, tags, open, starred }` page against every filter. */
export function passesFilters(parsed, page) {
  return parsed.filters.every(filter => matchesFilter(filter, page) !== filter.negated);
}

/** Build a `url => boolean` test that matches pages the way search merges them. */
export function pageMatcher(items) {
  const pages = new Set();
  const visit = nodes => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const page = node?.url && normalizeIdentity(node.url)?.page;
      if (page) pages.add(page);
      visit(node?.children);
    }
  };
  visit(items);
  return url => pages.has(normalizeIdentity(url || "")?.page);
}

function matchesFilter(filter, page) {
  const wholeWords = filter.quoted || filter.negated;
  switch (filter.field) {
    case "is":
      return Boolean(filter.value === "open" ? page.open : page.starred);
    case "site":
      return matchesSite(filter.value, page.url);
    case "url":
      return urlForms(page.url).some(url => url.includes(filter.value));
    case "title":
      return wholeWords ? hasWords(page.title, filter) : clean(page.title).includes(filter.value);
    default:
      return [page.title, page.summary, ...urlForms(page.url), ...(page.tags || [])]
        .some(value => hasWords(value, filter));
  }
}

function hasWords(value, { value: words, complete }) {
  const text = clean(value);
  for (let at = text.indexOf(words); at >= 0; at = text.indexOf(words, at + 1)) {
    const end = at + words.length;
    const startsClean = !(isWordEnd(text.slice(0, at)) && isWordStart(words));
    const endsClean = !complete || !(isWordEnd(words) && isWordStart(text.slice(end)));
    if (startsClean && endsClean) return true;
  }
  return false;
}

function isWordStart(value) {
  return /^[\p{L}\p{N}]/u.test(value);
}

function isWordEnd(value) {
  return /[\p{L}\p{N}]$/u.test(value);
}

// "github.com" covers its subdomains; a bare name such as "github" matches
// that label anywhere in the host.
function matchesSite(site, url) {
  const host = `.${hostname(url)}`;
  return site.includes(".") ? host.endsWith(`.${site}`) : `${host}.`.includes(`.${site}.`);
}

function siteHost(value) {
  return value.replace(/^[a-z]+:\/\//u, "").replace(/[/?#:].*$/u, "").replace(/^www\./u, "").replace(/^\.+|\.+$/gu, "");
}

function hostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function urlForms(url) {
  const raw = clean(url);
  try {
    return [raw, clean(decodeURIComponent(url))];
  } catch {
    return [raw];
  }
}

function clean(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
}
