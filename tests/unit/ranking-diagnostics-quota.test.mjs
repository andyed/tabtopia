import test from "node:test";
import assert from "node:assert/strict";

import {
    DIAGNOSTICS_BUFFER_KEY,
    DIAGNOSTICS_REPLAY_KEY,
    DIAGNOSTICS_ROLLUP_KEY,
    EXPOSURE_PRIMARY_MODEL,
    RANKING_STUDY_COHORT,
    RankingDiagnostics,
    STORAGE_TARGET_SHARE
} from "../../src/lib/ranking-diagnostics.js";
import { decodeRankingDetails, encodeRankingDetails } from "../../src/lib/ranking-detail-codec.js";

const NOW = Date.UTC(2026, 11, 10, 12);
const byteLength = value => new TextEncoder().encode(JSON.stringify(value)).byteLength;

/** chrome.storage.local's quota behaviour: a write that would overflow is refused whole. */
class QuotaStorage {
    constructor(values, { quota, reportsUsage = true }) {
        this.values = structuredClone(values);
        this.QUOTA_BYTES = quota;
        this.refusals = 0;
        if (reportsUsage) this.getBytesInUse = async () => this.used();
    }

    used(values = this.values) {
        return Object.entries(values).reduce((sum, [key, value]) => sum + key.length + byteLength(value), 0);
    }

    async get(keys) {
        return Object.fromEntries(
            keys.filter(key => key in this.values).map(key => [key, structuredClone(this.values[key])])
        );
    }

    async set(values) {
        const next = { ...this.values, ...structuredClone(values) };
        if (this.used(next) > this.QUOTA_BYTES) {
            this.refusals += 1;
            throw new Error("QUOTA_BYTES quota exceeded");
        }
        this.values = next;
    }

    async remove(key) {
        delete this.values[key];
    }
}

function outcome(timestamp) {
    const model = modelVersion => ({
        modelVersion, identityResolution: "tab", confidenceMethod: "relative-softmax-v1",
        predictedCount: 8, actualRank: 1, actualProbability: 0.5, top1Probability: 0.5
    });
    return {
        event: "next_tab_outcome", cohort: RANKING_STUDY_COHORT, timestamp,
        destinationClass: "existing-tab", candidateCount: 8, qualifiedDwellMs: 2000,
        observationAgeMs: 5000, predictionLatencyMs: 1, openTabBand: "6-10", sessionAgeBand: "15-60m",
        censorReason: "", models: [model(EXPOSURE_PRIMARY_MODEL), model("mru-v1"), model("frecency-v1")]
    };
}

function seededDetails(count) {
    return encodeRankingDetails(Array.from({ length: count }, (_, index) => outcome(NOW - (count - index) * 1000)));
}

async function flushOne(storage) {
    const diagnostics = await new RankingDiagnostics(storage, null, { now: () => NOW })
        .init({ installType: "development" });
    diagnostics.record(outcome(NOW));
    await diagnostics.flush();
    return diagnostics;
}

function rollupOutcomes(storage) {
    return storage.values[DIAGNOSTICS_ROLLUP_KEY].reduce((sum, day) => sum + day.data.outcomes, 0);
}

test("above the target share the raw buffers shrink and the area returns under it", async () => {
    const details = seededDetails(400);
    const quota = 4 * byteLength(details);
    // Other tenants of the area push usage to about 95% of the quota.
    const filler = "x".repeat(Math.floor(quota * 0.95) - byteLength(details));
    const storage = new QuotaStorage({ [DIAGNOSTICS_BUFFER_KEY]: details, otherTenant: filler }, { quota });
    assert.equal(storage.used() > quota * STORAGE_TARGET_SHARE, true);

    await flushOne(storage);

    const kept = decodeRankingDetails(storage.values[DIAGNOSTICS_BUFFER_KEY]);
    assert.equal(storage.refusals, 0, "the guard acts before Chrome refuses a write");
    assert.equal(kept.length < 400, true);
    assert.equal(kept.at(-1).timestamp, NOW, "oldest rows go first; the new one is kept");
    assert.equal(rollupOutcomes(storage), 1, "the daily aggregate still counts the outcome");
    // The trim covers the measured overshoot; the keys this flush creates
    // (one day's aggregate, the empty replay envelope) are the only growth.
    const created = byteLength(storage.values[DIAGNOSTICS_ROLLUP_KEY]) + byteLength(storage.values[DIAGNOSTICS_REPLAY_KEY]) + 256;
    assert.equal(storage.used() <= quota * STORAGE_TARGET_SHARE + created, true);
    assert.equal(storage.values.otherTenant, filler, "other keys are never touched");
});

test("a refused write is retried with smaller raw buffers so the aggregate lands", async () => {
    const details = seededDetails(400);
    // Usage cannot be measured here, so only Chrome's refusal reveals the pressure.
    const quota = byteLength(details) + 2000;
    const storage = new QuotaStorage({ [DIAGNOSTICS_BUFFER_KEY]: details }, { quota, reportsUsage: false });

    const diagnostics = await flushOne(storage);

    assert.equal(storage.refusals >= 1, true);
    assert.equal(rollupOutcomes(storage), 1);
    assert.equal(decodeRankingDetails(storage.values[DIAGNOSTICS_BUFFER_KEY]).length < 400, true);
    assert.equal(diagnostics.pendingRecords.length, 0);
    assert.equal(DIAGNOSTICS_REPLAY_KEY in storage.values, true, "the replay key is rewritten when shedding");
});

test("when even the aggregate cannot fit the records stay queued", async () => {
    const storage = new QuotaStorage({ otherTenant: "x".repeat(990) }, { quota: 1000 });
    const diagnostics = await new RankingDiagnostics(storage, null, { now: () => NOW });
    await diagnostics.setEnabled(true).catch(() => {});
    diagnostics.record(outcome(NOW));

    await assert.rejects(diagnostics.flush(), /quota/i);
    assert.equal(diagnostics.pendingRecords.length, 1);
    assert.equal(storage.values.otherTenant.length, 990);
});
