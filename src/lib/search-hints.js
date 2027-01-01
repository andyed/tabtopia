// What the search box suggests while a filter is being typed. Pure: the
// dropdown in newtab/search-syntax-hints.js draws and applies these.

const PREFIXES = [
  { field: "title", meaning: "Words in the title" },
  { field: "site", meaning: "One website" },
  { field: "url", meaning: "Text in the address" },
  { field: "is", meaning: "Open or starred" },
  { field: "last", meaning: "Visited in the last few days" },
  { field: "after", meaning: "Visited on or after a date" },
  { field: "before", meaning: "Visited before a date" }
];
const FIELDS = PREFIXES.map(prefix => prefix.field).join("|");
// The word at the caret: ":" or ": " or ":ti" opens the list of filters, and a
// full prefix opens its values.
const PREFIX_AT_CARET = /(?:^|\s)(-?)(:\s?|:[a-z]+)$/iu;
const VALUE_AT_CARET = new RegExp(`(?:^|\\s)(-?)(${FIELDS}):([^\\s"“”]*)$`, "iu");
const MAX_VALUES = 8;
const AGES = { h: "hour", d: "day", w: "week", m: "month", y: "year" };

/**
 * Suggestions for the text before the caret, or null when none apply.
 * `start` is where the replaced text begins; an option without `insert` only
 * explains. `preselect` is true while nothing but the prefix has been typed, so
 * Enter can pick the first option without hijacking a finished query.
 */
export function searchHints(textBeforeCaret, sources = {}, now = Date.now()) {
  const text = String(textBeforeCaret || "");
  const prefix = PREFIX_AT_CARET.exec(text);
  if (prefix) return prefixHints(text, prefix);
  const value = VALUE_AT_CARET.exec(text);
  return value ? valueHints(text, value, sources, now) : null;
}

function prefixHints(text, [, minus, typed]) {
  const wanted = typed.slice(1).trim().toLowerCase();
  const options = PREFIXES
    .filter(({ field }) => field.startsWith(wanted))
    .map(({ field, meaning }) => ({ syntax: `${minus}${field}:`, meaning, insert: `${minus}${field}:` }));
  return options.length > 0
    ? { start: text.length - typed.length - minus.length, options, preselect: true }
    : null;
}

function valueHints(text, [, minus, rawField, value], sources, now) {
  const field = rawField.toLowerCase();
  const typed = value.toLowerCase();
  const start = text.length - typed.length - field.length - 1 - minus.length;
  const option = ([name, meaning]) => {
    const syntax = `${minus}${field}:${name}`;
    return { syntax, meaning, insert: `${syntax} ` };
  };
  const values = valuesFor(field, typed, sources, now);
  if (values.some(([name]) => name === typed)) return null;
  const options = values.slice(0, MAX_VALUES).map(option);
  if (options.length === 0 && !typed) {
    const example = EXAMPLES[field];
    if (example) options.push({ syntax: `${minus}${field}:${example[0]}`, meaning: example[1], insert: "" });
  }
  return options.length > 0 ? { start, options, preselect: !typed } : null;
}

const EXAMPLES = {
  title: ["shader", "Words in the title"],
  url: ["/pull/", "Text in the address"],
  site: ["github.com", "One website"]
};

function valuesFor(field, typed, sources, now) {
  switch (field) {
    case "is":
      return startingWith(typed, [["open", "Open in a tab now"], ["starred", "Bookmarked"]]);
    case "last":
      return /^\d{1,4}$/u.test(typed) && Number(typed) > 0
        ? Object.keys(AGES).map(unit => age(Number(typed), unit))
        : startingWith(typed, [age(24, "h"), age(7, "d"), age(30, "d"), age(3, "m")]);
    case "after":
    case "before":
      return startingWith(typed, dateValues(now));
    case "site":
      return siteNames(sources).filter(([host]) => host.includes(typed));
    default:
      return [];
  }
}

function age(count, unit) {
  return [`${count}${unit}`, `${count} ${AGES[unit]}${count === 1 ? "" : "s"}`];
}

function dateValues(now) {
  const today = new Date(now);
  const day = offset => new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
  const month = new Date(today.getFullYear(), today.getMonth(), 1);
  const show = (date, options) => date.toLocaleDateString(undefined, options);
  const full = { weekday: "short", month: "short", day: "numeric" };
  return [
    ["today", show(day(0), full)],
    ["yesterday", show(day(1), full)],
    [isoDay(day(7)), show(day(7), full)],
    [isoDay(month).slice(0, 7), show(month, { month: "long", year: "numeric" })],
    [String(today.getFullYear()), "Start of the year"]
  ];
}

function isoDay(date) {
  const two = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function siteNames({ openItems, bookmarkItems } = {}) {
  return counted([...array(openItems), ...array(bookmarkItems)].map(item => hostOf(item?.url || item?.data?.url)));
}

// Most used first, labelled with how many pages each one covers.
function counted(names) {
  const counts = new Map();
  for (const name of names) if (name) counts.set(name, (counts.get(name) || 0) + 1);
  return [...counts]
    .sort(([left, leftCount], [right, rightCount]) => rightCount - leftCount || left.localeCompare(right))
    .map(([name, count]) => [name, `${count} ${count === 1 ? "page" : "pages"}`]);
}

function hostOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? hostname.replace(/^www\./u, "") : "";
  } catch {
    return "";
  }
}

function startingWith(typed, values) {
  return values.filter(([value]) => value.startsWith(typed));
}

function array(value) {
  return Array.isArray(value) ? value : [];
}
