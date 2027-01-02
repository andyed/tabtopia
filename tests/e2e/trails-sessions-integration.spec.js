const { test, expect } = require("./fixtures");

// Graph's full-page destination can change without removing the graph embedded
// in Sessions. Use an isolated extension page, never the user's live profile.
test("Sessions keeps its local graph and renders page-derived titles and Unicode URLs as text", async ({ context, extensionId, server }) => {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(`chrome-extension://${extensionId}/src/newtab/sessions.html`);
  await page.evaluate(async baseUrl => {
    const { showSessionModal } = await import("./sessions_modal.js");
    const now = Date.now();
    showSessionModal({
      id: "trails-shared-renderer-regression",
      name: "<img src=x>Pwned",
      startTime: now - 8 * 60000,
      pages: Array.from({ length: 8 }, (_, index) => ({
        title: index === 0 ? "<img src=x>Pwned" : `Saved page ${index + 1}`,
        url: `${baseUrl}/${index === 0 ? "研究/🌱" : `saved-${index}`}`,
        timestamp: now - (8 - index) * 60000,
        dwellTimeMs: 60000
      }))
    });
  }, server);
  const modal = page.locator(".session-modal-overlay");
  await expect(modal.locator(".session-modal-title")).toHaveText("<img src=x>Pwned");
  await expect(modal.locator(".session-modal-title img")).toHaveCount(0);
  await expect(modal.locator(".session-page-link")).toHaveCount(8);
  await expect(modal.locator(".session-page-link").first()).toHaveText("<img src=x>Pwned");
  await expect(modal.locator(".session-graph-column svg .node")).toHaveCount(8);
  await modal.getByRole("button", { name: "Close modal" }).click();
  await expect(modal).toHaveCount(0);
  expect(errors).toEqual([]);
});
