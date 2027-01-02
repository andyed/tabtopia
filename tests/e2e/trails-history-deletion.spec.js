const { test, expect } = require("./fixtures");

async function canonicalState(page) {
  return page.evaluate(() => chrome.runtime.sendMessage({ action: "getState" }));
}

function historicalRecords(state) {
  return JSON.stringify({ tabHistory: state.tabHistory, activity: state.tabActivityLog, relationships: state.tabRelationships });
}

test("Chrome history deletion removes retained trail telemetry while keeping live tabs", async ({ context, extensionId, server }) => {
  const observer = await context.newPage();
  await observer.goto(`chrome-extension://${extensionId}/src/newtab/graph.html`);
  const content = await context.newPage();
  const oldUrl = `${server}/alpha`;
  const currentUrl = `${server}/beta`;
  await content.goto(oldUrl);
  await expect.poll(async () => historicalRecords(await canonicalState(observer))).toContain(oldUrl);
  await content.goto(currentUrl);
  await expect.poll(async () => historicalRecords(await canonicalState(observer))).toContain(currentUrl);
  const before = await canonicalState(observer);
  expect(historicalRecords(before)).toContain(oldUrl);
  // Chrome owns live tab truth; background getState owns retained telemetry.
  const tabId = await observer.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, currentUrl);
  await expect(observer.locator('.trails-page[data-event-id*="/alpha"]')).not.toHaveCount(0);

  await observer.evaluate(url => chrome.history.deleteUrl({ url }), oldUrl);
  await expect.poll(async () => historicalRecords(await canonicalState(observer))).not.toContain(oldUrl);
  await expect(observer.locator('.trails-page[data-event-id*="/alpha"]')).toHaveCount(0);
  expect(await observer.evaluate(async id => (await chrome.tabs.get(id)).url, tabId)).toBe(currentUrl);
  await expect(observer.locator(`.trails-page[data-event-id="current:${tabId}"]`)).toBeVisible();

  await observer.evaluate(() => chrome.history.deleteAll());
  await expect.poll(async () => historicalRecords(await canonicalState(observer))).not.toContain(currentUrl);
  await expect(observer.locator('.trails-page[data-event-id*="/beta"]')).toHaveCount(0);
  await expect(observer.locator(`.trails-page[data-event-id="current:${tabId}"]`)).toBeVisible();
  const after = await canonicalState(observer);
  expect(await observer.evaluate(async id => (await chrome.tabs.get(id)).url, tabId)).toBe(currentUrl);
  expect(after.tabHistory).toEqual([]);
  expect(after.tabRelationships).toEqual([]);
  expect(after.tabActivityLog).toEqual([]);
  await expect(content).toHaveURL(currentUrl);
});
