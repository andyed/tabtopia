const { test, expect } = require("./fixtures");

async function openGraphApp(context, server) {
  const tabs = [];
  for (const slug of ["/alpha", "/beta", "/gamma"]) {
    const tab = await context.newPage();
    await tab.goto(server + slug, { waitUntil: "load" });
    tabs.push(tab);
  }

  const nt = await context.newPage();
  await nt.goto("chrome://newtab/", { waitUntil: "domcontentloaded" });
  
  // Click the graph icon
  await nt.locator("a[href='graph.html']").click();
  await expect(nt).toHaveURL(/.*graph\.html/);

  return { nt, tabs };
}

test.describe("Trails in the former Graph destination", () => {
  test("shows live tabs in window lanes and opens a second window explicitly", async ({ context, server }) => {
    const { nt } = await openGraphApp(context, server);
    const secondWindow = await nt.evaluate(async baseUrl => {
      const created = await chrome.windows.create({ url: [`${baseUrl}/epsilon`, `${baseUrl}/zeta`], focused: false });
      await chrome.tabs.update(created.tabs[1].id, { active: true });
      return { id: created.id, tabId: created.tabs[0].id };
    }, server);
    await nt.reload({ waitUntil: "domcontentloaded" });
    await expect(nt.locator(".trails-event").first()).toBeVisible();
    const secondLane = nt.locator(`.trails-segment[data-lane-id="window:${secondWindow.id}"]`);
    await expect(secondLane).toBeVisible();
    await expect(secondLane.locator(".trails-event")).not.toHaveCount(0);
    await expect(nt.locator(".trails-segment[data-lane-id^='window:']")).toHaveCount(2);

    // Selection is inspection. Window activation requires its own explicit action.
    await secondLane.locator(".trails-event").first().click();
    await nt.locator(`.trails-page[data-event-id="current:${secondWindow.tabId}"] .trails-page-title`).click();
    await expect(nt.locator("#trails-inspector")).toContainText("Epsilon Page");
    await expect.poll(() => nt.evaluate(async () => (await chrome.windows.getLastFocused()).id)).not.toBe(secondWindow.id);
    await nt.locator("#trails-inspector").getByRole("button", { name: /switch.*window/i }).click();
    await expect.poll(() => nt.evaluate(async () => (await chrome.windows.getLastFocused()).id)).toBe(secondWindow.id);
    await expect.poll(() => nt.evaluate(async tabId => (await chrome.tabs.get(tabId)).active, secondWindow.tabId)).toBe(false);
    await expect(nt.locator(".trails-page-open")).toHaveCount(0);
  });

  test("renders open pages even when Chrome history is empty", async ({ context, server }) => {
    const { nt } = await openGraphApp(context, server);
    await nt.evaluate(() => chrome.history.deleteAll());
    await nt.reload({ waitUntil: "domcontentloaded" });
    await expect(nt.locator(".trails-page-title").filter({ hasText: "Alpha Page" }).first()).toBeVisible();
    await expect(nt.locator(".trails-segment[data-lane-id^='window:']")).toHaveCount(1);
  });

  test("uses the global recall SERP and Escape returns to the same pinned trail", async ({ context, server }) => {
    const { nt } = await openGraphApp(context, server);
    await nt.evaluate(async baseUrl => {
      await chrome.bookmarks.create({ title: "Graph saved atlas one", url: `${baseUrl}/graph-atlas-one` });
      await chrome.bookmarks.create({ title: "Graph saved atlas two", url: `${baseUrl}/graph-atlas-two` });
    }, server);
    await nt.reload({ waitUntil: "domcontentloaded" });

    const event = nt.locator(".trails-page-title").filter({ hasText: "Alpha Page" }).first();
    await event.click();
    const selectedId = await event.getAttribute("data-key");
    await expect(nt.locator("#trails-inspector")).toContainText("Alpha Page");

    const input = nt.locator("#tabSearch");
    await input.fill("saved atlas");
    const results = nt.locator("#startPageSearch .search-serp__result-link");
    await expect(results).toHaveCount(2);
    await expect(nt.locator("#graph")).toBeHidden();

    await input.press("ArrowDown");
    await expect(results.nth(0)).toBeFocused();
    await results.nth(0).press("ArrowDown");
    await expect(results.nth(1)).toBeFocused();
    await input.focus();
    await input.press("ArrowUp");
    await expect(results.nth(1)).toBeFocused();
    await results.nth(1).press("ArrowDown");
    await expect(results.nth(0)).toBeFocused();

    await results.nth(0).press("Escape");
    await expect(input).toHaveValue("");
    await expect(input).toBeFocused();
    await expect(nt.locator("#startPageSearch")).toBeHidden();
    await expect(nt.locator("#graph")).toBeVisible();
    await expect(event).toHaveAttribute("data-key", selectedId);
    await expect(event).toHaveAttribute("aria-pressed", "true");
    await expect(nt.locator("#trails-inspector")).toContainText("Alpha Page");
  });
});
