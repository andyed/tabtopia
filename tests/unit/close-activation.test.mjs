import test from "node:test";
import assert from "node:assert/strict";

import { CloseActivationTracker } from "../../src/lib/close-activation.js";
import { RankingDiagnostics } from "../../src/lib/ranking-diagnostics.js";

test("only an activation that follows the close counts as Chrome's choice", () => {
    const tracker = new CloseActivationTracker();
    tracker.noteActivated(2);
    tracker.noteClosed(1);
    assert.equal(tracker.activatedByClose(1, 2), false, "switched first, closed the old tab after");
    tracker.noteClosed(3);
    tracker.noteActivated(2);
    assert.equal(tracker.activatedByClose(3, 2), true);
    assert.equal(tracker.activatedByClose(9, 2), false, "source still open");
});

test("a close-driven activation is censored and earns no replay row", async () => {
    class Memory {
        values = {};
        async get(keys) { return Object.fromEntries(keys.filter(k => k in this.values).map(k => [k, this.values[k]])); }
        async set(next) { Object.assign(this.values, next); }
        async remove(key) { delete this.values[key]; }
    }
    const diagnostics = await new RankingDiagnostics(new Memory(), new Memory()).init({ installType: "development" });
    const pending = { sourceTabId: 1, eligibleTabIds: [2, 3], models: { "mru-v1": [2, 3] } };
    await diagnostics.setPendingPrediction(pending, 1000);
    const closed = await diagnostics.takePendingPrediction(2, 2000, [2, 3], 1500, { activatedByClose: (a, b) => a === 1 && b === 2 });
    assert.equal(closed.censorReason, "source-closed");
    assert.equal(closed.replay, undefined);
    await diagnostics.setPendingPrediction(pending, 1000);
    const chosen = await diagnostics.takePendingPrediction(2, 2000, [1, 2, 3], 1500, { activatedByClose: () => false });
    assert.equal(chosen.censorReason, "");
});
