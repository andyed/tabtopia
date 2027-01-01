import { normalizeIdentity } from "./revisit-model.js";
import { normalizeQuery } from "./tab-recall.js";

// One query part: optional "-", optional field, then a quoted phrase or a word.
// Curly quotes count because macOS substitutes them while typing. A quote still
// being typed has no closing mark and runs to the end of the query.
const PART = /(-(?=[^\s-]))?(?:(title|site|url|is|after|before|last):)?(?:["“”]([^"“”]*)(["“”]|$)|(\S*))/giu;
const IS_VALUES = new Set(["starred", "open"]);
const DATE_FIELDS = new Set(["after", "before", "last"]);
// A date whose ending is still to come: "20", "2026-", "2026-12-0", "7", "yest".
const UNFINISHED_DATE = /^(?:\d{1,3}|\d{4}[-/]0?|\d{4}[-/]\d{1,2}[-/]0?)$/u;

/**
 * Split a search box query into free text and filters.
 *
 *   title:word  site:github.com  url:/pull/  is:open  is:starred
 *   after:2026-12-01  before:2027  last:7d
 *   "exact phrase"  -word  (and "-" before any of the above)
 *
 * Every filter must pass. Unquoted values match inside words, like free text
 * does, so results narrow as you type; quoted and excluded words match whole
 * words, so `-art` does not also remove "start". A field with no value yet is
 * ignored, and an unknown `is:` value stays free text. "Starred" means a Chrome
 * bookmark, the same pages the Stars view maps.
 *
 * Dates are local. `after:` includes its date and `before:` excludes it, so
 * `after:2026-12 before:2027` is December. Both also take today, yesterday or
 * an age such as 30d. A lone ":" asks for the syntax list and is not a word.
 */
export function parseSearchQuery(query, now = Date.now()) {
  const words = [];
  const filters = [];
  const source = String(query || "").trimEnd();
  for (const match of source.matchAll(PART)) {
    const [part, minus, rawField, phrase, closing, word] = match;
    if (!part.trim() || part === "-" || part === ":") continue;
    const quoted = phrase !== undefined;
    const value = clean(quoted ? phrase : word);
    const negated = Boolean(minus);
    let field = rawField?.toLowerCase() || "";
    if (!value) continue;
    if (field === "is" && !IS_VALUES.has(value)) {
      words.push(part);
      continue;
    }
    if (DATE_FIELDS.has(field)) {
      const range = dateRange(field, value, now);
      const typing = match.index + part.length === source.length && isUnfinishedDate(field, value);
      if (range) filters.push({ field: "date", negated, value, ...range });
      else if (!typing) words.push(part);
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
    historyText: historyText(text, filters),
    historyRange: historyRange(filters)
  };
}

/** False when nothing has been asked yet, such as ":" or "title:". */
export function hasSearch(parsed) {
  return Boolean(parsed.text) || parsed.filters.length > 0;
}

// chrome.history understands plain words only, so this asks it for a superset
// and the filters re-check the answers. Values go in as typed: split into
// "127 0 0 1", a host finds nothing, because Chrome rejects repeated words. Its
// URLs are percent-encoded, so a url: phrase with spaces would find nothing too.
function historyText(text, filters) {
  const values = filters
    .filter(filter => !filter.negated && !["is", "date"].includes(filter.field))
    .filter(filter => !(filter.field === "url" && filter.value.includes(" ")))
    .map(filter => filter.value);
  return [...new Set(clean([text, ...values].join(" ")).split(" "))].join(" ");
}

// The span of visits worth asking Chrome for, or null without a date filter.
// Excluding "the last week" means the last visit was before it.
function historyRange(filters) {
  const dates = filters.filter(filter => filter.field === "date");
  if (dates.length === 0) return null;
  const { start, end } = intersect(dates.map(({ negated, start: from, end: until }) => {
    if (!negated) return { start: from, end: until };
    return until === Infinity ? { start: 0, end: from } : { start: until, end: Infinity };
  }));
  return { startTime: start, endTime: end === Infinity ? undefined : end };
}

function intersect(ranges) {
  return {
    start: Math.max(0, ...ranges.map(range => range.start)),
    end: Math.min(Infinity, ...ranges.map(range => range.end))
  };
}

/** True when a filter of this kind is present and not negated. */
export function requiresField(parsed, field) {
  return parsed.filters.some(filter => filter.field === field && !filter.negated);
}

/** True when the query limits results to pages with this `is:` state. */
export function requiresState(parsed, state) {
  return parsed.filters.some(filter => filter.field === "is" && filter.value === state && !filter.negated);
}

/**
 * Test a page against every filter. Pages are `{ title, url, summary, tags,
 * open, starred }` plus the dates known for them: `savedAt`, `lastAccessed`
 * (its tab), `visitTimes`, and `visitedInRange` when Chrome History has already
 * matched one of its visits to this query's dates.
 */
export function passesFilters(parsed, page) {
  return parsed.filters.every(filter => filter.field === "date"
    || matchesFilter(filter, page) !== filter.negated)
    && matchesDates(parsed, page);
}

// A date means when the page was saved for is:starred, when its tab was last
// used for is:open, and any known visit otherwise (saving a page counts as one).
function matchesDates(parsed, page) {
  const dates = parsed.filters.filter(filter => filter.field === "date");
  if (dates.length === 0) return true;
  const starred = requiresState(parsed, "starred");
  const open = requiresState(parsed, "open");
  const times = (starred ? [page.savedAt]
    : open ? [page.lastAccessed]
      : [page.savedAt, page.lastAccessed, ...(page.visitTimes || [])]
  ).filter(time => time > 0);
  const within = ({ start, end }) => times.some(time => time >= start && time < end);

  // Required dates must hold for one and the same visit.
  const required = dates.filter(filter => !filter.negated);
  if (required.length > 0 && !(page.visitedInRange && !starred && !open) && !within(intersect(required))) return false;
  const excluded = dates.filter(filter => filter.negated);
  return excluded.length === 0 || (times.length > 0 && !excluded.some(within));
}

/** Build a `url => items` lookup that matches pages the way search merges them. */
export function pageLookup(items) {
  const pages = new Map();
  const visit = nodes => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const page = node?.url && normalizeIdentity(node.url)?.page;
      if (page) pages.set(page, [...(pages.get(page) || []), node]);
      visit(node?.children);
    }
  };
  visit(items);
  return url => pages.get(normalizeIdentity(url || "")?.page) || [];
}

/** Build a `url => { starred, savedAt }` lookup for pages held elsewhere, such as open tabs. */
export function bookmarkFacts(bookmarkItems) {
  const bookmarksFor = pageLookup(bookmarkItems);
  return url => {
    const bookmarks = bookmarksFor(url);
    return {
      starred: bookmarks.length > 0,
      savedAt: latest(bookmarks, "dateAdded")
    };
  };
}

/** The newest positive timestamp under `key`, or 0. */
export function latest(items, key) {
  return Math.max(0, ...items.map(item => Number(item?.[key]) || 0));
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

function dateRange(field, value, now) {
  const age = ageStart(value, now);
  if (field === "last") return age === null ? null : { start: age, end: Infinity };
  const start = age ?? namedDay(value, now) ?? calendarStart(value);
  if (start === null) return null;
  return field === "after" ? { start, end: Infinity } : { start: -Infinity, end: start };
}

// "12h", "7d", "2w", "3m" (months) or "1y" before now.
function ageStart(value, now) {
  const [, digits, unit] = /^(\d{1,4})([hdwmy])$/u.exec(value) || [];
  const count = Number(digits);
  if (!count) return null;
  if (unit === "h") return now - count * 60 * 60 * 1000;
  const date = new Date(now);
  if (unit === "d" || unit === "w") {
    date.setDate(date.getDate() - count * (unit === "w" ? 7 : 1));
    return date.getTime();
  }
  const day = date.getDate();
  date.setDate(1);
  date.setMonth(date.getMonth() - count * (unit === "y" ? 12 : 1));
  // A month back from the 31st is the last day of a shorter month.
  date.setDate(Math.min(day, new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()));
  return date.getTime();
}

function namedDay(value, now) {
  if (value !== "today" && value !== "yesterday") return null;
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  if (value === "yesterday") date.setDate(date.getDate() - 1);
  return date.getTime();
}

// 2026, 2026-12 or 2026-12-01, at local midnight.
function calendarStart(value) {
  const match = /^(\d{4})(?:([-/])(\d{1,2})(?:\2(\d{1,2}))?)?$/u.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[3] ?? 1), Number(match[4] ?? 1)];
  const date = new Date(year, month - 1, day);
  const real = year >= 1000 && date.getMonth() === month - 1 && date.getDate() === day;
  return real ? date.getTime() : null;
}

function isUnfinishedDate(field, value) {
  if (field === "last") return /^\d{1,4}$/u.test(value);
  return UNFINISHED_DATE.test(value) || "today".startsWith(value) || "yesterday".startsWith(value);
}

function clean(value) {
  return String(value || "").normalize("NFKC").toLocaleLowerCase().replace(/\s+/gu, " ").trim();
}
