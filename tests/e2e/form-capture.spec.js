// What a submitted form may leave behind: typed text is saved only from a field
// the page declares as a search box. Asserts on the messages the content script
// actually delivers to the extension, and on what ends up in its storage.
const { test, expect } = require("./fixtures");

async function submitForm(context, server, extensionId, fields) {
  const listener = await context.newPage();
  await listener.goto(`chrome-extension://${extensionId}/src/options/options.html`);
  await listener.evaluate(() => {
    window.captured = [];
    chrome.runtime.onMessage.addListener((message) => {
      if (message?.data?.isFormSubmission) window.captured.push(message);
    });
  });

  const page = await context.newPage();
  await page.goto(`${server}/alpha`);
  await page.evaluate((html) => {
    document.body.innerHTML = `<form action="/beta" method="post">${html}<button type="submit">Go</button></form>`;
  }, fields);
  await page.locator("button").click();
  await page.waitForURL(`${server}/beta`);

  await expect.poll(() => listener.evaluate(() => window.captured.length)).toBeGreaterThan(0);
  return listener;
}

const stored = (page) => page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)));

test("text in fields that only mention search is not captured", async ({ context, server, extensionId }) => {
  const listener = await submitForm(context, server, extensionId, `
    <input name="research_id" value="private-by-name">
    <input name="ssn" placeholder="Search by SSN" value="private-by-placeholder">`);

  const captured = await listener.evaluate(() => window.captured);
  expect(captured.every((message) => message.data.formData.searchQuery === null)).toBe(true);
  expect(JSON.stringify(captured)).not.toContain("private-by");

  // Outlast the 2s debounced save before looking at storage.
  await listener.waitForTimeout(3000);
  expect(await stored(listener)).not.toContain("private-by");
});

test("a declared search box is captured, even after a lookalike field", async ({ context, server, extensionId }) => {
  const listener = await submitForm(context, server, extensionId, `
    <input name="research_id" value="private-by-name">
    <input type="search" name="q" value="tide tables">`);

  const captured = await listener.evaluate(() => window.captured);
  expect(captured.every((message) => message.data.formData.searchQuery === "tide tables")).toBe(true);
  expect(JSON.stringify(captured)).not.toContain("private-by");
});
