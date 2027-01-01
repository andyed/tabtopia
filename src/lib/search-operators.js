import { normalizeIdentity } from "./revisit-model.js";

const STARRED = /^is:starred$/iu;

/**
 * Split filter operators out of a search box query. Only a complete,
 * whitespace-delimited `is:starred` is an operator; anything else, including a
 * half-typed `is:star`, stays ordinary search text.
 *
 * "Starred" means a Chrome bookmark, the same pages the Stars view maps.
 */
export function parseSearchOperators(query) {
  const words = String(query || "").trim().split(/\s+/u).filter(Boolean);
  const text = words.filter(word => !STARRED.test(word));
  return { text: text.join(" "), starred: text.length < words.length };
}

/** Build a `url => boolean` test that matches pages the way search merges them. */
export function starredPageMatcher(bookmarks) {
  const pages = new Set();
  const visit = nodes => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      const page = node?.url && normalizeIdentity(node.url)?.page;
      if (page) pages.add(page);
      visit(node?.children);
    }
  };
  visit(bookmarks);
  return url => pages.has(normalizeIdentity(url || "")?.page);
}
