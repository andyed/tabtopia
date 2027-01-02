import "../logging.js";
import { createTrailsView } from "./trails-view.js";
import { createTrailsController } from "./trails-controller.js";
import { createRecallSearchController } from "./recall-search-controller.js";

// graph.html remains the stable route; Trails replaces its standalone force graph.
const root = document.getElementById("graph");
let controller;
const view = createTrailsView(root, {
    onRefresh: () => controller.refresh(),
    onRangeChange: days => controller.setRange(days),
    onFocusWindow: async windowId => {
        try { await chrome.windows.update(windowId, { focused: true }); }
        catch { controller.refresh(); }
    }
});
controller = createTrailsController({ view });
controller.start();
const recall = createRecallSearchController({ input: document.getElementById("tabSearch") });
recall.init();
window.addEventListener("pagehide", () => {
    controller.destroy();
    view.destroy();
}, { once: true });
