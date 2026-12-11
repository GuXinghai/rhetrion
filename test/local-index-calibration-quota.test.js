import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";

import { transitionResourceLimits } from "../src/accounting-calibration.js";
import { openLocalIndexCalibrationCorpus } from "../src/local-index-calibration.js";
import { createLocalIndexWriter, openLocalIndexStore } from "../src/local-index-store.js";
import { createProtectedFixtureDirectory } from "./helpers/windows-owner-only-fixture.js";

const START = Date.parse("2026-10-10T00:00:00.000Z");
const MINUTE = 60_000;

async function fixture(t, observations) {
  const root = resolve(".release-build", `quota-corpus-${randomUUID()}`);
  createProtectedFixtureDirectory(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const indexFile = join(root, "index.sqlite");
  const database = openLocalIndexStore(indexFile, { create: true });
  let sources;
  try {
    const writer = createLocalIndexWriter(database);
    writer.begin();
    const surfaceId = writer.internSurface({ agentScope: "root", surface: "codex",
      threadSource: "cli", lineageDisposition: "standalone" });
    const accountScopeId = writer.internAccountScope({ status: "unavailable", reason: null,
      planType: null, scopeLocal: null });
    const modelId = writer.internModel("gpt-6.1-sol", "recognized");
    const tierId = writer.internTier({ apiServiceTier: "standard", billingSurface: "chatgpt_subscription",
      codexSpeedMode: "standard", tierSource: "observed", providerTierRaw: null });
    sources = observations.map((_, index) => {
      const sessionId = writer.internSession(Buffer.alloc(32, index + 10), null);
      const details = { sourceLocal: Buffer.alloc(32, index + 1), ordinal: index, sessionId, surfaceId,
        path: `synthetic-quota-${index}`, rolloutKey: `synthetic-quota-${index}`,
        sizeBytes: 10_000, mtimeMs: 1 };
      return { ...details, id: writer.registerSource(details).id };
    });
    // One spend record makes the corpus usable. The quota-only observations
    // below do not depend on an accompanying token change or usage event.
    writer.writeUsageEvent({ sourceId: sources[0].id, sourceOffset: 1,
      observedAtMs: START + 30_000, eventKey: Buffer.alloc(32, 80), sessionId: sources[0].sessionId,
      modelId, tierId, surfaceId, accountScopeId, reasoningEffort: 1,
      tokensInUncached: 50, tokensInCacheRead: 20, tokensOutCombined: 5 });
    for (const [index, rows] of observations.entries()) {
      for (const [position, [at, usedPercent, slotOrder = 0, planType = "plus"]] of rows.entries()) {
        const quota = { observedAtMs: START + at * MINUTE, limitId: "codex", slot: "primary",
          planType, usedPercent, resetsAtMs: START + 10080 * MINUTE, durationMins: 10080 };
        writer.writeQuotaOccurrence({ ...quota, sourceId: sources[index].id, sourceOffset: 10 + position * 10,
          slotOrder, surfaceId, canonicalObservationId: writer.internQuota(quota),
          provider: "openai_codex", admission: "admitted" });
      }
    }
    for (const source of sources) writer.commitSourceState(source.id, { ...source, scannedBytes: source.sizeBytes });
    writer.commit();
  } finally {
    database.close();
  }
  return { indexFile, sources };
}

async function read(indexFile, options = {}) {
  return openLocalIndexCalibrationCorpus({ indexFile, endMs: START + 10 * MINUTE,
    limits: transitionResourceLimits(null), ...options });
}

const retained = corpus => corpus.weeklyRateLimitSnapshots.map(snapshot => ({
  at: (snapshot[1] - START) / MINUTE, used: snapshot[8], origin: snapshot.weeklyApiQuotaOrigin,
}));

test("quota corpus retains distinct source occurrences at the same millisecond without changing wire rows", async t => {
  const { indexFile, sources } = await fixture(t, [[[0, 20], [1, 21]], [[0, 20], [1, 20]]]);
  const corpus = await read(indexFile);
  assert.ok(corpus);
  try {
    assert.deepEqual(retained(corpus), [
      { at: 0, used: 20, origin: { sourceId: sources[0].id, sourceOffset: 10, slotOrder: 0 } },
      { at: 0, used: 20, origin: { sourceId: sources[1].id, sourceOffset: 10, slotOrder: 0 } },
      { at: 1, used: 21, origin: { sourceId: sources[0].id, sourceOffset: 20, slotOrder: 0 } },
      { at: 1, used: 20, origin: { sourceId: sources[1].id, sourceOffset: 20, slotOrder: 0 } },
    ]);
    for (const snapshot of corpus.weeklyRateLimitSnapshots) {
      assert.equal(snapshot.length, 9);
      assert.equal(Object.getOwnPropertyDescriptor(snapshot, "weeklyApiQuotaOrigin").enumerable, false);
      assert.equal(JSON.stringify(snapshot), JSON.stringify(Array.from(snapshot)));
      assert.deepEqual(Object.keys(snapshot.weeklyApiQuotaOrigin), ["sourceId", "sourceOffset", "slotOrder"]);
      assert.ok(Object.isFrozen(snapshot.weeklyApiQuotaOrigin));
      assert.equal(Object.hasOwn(snapshot.weeklyApiQuotaOrigin, "accountScope"), false,
        "source provenance does not infer unavailable account evidence");
    }
  } finally {
    corpus.dispose();
  }
});

test("quota run compression retains each source's endpoints and restores deterministic chronological order", async t => {
  const { indexFile, sources } = await fixture(t, [
    [[0, 20], [1, 20], [2, 20], [3, 21], [4, 21], [5, 21]],
    [[0, 20], [1, 20], [2, 20], [3, 20], [4, 20], [5, 21]],
  ]);
  const corpus = await read(indexFile);
  assert.ok(corpus);
  let first;
  try {
    first = retained(corpus);
    assert.deepEqual(first.map(row => [row.at, row.used, row.origin.sourceId, row.origin.sourceOffset]), [
      [0, 20, sources[0].id, 10], [0, 20, sources[1].id, 10],
      [2, 20, sources[0].id, 30], [3, 21, sources[0].id, 40],
      [4, 20, sources[1].id, 50], [5, 21, sources[0].id, 60], [5, 21, sources[1].id, 60],
    ]);
  } finally {
    corpus.dispose();
  }
  const repeated = await read(indexFile);
  assert.ok(repeated);
  try {
    assert.deepEqual(retained(repeated), first);
  } finally {
    repeated.dispose();
  }
});

test("quota-only changes remain in a source stream without a new spend record", async t => {
  const { indexFile, sources } = await fixture(t, [[[0, 20], [1, 21], [2, 21]]]);
  const corpus = await read(indexFile);
  assert.ok(corpus);
  try {
    assert.equal(corpus.retainedUsageEvents, 1);
    assert.deepEqual(retained(corpus).map(row => [row.at, row.used, row.origin.sourceId]), [
      [0, 20, sources[0].id], [1, 21, sources[0].id], [2, 21, sources[0].id],
    ]);
  } finally {
    corpus.dispose();
  }
});

test("per-source quota retention still refuses the existing count budget", async t => {
  const { indexFile } = await fixture(t, [[[0, 20], [1, 21]], [[0, 20], [1, 20]]]);
  const corpus = await read(indexFile, { limits: transitionResourceLimits({ weeklySnapshots: 3 }) });
  assert.equal(corpus, null);
});

test("a second source's plan does not flush another source's unchanged quota run", async t => {
  const { indexFile, sources } = await fixture(t, [
    [[0, 20], [1, 20], [2, 20]],
    [[0, 50, 0, "pro"], [1, 50, 0, "pro"], [2, 50, 0, "pro"]],
  ]);
  const corpus = await read(indexFile);
  assert.ok(corpus);
  try {
    assert.deepEqual(retained(corpus).map(row => [row.at, row.used, row.origin.sourceId]), [
      [0, 20, sources[0].id], [0, 50, sources[1].id],
      [2, 20, sources[0].id], [2, 50, sources[1].id],
    ]);
  } finally {
    corpus.dispose();
  }
});

test("private quota provenance and active source runs stay inside the existing memory budget", async t => {
  const { indexFile } = await fixture(t, [[[0, 20], [1, 21]]]);
  assert.equal(await read(indexFile, { limits: transitionResourceLimits({ retainedBytes: 1000 }) }), null);
  const corpus = await read(indexFile, { limits: transitionResourceLimits({ retainedBytes: 2000 }) });
  assert.ok(corpus);
  corpus.dispose();
});

test("quota provenance reads preserve cancellation and leave the corpus reopenable", async t => {
  const { indexFile } = await fixture(t, [[[0, 20], [1, 21]]]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(read(indexFile, { signal: controller.signal }), { code: "accounting_refresh_aborted" });
  const corpus = await read(indexFile);
  assert.ok(corpus);
  corpus.dispose();
});
