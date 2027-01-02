const { test, expect } = require("./fixtures");

async function fixture(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/newtab/graph.html`);
  await expect(page.locator("#graph")).toHaveAttribute("aria-busy", "false");
  await page.evaluate(async () => {
    const { createSearchSerp } = await import("./search-serp.js");
    const now = Date.now();
    const day = 86400000;
    window.timelineFixtureTimes = [now - 6 * day, now - 3 * day, now - day];
    window.timelineFixtureItems = ["Alpha", "Beta", "Gamma"].map((name, i) => ({
      id: 100 + i, tabId: 100 + i, windowId: 10, title: `Research ${name}`,
      url: `https://${name.toLowerCase()}.example/research`, lastAccessed: window.timelineFixtureTimes[i]
    }));
    chrome.history.getVisits = async ({ url }) => url.includes("alpha")
      ? Array.from({ length: 6 }, (_, i) => ({ visitTime: now - 6 * day + i * 60000 })) : [];
    const root = document.getElementById("startPageSearch");
    // Use a separate root so the page's own shared-search controller cannot
    // replace fixture data on chrome.tabs events.
    const fixtureRoot = document.createElement("section");
    fixtureRoot.id = "fixture-search"; fixtureRoot.className = "search-serp";
    root.after(fixtureRoot);
    window.fixtureSerp = createSearchSerp(fixtureRoot);
    await window.fixtureSerp.update("Research", window.timelineFixtureItems, { historyFallback: true });
  });
  const root = page.locator("#fixture-search");
  await expect(root.locator(".search-timeline")).toBeVisible();
  await expect(root.locator(".search-timeline__mark")).toHaveCount(3);
  return { page, root, timeline: root.locator(".search-timeline") };
}

test("search embeds a compact, linked timeline with repeat visits and stable pins", async ({ context, extensionId }, testInfo) => {
  const { page, root, timeline } = await fixture(context, extensionId);
  await expect(timeline).toHaveAttribute("data-rows", "1");
  await expect(root.locator(".search-serp__result-link")).toHaveCount(3);
  const alpha = timeline.locator('.search-timeline__mark[data-result-id*="alpha"]');
  await expect.poll(() => alpha.evaluate(node => JSON.parse(node.dataset.eventIds).length)).toBe(6);
  await alpha.hover();
  await expect(root.locator(".search-serp__result.is-timeline-inspected")).toContainText("Research Alpha");
  await expect(timeline.locator(".search-timeline__preview")).toContainText("Research Alpha");
  await alpha.click();
  await expect(alpha).toHaveAttribute("aria-pressed", "true");
  const pin = await alpha.getAttribute("data-event-ids");
  await root.locator('.search-serp__result-link[data-result-id*="beta"]').hover();
  await expect(timeline.locator(".search-timeline__preview")).toContainText("Research Beta");
  await expect(root.locator(".search-serp__result.is-timeline-pinned")).toContainText("Research Alpha");
  await timeline.getByRole("button", { name: "Zoom in", exact: true }).click();
  await timeline.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(timeline).toHaveAttribute("data-detail", "activities");
  await expect(root.locator(".search-serp__result.is-timeline-pinned")).toContainText("Research Alpha");
  await timeline.getByRole("button", { name: "Fit search timeline" }).click();
  await expect(alpha).toHaveAttribute("data-event-ids", pin);
  await expect(alpha).toHaveAttribute("aria-pressed", "true");
  await timeline.locator(".search-timeline__plot").focus();
  await page.keyboard.press("Escape");
  await expect(timeline.locator('[aria-pressed="true"]')).toHaveCount(0);
  await expect(root).toBeVisible();
  expect((await timeline.boundingBox()).height).toBeLessThan(200);
  await page.screenshot({ path: testInfo.outputPath("search-timeline-desktop.png"), fullPage: true });
});

test("only overlapping results stack; narrow touch controls and wheel zoom work", async ({ context, extensionId }, testInfo) => {
  const { page, root, timeline } = await fixture(context, extensionId);
  await page.evaluate(async () => {
    window.timelineFixtureItems[1].lastAccessed = window.timelineFixtureItems[0].lastAccessed;
    await window.fixtureSerp.update("Research", window.timelineFixtureItems, { historyFallback: true });
  });
  await expect(timeline).toHaveAttribute("data-rows", "2");
  const plot = timeline.locator(".search-timeline__plot");
  await plot.hover();
  await page.mouse.wheel(0, -450);
  await page.mouse.wheel(0, -450);
  await expect(timeline).toHaveAttribute("data-detail", "activities");
  await plot.focus();
  await page.keyboard.press("Home");
  await expect(timeline).toHaveAttribute("data-detail", "overview");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(timeline).toHaveAttribute("data-rows", "2");
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const mark = timeline.locator(".search-timeline__mark").first();
  const box = await mark.boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(40);
  expect(box.height).toBeGreaterThanOrEqual(40);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 20, y: box.y + 20 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(mark).toHaveAttribute("aria-pressed", "true");
  await cdp.detach();
  await page.screenshot({ path: testInfo.outputPath("search-timeline-narrow.png"), fullPage: true });
});

test("late visit lookup cannot revive a cleared or replaced query; undated saves remain in list", async ({ context, extensionId }) => {
  const { page, root, timeline } = await fixture(context, extensionId);
  await page.evaluate(async () => {
    chrome.history.getVisits = () => new Promise(resolve => { window.finishTimelineLookup = resolve; });
    await window.fixtureSerp.update("New", [{ id: 201, title: "New research", url: "https://new.example/", lastAccessed: Date.now() - 10000 }], { historyFallback: true });
  });
  await expect(root).toHaveAttribute("data-query", "New");
  await page.evaluate(async () => {
    window.fixtureSerp.clear();
    chrome.history.getVisits = async () => [];
    await window.fixtureSerp.update("Saved", [], { historyFallback: true, bookmarkItems: [{ title: "Saved research", url: "https://saved.example/", dateAdded: Date.now() }] });
    window.finishTimelineLookup([{ visitTime: Date.now() - 5000 }]);
  });
  await expect(root.locator(".search-serp__result-link")).toHaveCount(1);
  await expect(timeline).toBeHidden();
  await expect(root).toHaveAttribute("data-query", "Saved");
  await expect(root).not.toContainText("New research");
});
