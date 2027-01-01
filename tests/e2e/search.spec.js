const fs = require("fs");
const os = require("os");
const path = require("path");
const { test, expect, launchExtensionContext } = require("./fixtures");

const CELL = (title) => `#treemap .cell[aria-label="${title}"]`;

async function openApp(context, server) {
  const tabs = [];
  for (const slug of ["/alpha", "/beta", "/gamma"]) {
    const tab = await context.newPage();
    await tab.goto(server + slug, { waitUntil: "load" });
    tabs.push(tab);
  }

  const nt = await context.newPage();
  await nt.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });

  await expect(nt.locator(CELL("Alpha Page"))).toHaveCount(1);
  await expect(nt.locator(CELL("Beta Page"))).toHaveCount(1);
  await expect(nt.locator(CELL("Gamma Page"))).toHaveCount(1);
  return { nt, tabs };
}

test.describe("fuzzy search", () => {
  test("is:starred keeps only bookmarked pages in the list, the treemap and the Stars map", async ({ context, extensionId, server }) => {
    const { nt } = await openApp(context, server);
    await nt.evaluate(async base => {
      await chrome.bookmarks.create({ title: "Alpha Page", url: `${base}/alpha` });
      // Saved dates have millisecond resolution; keep newest-first unambiguous.
      await new Promise(resolve => setTimeout(resolve, 20));
      await chrome.bookmarks.create({ title: "Closed Starred Notes", url: "https://example.com/closed-notes" });
    }, server);
    await nt.reload({ waitUntil: "domcontentloaded" });
    await expect(nt.locator(CELL("Beta Page"))).toHaveCount(1);

    const input = nt.locator("#tabSearch");
    const titles = nt.locator("#startPageSearch .search-serp__title");
    await input.fill("is:starred");
    await expect(titles).toHaveText(["Closed Starred Notes", "Alpha Page"]);
    await expect(nt.locator("#startPageSearch")).toHaveAttribute("aria-busy", "false");
    await expect(nt.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);
    await expect(nt.locator(CELL("Beta Page"))).toHaveClass(/cell-search-nomatch/);

    await input.fill("page is:starred");
    await expect(titles).toHaveText(["Alpha Page"]);
    await input.fill("beta is:starred");
    await expect(nt.locator("#startPageSearch .search-serp__empty-title")).toHaveText("No page matches this search");

    const stars = await context.newPage();
    await stars.goto(`chrome-extension://${extensionId}/src/newtab/stars.html?q=is%3Astarred`, { waitUntil: "domcontentloaded" });
    await expect(stars.locator(".landmark-node")).toHaveCount(2);
    await stars.locator("#starsSearch").fill("is:starred notes");
    await expect(stars.locator(".landmark-node")).toHaveCount(1);
  });

  test("filters by title, site, address, open state, exclusion and exact phrase", async ({ context, extensionId, server }) => {
    const { nt, tabs } = await openApp(context, server);
    await nt.evaluate(() => chrome.bookmarks.create({ title: "Closed Page Notes", url: "https://docs.example.com/guide/alpha" }));
    await tabs[2].close();
    await nt.reload({ waitUntil: "domcontentloaded" });
    await expect(nt.locator(CELL("Beta Page"))).toHaveCount(1);

    const input = nt.locator("#tabSearch");
    const titles = nt.locator("#startPageSearch .search-serp__title");
    const expectTitles = async (query, expected) => {
      await input.fill(query);
      await expect(nt.locator("#startPageSearch")).toHaveAttribute("data-query", query);
      await expect(nt.locator("#startPageSearch")).toHaveAttribute("aria-busy", "false");
      await expect.poll(async () => (await titles.allTextContents()).sort(), { message: query }).toEqual(expected);
    };
    await expectTitles("alpha", ["Alpha Page", "Closed Page Notes"]);
    await expectTitles("title:alpha", ["Alpha Page"]);
    await expectTitles("site:example.com", ["Closed Page Notes"]);
    await expectTitles("url:/guide/", ["Closed Page Notes"]);
    await expectTitles("page -is:open", ["Closed Page Notes", "Gamma Page"]);
    await expectTitles("page -notes -gamma", ["Alpha Page", "Beta Page"]);
    await expectTitles('"page notes"', ["Closed Page Notes"]);
    // History answers site: on its own, including pages that are closed now.
    await expectTitles("site:127.0.0.1", ["Alpha Page", "Beta Page", "Gamma Page"]);

    await expectTitles("is:open -title:beta", ["Alpha Page"]);
    await expect(nt.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);
    await expect(nt.locator(CELL("Beta Page"))).toHaveClass(/cell-search-nomatch/);

    const stars = await context.newPage();
    await stars.goto(`chrome-extension://${extensionId}/src/newtab/stars.html?q=-is%3Aopen`, { waitUntil: "domcontentloaded" });
    await expect(stars.locator(".landmark-node")).toHaveCount(1);
    await stars.locator("#starsSearch").fill("-site:example.com");
    await expect(stars.locator(".landmark-node")).toHaveCount(0);
  });

  test("filters by visit date", async ({ context, extensionId, server }) => {
    const first = await context.newPage();
    await first.goto(server + "/alpha", { waitUntil: "load" });
    await first.waitForTimeout(300);
    const between = Date.now();
    await first.waitForTimeout(300);
    await first.goto("about:blank");
    const { nt, tabs } = await openApp(context, server);
    for (const tab of [first, ...tabs]) await tab.close();

    // Alpha was visited on both sides of `between`, yet History reports only
    // its latest visit. The range query must still find the earlier one.
    const ranged = await nt.evaluate(async endTime => (await chrome.history.search({ text: "", startTime: 0, endTime }))
      .map(({ title, lastVisitTime }) => ({ title, later: lastVisitTime > endTime })), between);
    expect(ranged).toContainEqual({ title: "Alpha Page", later: true });
    expect(ranged.map(item => item.title)).not.toContain("Beta Page");

    await nt.evaluate(({ base, version }) => chrome.storage.local.set({
      tabtopiaArchiveProviderV1: {
        version, updatedAt: Date.now(), queries: {}, lastQuery: "",
        archive: { fetchedAt: Date.now(), rows: [
          { title: "Beta Page", url: `${base}/beta`, tags: ["graphics"] },
          { title: "Tagged Long Ago", url: "https://example.com/old", tags: ["creative coding"], lastVisitTime: Date.UTC(2020, 5, 1) }
        ] }
      }
    }), { base: server, version: 2 });
    await nt.reload({ waitUntil: "domcontentloaded" });

    const input = nt.locator("#tabSearch");
    const titles = nt.locator("#startPageSearch .search-serp__title");
    const expectTitles = async (query, expected) => {
      await input.fill(query);
      await expect(nt.locator("#startPageSearch")).toHaveAttribute("data-query", query);
      await expect(nt.locator("#startPageSearch")).toHaveAttribute("aria-busy", "false");
      await expect.poll(async () => (await titles.allTextContents()).sort(), { message: query }).toEqual(expected);
    };
    await expectTitles("page last:1h", ["Alpha Page", "Beta Page", "Gamma Page"]);
    await expectTitles("page before:yesterday", []);
    await expectTitles("before:2021", ["Tagged Long Ago"]);
    await expectTitles("-last:1h", ["Tagged Long Ago"]);

    const stars = await context.newPage();
    await stars.goto(`chrome-extension://${extensionId}/src/newtab/stars.html`, { waitUntil: "domcontentloaded" });
    await stars.evaluate(url => chrome.bookmarks.create({ title: "Beta Page", url }), server + "/beta");
    await stars.reload({ waitUntil: "domcontentloaded" });
    // The query carried over from the other tab would filter the map.
    await stars.locator("#starsSearch").fill("");
    await expect(stars.locator(".landmark-node")).toHaveCount(1);
    await stars.locator("#starsSearch").fill("before:yesterday");
    await expect(stars.locator(".landmark-node")).toHaveCount(0);
    await stars.locator("#starsSearch").fill("last:1d");
    await expect(stars.locator(".landmark-node")).toHaveCount(1);
  });

  test("suggests filters after a colon and values after a prefix", async ({ context, extensionId, server }) => {
    const { nt } = await openApp(context, server);
    const input = nt.locator("#tabSearch");
    const list = nt.getByRole("listbox", { name: "Search filters" });
    const options = list.getByRole("option");
    const serp = nt.locator("#startPageSearch");

    await input.click();
    await input.pressSequentially(": ");
    await expect(options.first()).toContainText("title:");
    await expect(options).toHaveCount(7);
    await nt.waitForTimeout(300);
    await expect(serp).toBeHidden();
    await expect(list).toBeVisible();
    for (const query of [":", "is:"]) {
      await input.fill(query);
      const contrasts = await list.evaluate(node => {
        const channel = value => { const c = value / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
        const light = color => { const [r, g, b] = color.match(/[\d.]+/g).map(Number); return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b); };
        return [...node.querySelectorAll("span")].map(text => {
          const own = getComputedStyle(text.parentElement).backgroundColor;
          const back = light(own === "rgba(0, 0, 0, 0)" ? getComputedStyle(node).backgroundColor : own);
          const fore = light(getComputedStyle(text).color);
          return (Math.max(fore, back) + 0.05) / (Math.min(fore, back) + 0.05);
        });
      });
      expect(Math.min(...contrasts)).toBeGreaterThanOrEqual(8);
    }

    // Arrow to is:, accept it, then accept its first value.
    await input.fill(":");
    for (let step = 0; step < 3; step += 1) await input.press("ArrowDown");
    await input.press("Enter");
    await expect(input).toHaveValue("is:");
    await expect(options).toHaveText([/is:open/, /is:starred/]);
    await input.press("Tab");
    await expect(input).toHaveValue("is:open ");
    await expect(input).toBeFocused();
    await expect(list).toBeHidden();
    await expect(serp.locator(".search-serp__title")).toHaveCount(3);

    // Escape closes only the list, and the next one clears the search.
    await input.fill("beta is:");
    await expect(list).toBeVisible();
    await input.press("Escape");
    await expect(list).toBeHidden();
    await expect(input).toHaveValue("beta is:");
    await input.press("Escape");
    await expect(input).toHaveValue("");

    for (const [view, id] of [["stars", "starsSearch"], ["sessions", "sessionSearch"], ["graph", "tabSearch"]]) {
      const page = await context.newPage();
      await page.goto(`chrome-extension://${extensionId}/src/newtab/${view}.html`, { waitUntil: "domcontentloaded" });
      const box = page.locator(`#${id}`);
      await box.fill("last:");
      await page.getByRole("option", { name: /last:7d/ }).click();
      await expect(box).toHaveValue("last:7d ");
      await expect(page.locator("#startPageSearch .search-serp__result-link").first()).toBeVisible();
      await page.close();
    }
  });

  test("dogfoods the opt-in fisheye lens with stable pointer and keyboard targets", async ({ context, extensionId, server }) => {
    const { nt } = await openApp(context, server);
    for (const slug of ["/delta-search", "/epsilon", "/zeta", "/eta", "/theta", "/iota"]) {
      const page = await context.newPage();
      await page.goto(server + slug, { waitUntil: "load" });
    }
    await nt.bringToFront();

    const input = nt.locator("#tabSearch");
    await input.fill("Page");
    const list = nt.locator("#startPageSearch .search-serp__results");
    const items = list.locator(":scope > .search-serp__result");
    await expect(items).toHaveCount(9);
    await expect(list).not.toHaveClass(/search-serp__results--fisheye/);

    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId}/src/options/options.html`, {
      waitUntil: "domcontentloaded"
    });
    const toggle = options.getByRole("switch", { name: /Magnify search results/ });
    await expect(toggle).not.toBeChecked();
    await toggle.press("Space");
    await expect(toggle).toBeChecked();
    if (process.env.TABTOPIA_VISUAL_DIR) {
      await options.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "settings-fisheye-enabled-1600x1000.png"),
        animations: "disabled",
        fullPage: true
      });
    }
    await nt.bringToFront();
    await expect(list).toHaveClass(/search-serp__results--fisheye/);
    await expect(list).toBeVisible();
    await expect.poll(() => list.evaluate(node => node.getBoundingClientRect().height))
      .toBeGreaterThan(0);

    const baseHeight = await list.evaluate(node => node.getBoundingClientRect().height);
    await items.nth(4).hover();
    await expect(items.nth(4)).toHaveAttribute("data-fisheye-active", "");
    const pointerLens = await list.evaluate(node => ({
      listHeight: node.getBoundingClientRect().height,
      heights: [...node.children].map(item => item.getBoundingClientRect().height)
    }));
    expect(pointerLens.listHeight).toBeCloseTo(baseHeight, 0);
    expect(pointerLens.heights[4]).toBeGreaterThan(pointerLens.heights[0]);

    const target = await items.nth(4).boundingBox();
    await nt.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
    await expect(items.nth(4)).toHaveAttribute("data-fisheye-active", "");

    await input.focus();
    await input.press("ArrowDown");
    await expect(items.nth(0).locator(".search-serp__result-link")).toBeFocused();
    await expect(items.nth(0)).toHaveAttribute("data-fisheye-active", "");
    await items.nth(0).locator(".search-serp__result-link").press("ArrowDown");
    await expect(items.nth(1).locator(".search-serp__result-link")).toBeFocused();
    await expect(items.nth(1)).toHaveAttribute("data-fisheye-active", "");

    await nt.emulateMedia({ reducedMotion: "reduce" });
    const reducedDuration = await items.nth(1).evaluate(item =>
      Number.parseFloat(getComputedStyle(item).transitionDuration)
    );
    expect(reducedDuration).toBeLessThanOrEqual(0.001);
    await nt.emulateMedia({ reducedMotion: "no-preference" });

    if (process.env.TABTOPIA_VISUAL_DIR) {
      const beforeHover = await items.nth(4).boundingBox();
      const hoverPoint = {
        x: beforeHover.x + beforeHover.width / 2,
        y: beforeHover.y + beforeHover.height / 2
      };
      await nt.mouse.move(hoverPoint.x, hoverPoint.y);
      await nt.waitForTimeout(150);
      await expect(items.nth(4)).toHaveAttribute("data-fisheye-active", "");
      await expect(list).toHaveAttribute("data-fisheye-input", "pointer");
      const pointerState = await nt.evaluate(({ x, y }) => {
        const rows = [...document.querySelectorAll(".search-serp__results > .search-serp__result")];
        const hit = document.elementFromPoint(x, y)?.closest(".search-serp__result");
        return {
          activeIndex: rows.findIndex(row => row.hasAttribute("data-fisheye-active")),
          hitIndex: rows.indexOf(hit),
          hoverIndex: rows.findIndex(row => row.matches(":hover"))
        };
      }, hoverPoint);
      expect(pointerState).toEqual({ activeIndex: 4, hitIndex: 4, hoverIndex: 4 });
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-fisheye-pinned-1600x1000.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 390, height: 780 });
      await nt.waitForTimeout(100);
      await items.nth(4).hover();
      const narrow = await nt.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
        inputMode: document.querySelector(".search-serp__results")?.dataset.fisheyeInput,
        focusedOutline: getComputedStyle(document.activeElement).outlineColor
      }));
      expect(narrow.documentWidth).toBeLessThanOrEqual(narrow.viewport);
      expect(narrow.inputMode).toBe("pointer");
      expect(narrow.focusedOutline).toBe("rgba(0, 0, 0, 0)");
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-fisheye-pinned-390x780.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 1600, height: 1000 });
    }

    await options.bringToFront();
    await toggle.press("Space");
    await expect(toggle).not.toBeChecked();
    await nt.bringToFront();
    await expect(list).not.toHaveClass(/search-serp__results--fisheye/);
  });

  test("clears search through the visible clear affordance", async ({ context, server }) => {
    const { nt } = await openApp(context, server);
    const input = nt.locator("#tabSearch");
    const clear = nt.getByRole("button", { name: "Clear search" });
    const serp = nt.locator("#startPageSearch");

    await expect(clear).toBeHidden();
    await input.fill("Alpha");
    await expect(clear).toBeVisible();
    await expect(serp).toBeVisible();
    await clear.click();
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await expect(clear).toBeHidden();
    await expect(serp).toBeHidden();
  });

  test("offers and accepts inline typeahead without stealing result navigation", async ({ context, server }) => {
    const { nt } = await openApp(context, server);
    const input = nt.locator("#tabSearch");
    const completion = nt.locator("#tabSearchTypeahead");

    await input.fill("Alp");
    await expect(completion).toBeVisible();
    await expect(completion.locator("[data-typeahead-prefix]")).toHaveText("Alp");
    await expect(completion.locator("[data-typeahead-suffix]")).toHaveText("ha Page");

    if (process.env.TABTOPIA_VISUAL_DIR) {
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "typeahead-alpha-1600x1000.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 390, height: 780 });
      await expect(nt.locator("#startPageSearch .search-serp__help")).toContainText("Tab completes");
      const narrow = await nt.evaluate(() => ({
        viewport: document.documentElement.clientWidth,
        documentWidth: document.documentElement.scrollWidth
      }));
      expect(narrow.documentWidth).toBeLessThanOrEqual(narrow.viewport);
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "typeahead-alpha-390x780.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 1600, height: 1000 });
    }

    await input.press("Tab");
    await expect(input).toHaveValue("Alpha Page");
    await expect(input).toBeFocused();
    await expect(completion).toBeHidden();
    await expect(nt.locator("#startPageSearch .search-serp__result-link")).toHaveCount(1);

    await input.fill("Bet");
    await expect(completion.locator("[data-typeahead-suffix]")).toHaveText("a Page");
    await input.press("Home");
    await input.press("ArrowRight");
    await expect(input).toHaveValue("Bet");
    await expect(input).toBeFocused();

    await input.press("End");
    await input.press("ArrowRight");
    const betaResult = nt.locator("#startPageSearch .search-serp__result-link");
    await expect(betaResult).toBeFocused();
    await expect(input).toHaveValue("Bet");
    await betaResult.press("ArrowLeft");
    await expect(input).toBeFocused();
    const caret = await input.evaluate(node => ({ start: node.selectionStart, end: node.selectionEnd }));
    expect(caret).toEqual({ start: 3, end: 3 });
    await input.press("Tab");
    await expect(input).toHaveValue("Beta Page");
  });

  test("opens a dedicated SERP and supports keyboard navigation", async ({ context, server }) => {
    const { nt } = await openApp(context, server);

    const searchInput = nt.locator("#tabSearch");
    const alpha = nt.locator(CELL("Alpha Page"));
    const beta = nt.locator(CELL("Beta Page"));

    // Type into search
    await searchInput.fill("Alpha");

    const serp = nt.locator("#startPageSearch");
    await expect(serp).toBeVisible();
    await expect(nt.locator(".visualization-container")).toBeHidden();
    await expect(serp.locator(".search-serp__result-link")).toHaveCount(1);
    await expect(serp.locator(".search-serp__result-link")).toHaveAttribute("href", server + "/alpha");

    // Wait for the debounce and transition (200ms debounce + some rendering time)
    await expect(alpha).toHaveClass(/cell-search-match/);
    await expect(beta).toHaveClass(/cell-search-nomatch/);
    
    // Check opacity
    await expect(alpha).toHaveCSS("opacity", "1");
    await expect(beta).toHaveCSS("opacity", "0.3");

    // Press ArrowDown to move from the query into the first native result.
    await searchInput.press("ArrowDown");
    await expect(serp.locator(".search-serp__result-link")).toBeFocused();

    // Press Escape to clear
    await searchInput.press("Escape");
    await expect(searchInput).toHaveValue("");
    await expect(serp).toBeHidden();
    
    // Classes should be cleared
    await expect(alpha).not.toHaveClass(/cell-search-match/);
    await expect(beta).not.toHaveClass(/cell-search-nomatch/);
    await expect(alpha).toHaveCSS("opacity", "1");
    await expect(beta).toHaveCSS("opacity", "1");
  });

  test("keeps result-list arrow navigation out of the hidden treemap", async ({ context, server }) => {
    const { nt } = await openApp(context, server);
    const input = nt.locator("#tabSearch");
    await input.fill("Page");

    const results = nt.locator("#startPageSearch .search-serp__result-link");
    await expect(results).toHaveCount(3);
    await input.press("ArrowDown");
    await expect(results.nth(0)).toBeFocused();

    await results.nth(0).press("ArrowDown");
    await expect(results.nth(1)).toBeFocused();
    await results.nth(1).press("ArrowUp");
    await expect(results.nth(0)).toBeFocused();

    await input.focus();
    await input.press("ArrowUp");
    await expect(results.nth(2)).toBeFocused();
    await results.nth(2).press("ArrowDown");
    await expect(results.nth(0)).toBeFocused();
    await results.nth(0).press("ArrowUp");
    await expect(results.nth(2)).toBeFocused();

    await results.nth(2).press("Escape");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await expect(nt.locator("#startPageSearch")).toBeHidden();
  });

  test("refinds a recently closed page through Chrome History", async ({ context, server }) => {
    const recent = await context.newPage();
    await recent.goto(server + "/recent-only", { waitUntil: "load" });
    await recent.close();

    const nt = await context.newPage();
    await nt.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
    const input = nt.locator("#tabSearch");
    await input.fill("flight review");

    const serp = nt.locator("#startPageSearch");
    const result = serp.locator(".search-serp__result-link").filter({
      hasText: "Recently Closed Flight Review"
    });
    await expect(serp).toBeVisible();
    await expect(result).toHaveCount(1);
    await expect(result).toHaveAttribute("href", server + "/recent-only");
    await expect(result.locator(".search-serp__token--history")).toContainText("Last opened");
    await expect(result).not.toContainText("Title");

    await nt.setViewportSize({ width: 390, height: 780 });
    const narrow = await serp.evaluate(root => ({
      viewport: document.documentElement.clientWidth,
      documentWidth: document.documentElement.scrollWidth,
      rootWidth: root.scrollWidth,
      rootClientWidth: root.clientWidth
    }));
    expect(narrow.documentWidth).toBeLessThanOrEqual(narrow.viewport);
    expect(narrow.rootWidth).toBeLessThanOrEqual(narrow.rootClientWidth);

    if (process.env.TABTOPIA_VISUAL_DIR) {
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-serp-history-390x780.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 1440, height: 1000 });
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-serp-history-1440x1000.png"),
        animations: "disabled",
        fullPage: true
      });
    } else {
      await nt.setViewportSize({ width: 1440, height: 1000 });
    }

    const [opened] = await Promise.all([
      context.waitForEvent("page"),
      result.click({ modifiers: ["ControlOrMeta"] })
    ]);
    await opened.waitForURL(server + "/recent-only");
    await opened.close();
    await nt.bringToFront();
    await expect(nt).toHaveURL(/newtab\.html/u);

    await input.press("Enter");
    await nt.waitForURL(server + "/recent-only");
  });

  test("searches every bookmark by saved summary and shows its URL-matched hero", async ({ context, server }) => {
    const { nt } = await openApp(context, server);
    const bookmarkUrl = server + "/buried-keepsake";
    const hero = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='320' height='180' fill='%2323483b'/%3E%3C/svg%3E";

    await nt.evaluate(async ({ bookmarkUrl, hero }) => {
      await chrome.bookmarks.create({ title: "Buried Keepsake", url: bookmarkUrl });
      await chrome.storage.local.set({
        nanoSummaries: {
          [bookmarkUrl]: {
            summary: "A quasar notebook for spectral camera experiments",
            source: "chrome-ai",
            timestamp: Date.now()
          }
        },
        heroImages: {
          [bookmarkUrl]: {
            title: "Buried Keepsake",
            images: [{ src: hero, alt: "Green spectral field", score: 91 }]
          }
        }
      });
    }, { bookmarkUrl, hero });
    await nt.reload({ waitUntil: "domcontentloaded" });

    await nt.locator("#tabSearch").fill("quasar notebook");
    const result = nt.locator("#startPageSearch .search-serp__result-link").filter({ hasText: "Buried Keepsake" });
    await expect(result).toHaveCount(1);
    await expect(result.locator(".search-serp__token--saved")).toContainText("Saved");
    await expect(result.locator(".search-serp__token--ai")).toHaveText("Matched in Chrome AI summary");
    await expect(result.locator(".search-serp__hero")).toHaveAttribute("src", hero);

    if (process.env.TABTOPIA_VISUAL_DIR) {
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-serp-summary-hero-1600x1000.png"),
        animations: "disabled",
        fullPage: true
      });
      await nt.setViewportSize({ width: 390, height: 780 });
      await nt.screenshot({
        path: path.join(process.env.TABTOPIA_VISUAL_DIR, "search-serp-summary-hero-390x780.png"),
        animations: "disabled",
        fullPage: true
      });
    }
  });

  test("ignores a slow stale History response after the query changes", async ({ context, server }) => {
    await context.addInitScript(() => {
      const originalSearch = chrome.history.search.bind(chrome.history);
      Object.defineProperty(chrome.history, "search", {
        configurable: true,
        value(options, callback) {
          const delay = options?.text === "Alpha" ? 500 : options?.text === "Beta" ? 10 : 0;
          if (typeof callback === "function") {
            setTimeout(() => originalSearch(options, callback), delay);
            return undefined;
          }
          return new Promise((resolve, reject) => {
            setTimeout(() => Promise.resolve(originalSearch(options)).then(resolve, reject), delay);
          });
        }
      });
    });
    const { nt } = await openApp(context, server);
    const input = nt.locator("#tabSearch");
    await input.fill("Alpha");
    await nt.waitForTimeout(240);
    await input.fill("Beta");

    const serp = nt.locator("#startPageSearch");
    await expect(serp.locator(".search-serp__query")).toHaveText("“Beta”");
    await expect(serp.locator(".search-serp__result-link")).toHaveCount(1);
    await expect(serp.locator(".search-serp__result-link")).toContainText("Beta Page");
    await nt.waitForTimeout(600);
    await expect(serp.locator(".search-serp__query")).toHaveText("“Beta”");
    await expect(serp.locator(".search-serp__result-link")).not.toContainText("Alpha Page");
  });

  test("filter survives switching to another tab and back", async ({ context, server }) => {
    const { nt, tabs } = await openApp(context, server);

    const searchInput = nt.locator("#tabSearch");
    const alpha = nt.locator(CELL("Alpha Page"));
    const beta = nt.locator(CELL("Beta Page"));

    await searchInput.fill("Alpha");
    await expect(alpha).toHaveClass(/cell-search-match/);

    // Activate another tab, then come back. Each switch fires
    // chrome.tabs.onActivated -> refreshTreemapState -> full drawTreemap,
    // which used to recreate every cell without the search classes.
    await tabs[1].bringToFront();
    await nt.bringToFront();

    await expect(searchInput).toHaveValue("Alpha");
    await expect(alpha).toHaveClass(/cell-search-match/);
    await expect(beta).toHaveClass(/cell-search-nomatch/);
    await expect(beta).toHaveCSS("opacity", "0.3");
  });

  test("query persists into a newly opened newtab", async ({ context, server }) => {
    const { nt } = await openApp(context, server);

    await nt.locator("#tabSearch").fill("Alpha");
    await expect(nt.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);

    // A second newtab is a fresh document — the query is restored from
    // localStorage and the filter applied after the first treemap paint.
    const nt2 = await context.newPage();
    await nt2.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });

    const searchInput2 = nt2.locator("#tabSearch");
    await expect(searchInput2).toHaveValue("Alpha");
    await expect(nt2.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);
    await expect(nt2.locator(CELL("Beta Page"))).toHaveClass(/cell-search-nomatch/);

    // Escape in the second newtab clears the persisted query, and the storage
    // event live-syncs the first newtab's box too.
    await searchInput2.press("Escape");
    await expect(searchInput2).toHaveValue("");
    await expect(nt.locator("#tabSearch")).toHaveValue("");
    await expect(nt.locator(CELL("Beta Page"))).not.toHaveClass(/cell-search-nomatch/);
  });

  test("query carries across header view switches via URL", async ({ context, server }) => {
    const { nt } = await openApp(context, server);

    await nt.locator("#tabSearch").fill("Alpha");
    await expect(nt.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);

    // Every keystroke re-decorates the header view links with ?q=.
    const starsLink = nt.locator(".view-toggle a[href^='stars.html']");
    await expect(starsLink).toHaveAttribute("href", "stars.html?q=Alpha");

    // Ride the link into the stars view — its box seeds from the URL param.
    await starsLink.click();
    await expect(nt).toHaveURL(/stars\.html\?q=Alpha/);
    await expect(nt.locator("#starsSearch")).toHaveValue("Alpha");

    // And back to the treemap: box seeded, filter applied to the fresh document.
    await nt.locator(".view-toggle a[href^='newtab.html']").click();
    await expect(nt).toHaveURL(/newtab\.html\?q=Alpha/);
    await expect(nt.locator("#tabSearch")).toHaveValue("Alpha");
    await expect(nt.locator(CELL("Alpha Page"))).toHaveClass(/cell-search-match/);
    await expect(nt.locator(CELL("Beta Page"))).toHaveClass(/cell-search-nomatch/);

    // Editing the query on a ?q= URL rewrites the param in place (reload-safe).
    await nt.locator("#tabSearch").fill("Beta");
    await expect(nt).toHaveURL(/newtab\.html\?q=Beta/);
  });

  test("Enter activates the first matching tab", async ({ context, server }) => {
    const { nt, tabs } = await openApp(context, server);

    const searchInput = nt.locator("#tabSearch");
    await searchInput.fill("Beta");
    await expect(nt.locator(CELL("Beta Page"))).toHaveClass(/cell-search-match/);

    // Enter routes through focusFirstSearchResult -> chrome.tabs.update
    // ({active: true}) on the matched cell's tab — the Beta fixture tab
    // becomes the visible foreground tab.
    await searchInput.press("Enter");
    await expect
      .poll(() => tabs[1].evaluate(() => document.visibilityState), { timeout: 10_000 })
      .toBe("visible");
  });

  test("remote clear also scrubs a stale ?q= URL (no resurrection on reload)", async ({ context, server }) => {
    const { nt } = await openApp(context, server);

    // Ride a decorated header link so this document's URL carries ?q=.
    await nt.locator("#tabSearch").fill("Alpha");
    await nt.locator(".view-toggle a[href^='stars.html']").click();
    await expect(nt).toHaveURL(/stars\.html\?q=Alpha/);

    // Clear the query from ANOTHER document (a fresh newtab).
    const nt2 = await context.newPage();
    await nt2.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
    await expect(nt2.locator("#tabSearch")).toHaveValue("Alpha");
    await nt2.locator("#tabSearch").press("Escape");

    // The stars document must sync its box AND drop the dead ?q= from its own
    // URL — otherwise reloading it re-seeds the cleared query into session
    // storage and re-imposes it on every open view.
    await expect(nt.locator("#starsSearch")).toHaveValue("");
    await expect(nt).not.toHaveURL(/q=Alpha/);

    await nt.reload({ waitUntil: "domcontentloaded" });
    await expect(nt.locator("#starsSearch")).toHaveValue("");
    await expect(nt2.locator("#tabSearch")).toHaveValue("");
  });

  test("query does NOT survive a browser restart", async ({ server }) => {
    // The spec: a search query is a within-session intent. It carries across
    // tabs and views while the browser is up, but a fresh browser session
    // starts with a clean box. This test relaunches Chrome on the SAME
    // profile dir — the Playwright analog of quit + reopen.
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tabtopia-restart-"));

    // Session 1: type a query, verify it took, close the browser.
    const first = await launchExtensionContext(userDataDir);
    try {
      const page = await first.newPage();
      await page.goto(server + "/alpha", { waitUntil: "load" });
      const nt = await first.newPage();
      await nt.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
      await expect(nt.locator('#treemap .cell[aria-label="Alpha Page"]')).toHaveCount(1);

      await nt.locator("#tabSearch").fill("Alpha");
      // Prove the carrier picked it up before we restart: a second newtab in
      // the SAME session must still inherit the query.
      const nt2 = await first.newPage();
      await nt2.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
      await expect(nt2.locator("#tabSearch")).toHaveValue("Alpha");
    } finally {
      await first.close();
    }

    // Session 2: same profile, fresh browser — the box must be empty.
    const second = await launchExtensionContext(userDataDir);
    try {
      const page = await second.newPage();
      await page.goto(server + "/alpha", { waitUntil: "load" });
      const nt = await second.newPage();
      await nt.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
      await expect(nt.locator('#treemap .cell[aria-label="Alpha Page"]')).toHaveCount(1);

      await expect(nt.locator("#tabSearch")).toHaveValue("");
      // And the treemap is unfiltered — no cell carries a stale nomatch class.
      await expect(nt.locator("#treemap .cell.cell-search-nomatch")).toHaveCount(0);
    } finally {
      await second.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
    }
  });
});
