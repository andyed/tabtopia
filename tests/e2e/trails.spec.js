const { test, expect } = require("./fixtures");
const { chronologyFixture, mountChronology } = require("./trails-fixture");

async function openFixture(context, extensionId, options) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/newtab/graph.html`);
  await expect(page.locator("#graph")).toHaveAttribute("aria-busy", "false");
  const model = await mountChronology(page, chronologyFixture(options));
  return { page, model, root: page.getByTestId("fixture-trails") };
}

const state = page => page.evaluate(() => window.fixtureTrailView.getState());

// Every recorded occurrence is either an individual mark or a member of a
// visually weighted cluster. This verifies reachability rather than a particular bin count.
async function markedIds(root) {
  return root.locator(".trails-event").evaluateAll(nodes => nodes.flatMap(node => node.dataset.eventIds.split(" ")).sort());
}

test("preserves returns, window provenance, activity grouping and pinned linked inspection", async ({ context, extensionId }, testInfo) => {
  const { page, root, model } = await openFixture(context, extensionId);
  await expect(root.locator(".trails-lane")).toHaveCount(3);
  await expect(root.locator(".trails-event-count")).toHaveCount(0);
  await expect(root.locator(".trails-undated-label")).toHaveCount(0);
  await expect(root).not.toContainText(/unknown/i);
  await expect(root.locator(".trails-timeline-frame")).not.toContainText(/browsing stretch|scroll sideways|select to|inspect a favicon/i);
  await expect(root.locator(".trails-gesture-hint")).toHaveCount(0);
  const windowStart = model.lanes.find(lane => lane.id === "window:10").startTime;
  const startLabel = await page.evaluate(value => new Date(value).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }), windowStart);
  await expect(root.locator('.trails-segment[data-lane-id="window:10"] .trails-segment-label')).toContainText(startLabel);
  await expect(root.locator(".trails-lane-label")).toHaveCount(0);
  await expect(root.locator('.trails-segment[data-lane-id="history"]')).toContainText("Browsing history");
  expect(await markedIds(root)).toEqual(model.events.map(event => event.id).sort());
  await expect(root.locator(".trails-page-title").filter({ hasText: "Alpha research" })).toHaveCount(4);
  await expect(root.locator(".trails-activity")).not.toHaveCount(0);
  const spanBox = await root.locator(".trails-activity").first().boundingBox();
  const faviconBox = await root.locator(".trails-event").first().boundingBox();
  expect(spanBox.y).toBe(faviconBox.y); // No separate strip of empty rectangles.

  const selected = root.locator('.trails-page[data-event-id="current:101"] .trails-page-title');
  await selected.click();
  await expect(root.locator("#trails-inspector")).toContainText("Pinned page");
  await expect(root.locator("#trails-inspector")).toContainText("Alpha research");
  const pinned = (await state(page)).selection;
  await root.locator('.trails-segment[data-lane-id="window:20"] .trails-event').hover();
  await expect(root.locator(".trails-preview")).toContainText("Music exploration");
  await expect(root.locator(".trails-preview .trails-icon")).toHaveCount(1);
  await expect(root.locator("#trails-inspector")).toContainText("Alpha research");
  expect((await state(page)).selection).toEqual(pinned);
  expect(await page.evaluate(() => window.fixtureTrailCalls)).toEqual([]);

  await root.getByRole("button", { name: "Group by activities" }).click();
  await expect(root.locator(".trails-segment")).toHaveCount(4);
  expect(await markedIds(root)).toEqual(model.events.map(event => event.id).sort());
  expect((await state(page)).selection).toEqual(pinned);
  await root.getByRole("button", { name: "Group by windows" }).click();
  await expect(root.locator(".trails-page-open")).toHaveCount(0);
  await expect(root.getByRole("button", { name: /^(Open page|Go to tab):/ })).toHaveCount(0);
  await root.locator('.trails-page[data-event-id="current:101"] .trails-page-title').hover();
  await expect(root.locator(".trails-preview")).toContainText("Alpha research");
  expect(await page.evaluate(() => window.fixtureTrailCalls)).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("trails-desktop.png"), fullPage: true });
});

test("dense favicon stacks retain every event and all pages can be reached", async ({ context, extensionId }) => {
  const { page, root, model } = await openFixture(context, extensionId, { dense: true });
  expect(await markedIds(root)).toEqual(model.events.map(event => event.id).sort());
  const dense = root.locator(".trails-event.is-cluster").last();
  const treatment = node => {
    const style = getComputedStyle(node, "::before");
    return { weight: parseFloat(style.borderTopWidth), color: style.borderTopColor, width: style.width };
  };
  const heavy = await dense.evaluate(treatment);
  const light = await root.locator(".trails-event:not(.is-cluster)").first().evaluate(treatment);
  expect(heavy.weight).toBeGreaterThan(light.weight);
  expect(heavy.color).not.toBe(light.color);
  expect(heavy.width).toBe(light.width);
  await expect(root.locator(".trails-event-count")).toHaveCount(0);
  await dense.click();
  const expectedIds = (await state(page)).selection.ids;
  expect(expectedIds.length).toBeGreaterThan(40);
  while (await root.locator('[data-action="show-more"]').count()) {
    await root.locator('[data-action="show-more"]').click();
  }
  const visibleIds = await root.locator(".trails-page").evaluateAll(rows => rows.map(row => row.dataset.eventId).sort());
  expect(visibleIds).toEqual([...expectedIds].sort());
  await root.getByRole("button", { name: "Clear selection" }).click();
  await expect(root.locator("#trails-inspector")).toContainText("Activities");
});

test("keyboard viewport controls and Escape preserve then clear pinned selection", async ({ context, extensionId }) => {
  const { page, root } = await openFixture(context, extensionId);
  await root.locator('.trails-page[data-event-id="current:101"] .trails-page-title').click();
  const before = await state(page);
  const timeline = root.locator(".trails-timeline");
  await timeline.focus();
  await timeline.press("+");
  const zoomed = await state(page);
  expect(zoomed.viewport.end - zoomed.viewport.start).toBeLessThan(before.viewport.end - before.viewport.start);
  expect(zoomed.selection).toEqual(before.selection);
  await expect(timeline).toBeFocused();
  await timeline.press("ArrowRight");
  expect((await state(page)).viewport.start).toBeGreaterThan(zoomed.viewport.start);
  await timeline.press("Home");
  expect((await state(page)).viewport).toEqual(before.viewport);
  await timeline.press("Escape");
  expect((await state(page)).selection).toBeNull();
});

test("narrow viewport keeps controls readable and supports real touch selection", async ({ context, extensionId }, testInfo) => {
  const { page, root } = await openFixture(context, extensionId);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(root.getByRole("button", { name: "Group by activities" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const heading = document.querySelector('[data-testid="fixture-trails"] h1').getBoundingClientRect();
    const search = document.querySelector("#tabSearch").getBoundingClientRect();
    const header = document.querySelector(".app-header").getBoundingClientRect();
    return heading.top - Math.max(search.bottom, header.bottom);
  })).toBeGreaterThanOrEqual(0);
  const overflow = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
  const timelineScroll = root.locator(".trails-timeline-scroll");
  // ResizeObserver redraws the timeline after the viewport changes.
  await expect.poll(() => timelineScroll.evaluate(node => node.isConnected && node.scrollWidth > node.clientWidth)).toBe(true);
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  const control = root.getByRole("button", { name: "Group by activities" });
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(40);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(control).toHaveAttribute("aria-pressed", "true");
  await expect(root.locator(".trails-segment")).toHaveCount(4);
  await cdp.detach();
  await page.screenshot({ path: testInfo.outputPath("trails-narrow.png"), fullPage: true });
});

test("empty history and no open pages produce a useful empty state", async ({ context, extensionId }) => {
  const { root } = await openFixture(context, extensionId, { empty: true });
  await expect(root.getByRole("heading", { name: "Your browsing trail starts here" })).toBeVisible();
  await expect(root.locator(".trails-event")).toHaveCount(0);
  await expect(root.locator('[data-action="empty-refresh"]')).toBeEnabled();
});

test("range changes fit completed data and refresh preserves intentional viewport inspection", async ({ context, extensionId }) => {
  const { page, root, model } = await openFixture(context, extensionId);
  const day = 24 * 60 * 60 * 1000;
  const sevenDays = { ...model, extent: { startTime: model.extent.endTime - 7 * day, endTime: model.extent.endTime } };
  const oneDay = { ...model, extent: { startTime: model.extent.endTime - day, endTime: model.extent.endTime } };
  const viewportOf = data => ({ start: data.extent.startTime, end: data.extent.endTime });
  await page.evaluate(data => window.fixtureTrailView.update(data), sevenDays);
  await root.locator('.trails-page[data-event-id="current:101"] .trails-page-title').click();
  const pinned = (await state(page)).selection;
  await root.locator("#trails-range").selectOption("1");
  // Match the controller's real loading sequence: old model, then accepted data.
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: true }), sevenDays);
  expect((await state(page)).viewport).toEqual(viewportOf(sevenDays));
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: false }), oneDay);
  expect((await state(page)).viewport).toEqual(viewportOf(oneDay));
  expect((await state(page)).selection).toEqual(pinned);

  const refreshed = { ...oneDay, extent: { ...oneDay.extent, endTime: oneDay.extent.endTime + 60000 } };
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: true }), oneDay);
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: false }), refreshed);
  expect((await state(page)).viewport).toEqual(viewportOf(refreshed));

  await root.getByRole("button", { name: "Zoom in", exact: true }).click();
  const zoomed = (await state(page)).viewport;
  const later = { ...refreshed, extent: { ...refreshed.extent, endTime: refreshed.extent.endTime + 60000 } };
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: true }), refreshed);
  await page.evaluate(data => window.fixtureTrailView.update(data, { loading: false }), later);
  expect((await state(page)).viewport).toEqual(zoomed);
  expect((await state(page)).selection).toEqual(pinned);

  const shifted = { ...later, extent: { startTime: later.extent.endTime + day, endTime: later.extent.endTime + 2 * day } };
  await page.evaluate(data => window.fixtureTrailView.update(data), shifted);
  const clamped = (await state(page)).viewport;
  expect(clamped.start).toBe(shifted.extent.startTime);
  expect(clamped.end - clamped.start).toBe(zoomed.end - zoomed.start);
  await root.getByRole("button", { name: "Fit timeline" }).click();
  expect((await state(page)).viewport).toEqual(viewportOf(shifted));
});

test("wheel gestures pan horizontally and zoom at the pointer without moving the page or pin", async ({ context, extensionId }) => {
  const { page, root } = await openFixture(context, extensionId);
  await root.locator('.trails-page[data-event-id="current:101"] .trails-page-title').click();
  const timeline = root.locator(".trails-timeline-scroll");
  await timeline.scrollIntoViewIfNeeded();
  const axis = await root.locator(".trails-axis").boundingBox();
  const pointerX = Math.round(axis.x + axis.width * .3);
  const fraction = (pointerX - axis.x) / axis.width;
  await page.mouse.move(pointerX, Math.round(axis.y + 20));
  const before = await state(page);
  const scrollY = await page.evaluate(() => window.scrollY);
  const anchor = before.viewport.start + fraction * (before.viewport.end - before.viewport.start);
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => {
    const next = await state(page);
    return next.viewport.end - next.viewport.start;
  }).toBeLessThan(before.viewport.end - before.viewport.start);
  const zoomed = await state(page);
  const span = zoomed.viewport.end - zoomed.viewport.start;
  expect(Math.abs(zoomed.viewport.start + fraction * span - anchor)).toBeLessThan(2);
  expect(zoomed.selection).toEqual(before.selection);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);

  await page.mouse.wheel(150, 0);
  await expect.poll(async () => (await state(page)).viewport.start).toBeGreaterThan(zoomed.viewport.start);
  const panned = await state(page);
  expect(panned.viewport.end - panned.viewport.start).toBeCloseTo(span, 0);
  expect(panned.selection).toEqual(before.selection);
  await page.mouse.wheel(-100, 0);
  await expect.poll(async () => (await state(page)).viewport.start).toBeLessThan(panned.viewport.start);
  const earlier = await state(page);
  await page.keyboard.down("Shift");
  await page.mouse.wheel(0, 80);
  await page.keyboard.up("Shift");
  await expect.poll(async () => (await state(page)).viewport.start).toBeGreaterThan(earlier.viewport.start);
  expect((await state(page)).viewport.end - (await state(page)).viewport.start).toBeCloseTo(span, 0);

  await page.mouse.wheel(0, 150);
  await expect.poll(async () => {
    const next = await state(page);
    return next.viewport.end - next.viewport.start;
  }).toBeGreaterThan(span);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollY);
  const last = await state(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.mouse.move(20, 20);
  await page.mouse.wheel(0, 240);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect((await state(page)).viewport).toEqual(last.viewport);
});

test("horizontal wheel reveals the clipped timeline on a narrow screen", async ({ context, extensionId }) => {
  const { page, root } = await openFixture(context, extensionId);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const timeline = root.locator(".trails-timeline-scroll");
  await timeline.scrollIntoViewIfNeeded();
  const box = await timeline.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 100);
  const before = await state(page);
  await page.mouse.wheel(140, 0);
  await expect.poll(() => timeline.evaluate(node => node.scrollLeft)).toBeGreaterThan(100);
  expect((await state(page)).viewport).toEqual(before.viewport);
  await page.mouse.wheel(-140, 0);
  await expect.poll(() => timeline.evaluate(node => node.scrollLeft)).toBe(0);
});


test("undated live tabs have a useful Open tabs area without placeholder labels", async ({ context, extensionId }) => {
  const { page } = await openFixture(context, extensionId);
  const fixture = chronologyFixture();
  fixture.tabHistory = [];
  for (const window of fixture.windows) for (const tab of window.tabs) delete tab.lastAccessed;
  // Replace the prior synthetic view to avoid duplicate fixture roots.
  await page.evaluate(() => {
    window.fixtureTrailView.destroy();
    document.querySelector('[data-testid="fixture-trails"]').remove();
    document.querySelector("#original-graph").id = "graph";
  });
  await mountChronology(page, fixture);
  const root = page.getByTestId("fixture-trails");
  await expect(root.locator(".trails-undated-label")).toHaveText("Open tabs");
  await expect(root.locator(".trails-undated .trails-event")).toHaveCount(2);
  await expect(root).not.toContainText(/unknown/i);
  await expect(root.locator(".trails-event-count")).toHaveCount(0);
});


test("week-long history uses calendar dates instead of claiming active browsing hours", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/src/newtab/graph.html`);
  await expect(page.locator("#graph")).toHaveAttribute("aria-busy", "false");
  const fixture = chronologyFixture();
  const url = "https://history-fixture.example/earlier";
  const earlier = fixture.now - 6 * 86400000;
  fixture.historyItems.push({ url, title: "Earlier visit", lastVisitTime: earlier });
  fixture.visitsByUrl[url] = [{ visitId: "earlier", visitTime: earlier }];
  const model = await mountChronology(page, fixture);
  const root = page.getByTestId("fixture-trails");
  const expected = await page.evaluate(events => {
    const times = events.filter(event => event.laneId === "history").map(event => event.timestamp);
    const date = value => new Date(value).toLocaleDateString([], { month: "short", day: "numeric" });
    return `${date(Math.min(...times))} — ${date(Math.max(...times))}`;
  }, model.events);
  const lane = root.locator('.trails-segment[data-lane-id="history"]');
  await expect(lane.locator(".trails-segment-label")).toHaveAttribute("title", `Browsing history · ${expected}`);
  await lane.locator(".trails-segment-label").click();
  await expect(root.locator(".trails-detail-title .trails-meta")).toContainText(expected);
  await expect(root.locator(".trails-detail-title .trails-meta")).not.toContainText(/\d+h/);
});

test("continuous wheel zoom reuses favicons without flashing letter placeholders", async ({ context, extensionId }) => {
  const { page, root } = await openFixture(context, extensionId);
  const marker = root.locator('.trails-event[data-event-id="current:201"]');
  await expect.poll(() => marker.locator("img").evaluate(img => img.complete && img.naturalWidth > 0)).toBe(true);
  await page.evaluate(() => {
    const root = document.querySelector('[data-testid="fixture-trails"]');
    window.zoomFavicon = root.querySelector('.trails-event[data-event-id="current:201"] img');
    window.faviconLetterFlashes = [];
    window.faviconObserver = new MutationObserver(() => {
      const letters = [...root.querySelectorAll(".trails-icon")].map(node => node.textContent.trim()).filter(Boolean);
      window.faviconLetterFlashes.push(...letters);
    });
    window.faviconObserver.observe(root, { childList: true, subtree: true, characterData: true });
  });
  const box = await marker.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let index = 0; index < 8; index++) {
    const before = (await state(page)).viewport;
    await page.mouse.wheel(0, index % 2 ? 40 : -40);
    await expect.poll(async () => (await state(page)).viewport).not.toEqual(before);
    expect(await marker.locator("img").evaluate(img => img === window.zoomFavicon && img.complete)).toBe(true);
    expect(await page.evaluate(() => window.faviconLetterFlashes)).toEqual([]);
  }
  const sizes = await marker.locator(".trails-icon").evaluate(node => {
    const icon = node.getBoundingClientRect();
    const image = node.querySelector("img").getBoundingClientRect();
    return { iconWidth: icon.width, iconHeight: icon.height, imageWidth: image.width, imageHeight: image.height };
  });
  expect(sizes).toEqual({ iconWidth: 22, iconHeight: 22, imageWidth: 22, imageHeight: 22 });
  await page.evaluate(() => window.faviconObserver.disconnect());
});

test("successive window segments share unlabeled rows and retain placement during zoom", async ({ context, extensionId }, testInfo) => {
  const { page, root, model } = await openFixture(context, extensionId);
  const day = 86400000;
  const template = model.events[0];
  for (let index = 1; index <= 8; index++) {
    const id = `window:earlier-${index}`;
    const startTime = model.extent.startTime - index * day;
    const events = [0, 20 * 60000].map((offset, position) => ({
      ...template, id: `earlier-${index}-${position}`, laneId: id,
      windowId: 1000 + index, historicalWindowId: 1000 + index,
      tabId: null, open: false, active: false, activityId: null,
      kind: "navigation", timestamp: startTime + offset,
      title: `Earlier window ${index}`, url: `https://trails-fixture.example/earlier-${index}`
    }));
    model.lanes.push({ id, type: "window", windowId: 1000 + index, startTime, open: false, eventIds: events.map(event => event.id) });
    model.events.push(...events);
  }
  model.extent.startTime = Math.min(...model.events.map(event => event.timestamp));
  await page.evaluate(data => window.fixtureTrailView.update(data), model);
  await expect(root.locator(".trails-lane-label, .trails-axis-title")).toHaveCount(0);
  const earlier = root.locator('.trails-segment[data-lane-id^="window:earlier-"]');
  await expect(earlier).toHaveCount(8);
  expect(await earlier.evaluateAll(nodes => new Set(nodes.map(node => node.closest(".trails-lane").dataset.row)).size)).toBe(1);
  await expect(root.locator(".trails-lane")).toHaveCount(3); // Two concurrent windows plus unattributed history.
  expect(await markedIds(root)).toEqual(model.events.map(event => event.id).sort());
  const axis = await root.locator(".trails-axis").boundingBox();
  const track = await root.locator(".trails-track").first().boundingBox();
  expect(track.x).toBe(axis.x);
  expect(track.width).toBe(axis.width);
  const target = root.locator('.trails-segment[data-lane-id="window:earlier-4"]');
  await target.locator(".trails-segment-label").press("Enter");
  expect((await state(page)).selection).toEqual({ kind: "lane", id: "window:earlier-4" });
  const row = await target.evaluate(node => node.closest(".trails-lane").dataset.row);
  await root.getByRole("button", { name: "Zoom in", exact: true }).click();
  expect(await target.evaluate(node => node.closest(".trails-lane").dataset.row)).toBe(row);
  expect((await state(page)).selection).toEqual({ kind: "lane", id: "window:earlier-4" });
  await root.getByRole("button", { name: "Fit timeline" }).click();
  await page.screenshot({ path: testInfo.outputPath("trails-packed-windows.png"), fullPage: true });
});

test("visible-span semantic zoom preserves windows, event pins, aggregate pins and keyboard focus", async ({ context, extensionId }, testInfo) => {
  const { page, root, model } = await openFixture(context, extensionId);
  const hour = 3600000;
  const end = model.extent.endTime;
  const oldCenter = (model.extent.startTime + end) / 2;
  const center = end - 84 * hour;
  // Same occurrences and identities, concentrated in the middle of a week.
  const transformTime = value => value == null ? null : center + (value - oldCenter) / 3;
  for (const event of model.events) event.timestamp = transformTime(event.timestamp);
  for (const lane of model.lanes) lane.startTime = transformTime(lane.startTime);
  for (const activity of model.activities) {
    activity.startTime = transformTime(activity.startTime);
    activity.endTime = transformTime(activity.endTime);
  }
  model.extent = { startTime: end - 168 * hour, endTime: end };
  await page.evaluate(data => window.fixtureTrailView.update(data), model);
  const timeline = root.locator(".trails-timeline");
  const frame = root.locator(".trails-timeline-frame");
  const expectedIds = model.events.map(event => event.id).sort();
  const windowPlacement = () => root.locator(".trails-segment").evaluateAll(nodes => nodes.map(node => ({
    id: node.dataset.laneId, row: node.closest(".trails-lane").dataset.row,
    color: node.style.getPropertyValue("--lane-color")
  })));
  const placement = await windowPlacement();
  await root.locator('.trails-page[data-event-id="current:101"] .trails-page-title').click();
  const pin = (await state(page)).selection;
  await expect(timeline).toHaveAttribute("data-detail-level", "overview");
  await expect(timeline.locator(".trails-summary")).not.toHaveCount(0);
  expect(await timeline.locator(".trails-summary .trails-icon").count()).toBe(await timeline.locator(".trails-summary").count());
  const overviewMark = root.locator('.trails-segment[data-lane-id="window:10"] .trails-summary').first();
  await overviewMark.hover();
  await expect(root.locator(".trails-preview")).toContainText("trails-fixture.example");
  await expect(root.locator(".trails-preview .trails-icon")).toHaveCount(1);
  expect(await root.locator(".trails-preview .trails-icon img").evaluate(img => {
    const icon = img.parentElement.getBoundingClientRect();
    const image = img.getBoundingClientRect();
    return image.width <= icon.width && image.height <= icon.height;
  })).toBe(true);
  await expect(overviewMark).not.toHaveAttribute("title", /browsing stretch|select to explore/i);
  await expect(frame).not.toContainText(/browsing stretch|scroll sideways|select to|inspect a favicon/i);
  expect(await markedIds(root)).toEqual(expectedIds);
  await frame.screenshot({ path: testInfo.outputPath("semantic-overview.png") });

  const axis = await root.locator(".trails-axis").boundingBox();
  await page.mouse.move(axis.x + axis.width / 2, axis.y + 20);
  await page.mouse.wheel(0, -650);
  await expect(timeline).toHaveAttribute("data-detail-level", "activities");
  await expect(timeline.locator(".trails-summary")).toHaveCount(0);
  await expect(timeline.locator(".trails-icon")).not.toHaveCount(0);
  const middleCount = await timeline.locator(".trails-event").count();
  expect((await state(page)).selection).toEqual(pin);
  expect(await windowPlacement()).toEqual(placement);
  expect(await markedIds(root)).toEqual(expectedIds);
  await frame.screenshot({ path: testInfo.outputPath("semantic-activities.png") });

  for (let i = 0; i < 2; i++) {
    const before = (await state(page)).viewport;
    await page.mouse.wheel(0, -1000);
    await expect.poll(async () => (await state(page)).viewport).not.toEqual(before);
  }
  await expect(timeline).toHaveAttribute("data-detail-level", "visits");
  expect(await timeline.locator(".trails-event").count()).toBeGreaterThan(middleCount);
  expect((await state(page)).selection).toEqual(pin);
  expect(await windowPlacement()).toEqual(placement);
  expect(await markedIds(root)).toEqual(expectedIds);
  await expect(root.locator("#trails-inspector")).toContainText("Alpha research");
  await expect(root.locator("#trails-range")).toHaveValue("7");
  await frame.screenshot({ path: testInfo.outputPath("semantic-visits.png") });

  await timeline.locator('.trails-event[data-event-id="current:201"]').focus();
  for (let i = 0; i < 3; i++) {
    const before = (await state(page)).viewport;
    await page.mouse.wheel(0, 1000);
    await expect.poll(async () => (await state(page)).viewport).not.toEqual(before);
  }
  await expect(timeline).toHaveAttribute("data-detail-level", "overview");
  await expect(timeline.locator('.trails-event[data-event-id="current:201"]')).toBeFocused();
  expect((await state(page)).selection).toEqual(pin);
  await root.getByRole("button", { name: "Fit timeline" }).click();
  await root.locator('.trails-segment[data-lane-id="window:10"] .trails-summary').first().click();
  const groupPin = (await state(page)).selection;
  expect(groupPin.kind).toBe("events");
  expect(groupPin.ids.length).toBeGreaterThan(1);
  for (let i = 0; i < 7; i++) await root.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect(timeline).toHaveAttribute("data-detail-level", "visits");
  expect((await state(page)).selection).toEqual(groupPin);
  const selectedIds = await timeline.locator(".trails-event.is-selected").evaluateAll(nodes => nodes.flatMap(node => node.dataset.eventIds.split(" ")).sort());
  expect(selectedIds).toEqual([...groupPin.ids].sort());
  expect(await windowPlacement()).toEqual(placement);
  await root.getByRole("button", { name: "Later", exact: true }).click();
  expect((await state(page)).selection).toEqual(groupPin);
  expect(await root.locator(".trails-page").evaluateAll(nodes => nodes.map(node => node.dataset.eventId).sort())).toEqual([...groupPin.ids].sort());
  await root.getByRole("button", { name: "Fit timeline" }).click();
  const fitted = (await state(page)).viewport;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(timeline).toHaveAttribute("data-detail-level", "overview");
  expect((await state(page)).viewport).toEqual(fitted);
  expect((await state(page)).selection).toEqual(groupPin);
  await expect(root.locator("#trails-range")).toHaveValue("7");
  await expect.poll(() => root.locator(".trails-timeline-scroll").evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await frame.screenshot({ path: testInfo.outputPath("semantic-narrow.png") });
});
