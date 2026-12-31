const { test, expect } = require("./fixtures");

const homeUrl = id => `chrome-extension://${id}/src/newtab/newtab.html`;

async function watchPaints(context) {
  await context.addInitScript(() => {
    window.__paints = [];
    const visible = selector => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      return Boolean(box && box.width && box.height);
    };
    const sample = () => {
      if (document.body) window.__paints.push({
        treemap: visible(".visualization-container"),
        loadingRows: visible(".home-takeover__loading-rows"),
        state: document.getElementById("startPageHome")?.dataset.contentState || ""
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

test("a new tab never paints the treemap view on its way to Home", async ({ context, extensionId }) => {
  await watchPaints(context);
  for (const visit of ["first", "with a last view"]) {
    const page = await context.newPage();
    await page.goto(homeUrl(extensionId));
    await expect(page.locator("#startPageHome")).toHaveAttribute("data-content-state", "live");
    const paints = await page.evaluate(() => window.__paints);
    expect(paints.some(paint => paint.treemap), visit).toBe(false);
    if (visit !== "first") expect(paints.some(paint => paint.loadingRows), visit).toBe(false);
    await page.close();
  }
});

test("the treemap route and the Home-off setting still open the treemap", async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`${homeUrl(extensionId)}#/treemap`);
  await expect(page.locator(".visualization-container")).toBeVisible();
  await page.evaluate(() => chrome.storage.local.set({ tabtopiaHomeTakeoverV1: false }));
  for (let visit = 0; visit < 2; visit += 1) {
    const next = await context.newPage();
    await next.goto(homeUrl(extensionId));
    await expect(next.locator(".visualization-container")).toBeVisible();
    await expect(next.locator("#startPageHome")).toBeHidden();
    await next.close();
  }
});

test("closing the active tab is censored; switching to a tab is not", async ({ context, extensionId, server }) => {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await options.evaluate(() => chrome.runtime.sendMessage({ action: "setRankingDiagnostics", enabled: true }));
  const open = async path => { const page = await context.newPage(); await page.goto(`${server}${path}`); return page; };
  const alpha = await open("/alpha");
  const beta = await open("/beta");
  await beta.waitForTimeout(3500);
  const outcomes = () => options.evaluate(async () => {
    const { decodeRankingDetails } = await import(chrome.runtime.getURL("src/lib/ranking-detail-codec.js"));
    const key = "tabtopiaRankingDiagnosticsV2";
    return decodeRankingDetails((await chrome.storage.local.get(key))[key])
      .filter(row => row.event === "next_tab_outcome").map(row => row.censorReason || "scored");
  });
  await options.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url: `${url}*` });
    await chrome.tabs.update(tab.id, { active: true });
  }, `${server}/alpha`);
  await expect.poll(async () => (await outcomes()).at(-1), { timeout: 12000 }).toBe("scored");
  const before = (await outcomes()).length;
  await options.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url: `${url}*` });
    await chrome.tabs.remove(tab.id);
  }, `${server}/alpha`);
  await expect.poll(async () => (await outcomes()).length, { timeout: 12000 }).toBeGreaterThan(before);
  expect((await outcomes()).at(-1)).toBe("source-closed");
});
