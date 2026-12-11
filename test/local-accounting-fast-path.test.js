import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createWorkspace, insertSyntheticUsageAt } from "./helpers/local-index-facts.js";
import { refreshLocalIndex } from "../src/local-index-refresh.js";
import {
  createLocalIndexAccountingScan,
  localIndexCalibrationSource,
  projectLocalIndexWeeklyApiIntervals,
} from "../src/local-index-accounting-cache.js";
import {
  buildReplaySafeAccountingCache,
  assertReplaySafeAccountingCache,
  projectReplaySafeAccountingRetainedSlices,
} from "../src/replay-safe-accounting-cache.js";
import { readLocalIndexCompanionProjection, readLocalIndexGenerationIdentity } from "../src/local-index-companion-source.js";
import { createLocalIndexWriter, openLocalIndexStore } from "../src/local-index-store.js";
import {
  createAccountingWindowReceipts,
  updateAccountingWindowReceipts,
} from "../src/local-index-accounting-windows.js";
import {
  accountingWindowCacheDigest,
  createAccountingWindowCache,
  updateAccountingWindowCache,
} from "../src/local-index-accounting-window-cache.js";
import {
  completeAccountingFreshness,
  composeLocalAccountingFastPath,
  accountingFastPathProvenanceMatches,
  normalizeAccountingFastPathFallbackCode,
} from "../src/local-accounting-fast-path.js";

const KEY = "synthetic-fast-path-key";
const T0 = Date.parse("2026-09-01T00:00:00.000Z");
const T1 = T0 + 10 * 60_000;
const BASELINES = [{
  mode: "standard",
  firstSeenAt: new Date(T0 - 20 * 86_400_000).toISOString(),
  lastSeenAt: new Date(T0 - 86_400_000).toISOString(),
}];
const PROVENANCE = {
  originFingerprint: "o".repeat(64),
  policyIdentity: "p".repeat(64),
};

test("quota refresh refuses a generation different from the usage scan", async t => {
  const workspace = createWorkspace({ files: 2, events: 80, days: 5, fillerBytesPerEvent: 0 });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, "index.sqlite");
  await refreshLocalIndex({ codexHome: workspace.codexHome, indexFile,
    secretFile: workspace.secretFile, workerCount: 1 });
  const base = await buildFull({ workspace, indexFile, atMs: T0 });
  const scan = createLocalIndexAccountingScan({ indexFile });
  const options = { cache: base.cache, expectedGeneration: base.generation, endMs: T1 };
  const expected = await projectReplaySafeAccountingRetainedSlices({ ...options, scan });
  for (const change of [
    { generationId: Number(base.generation.id) + 1 },
    { generationFingerprint: "changed-generation" },
  ]) {
    await assert.rejects(projectReplaySafeAccountingRetainedSlices({ ...options,
      scan: async options => {
        const result = await scan(options);
        return options.onRateLimitSnapshot === undefined ? result : { ...result, ...change };
      } }), error => error.code === "accounting_unified_generation_mismatch");
  }
  assert.deepEqual(await projectReplaySafeAccountingRetainedSlices({ ...options, scan }), expected);
});


async function buildFull({ workspace, indexFile, atMs }) {
  const generation = (await readLocalIndexCompanionProjection({
    indexFile, nowMs: atMs,
  })).generation;
  let dayAccumulators = null;
  let dayAccumulatorsRevision = null;
  const cache = await buildReplaySafeAccountingCache({
    sourceMode: "unified",
    expectedGeneration: generation,
    now: () => atMs,
    codexHome: workspace.codexHome,
    scan: createLocalIndexAccountingScan({ indexFile }),
    calibrationSource: localIndexCalibrationSource({ indexFile }),
    windowDays: 365,
    declaredSpeedBaselines: BASELINES,
    onDayAccumulators: (map, revision) => {
      dayAccumulators = map;
      dayAccumulatorsRevision = revision;
    },
  });
  return { cache, generation, dayAccumulators, dayAccumulatorsRevision };
}

test("a committed weekly deduction updates the chart on the fast path without fitting history", async t => {
  const workspace = createWorkspace({ files: 1, events: 1 });
  let database;
  t.after(() => {
    try { database?.close(); } finally { workspace.cleanup(); }
  });
  const indexFile = join(workspace.state, "weekly-chart.sqlite");
  database = openLocalIndexStore(indexFile, { create: true });
  const writer = createLocalIndexWriter(database);
  writer.begin();
  const sessionId = writer.internSession(Buffer.alloc(32, 1), null);
  const modelId = writer.internModel("gpt-5.5", "recognized");
  const tierId = writer.internTier({
    apiServiceTier: "standard", billingSurface: "subscription", codexSpeedMode: "standard",
    tierSource: "observed", providerTierRaw: null,
  });
  const surfaceId = writer.internSurface({
    agentScope: "root", surface: "codex", threadSource: "cli", lineageDisposition: "standalone",
  });
  const accountScopeId = writer.internAccountScope({
    status: "available", reason: null, planType: "plus", scopeLocal: Buffer.alloc(32, 2),
  });
  const source = {
    sourceLocal: Buffer.alloc(32, 3), ordinal: 0, sessionId, surfaceId,
    path: "synthetic-weekly-chart", rolloutKey: "synthetic-weekly-chart", sizeBytes: 100, mtimeMs: 1,
  };
  const sourceId = writer.registerSource(source).id;
  let offset = 0;
  const quota = (observedAtMs, usedPercent) => {
    const reading = {
      observedAtMs, limitId: "codex", slot: "secondary", planType: "plus",
      usedPercent, resetsAtMs: T0 + 6 * 86_400_000, durationMins: 10080,
    };
    writer.writeQuotaOccurrence({ ...reading, sourceId, sourceOffset: ++offset, slotOrder: 0,
      surfaceId, canonicalObservationId: writer.internQuota(reading), provider: "openai_codex", admission: "admitted" });
  };
  const usage = (observedAtMs) => writer.writeUsageEvent({
    sourceId, sourceOffset: ++offset, observedAtMs, eventKey: Buffer.alloc(32, offset),
    sessionId, modelId, tierId, surfaceId, accountScopeId, reasoningEffort: 1, responseUsage: true,
    tokensInUncached: 100, tokensInCacheRead: 0, tokensInCacheWrite: 0,
    tokensOutText: 10, tokensOutReasoning: 0, tokensOutCombined: 10, totalInputContext: 100,
  });
  const publish = () => {
    writer.commitSourceState(sourceId, { ...source, scannedBytes: offset, sizeBytes: offset });
    writer.commit();
  };
  quota(T0 - 10 * 60_000, 10);
  usage(T0 - 5 * 60_000);
  quota(T0, 11);
  publish();

  const base = await buildFull({ workspace, indexFile, atMs: T0 });
  assert.equal(base.cache.weeklyApiIntervals.rows[0].quotaPp, 1);
  assert.ok(base.cache.weeklyApiIntervals.rows[0].weeklyUsd > 0);
  const createWindow = async endMs => {
    const receipts = await createAccountingWindowReceipts({
      indexFile, hmacKey: KEY, declaredSpeedBaselines: BASELINES, now: () => endMs,
    });
    return createAccountingWindowCache({
      indexFile, receipts, hmacKey: KEY, endMs, declaredSpeedBaselines: BASELINES,
      now: () => endMs,
    });
  };
  const oldWindow = await createWindow(T0);
  const previousWindowDigest = accountingWindowCacheDigest(oldWindow);
  completeAccountingFreshness({
    cache: base.cache, provenance: PROVENANCE, windowDigest: previousWindowDigest, windowCache: oldWindow,
  });
  const project = options => projectLocalIndexWeeklyApiIntervals({
    indexFile, codexHome: workspace.codexHome, ...options,
  });

  writer.begin();
  quota(T0 + 2 * 60_000, 11);
  publish();
  const plateau = readLocalIndexGenerationIdentity({ indexFile });
  assert.equal(await project({
    previous: base.cache.weeklyApiIntervals, expectedGeneration: plateau, endMs: T1,
    calculationRevision: plateau.calculationRevision, previousCalculationRevision: oldWindow.calculationRevision,
  }), null, "a repeated reading needs no interval projection");

  writer.begin();
  usage(T0 + 3 * 60_000);
  quota(T0 + 5 * 60_000, 12);
  publish();
  const expected = await buildFull({ workspace, indexFile, atMs: T1 });
  const newWindow = await createWindow(T1);
  const options = {
    previousCache: base.cache, windowCache: newWindow, previousWindowDigest, windowVerified: true,
    scan: createLocalIndexAccountingScan({ indexFile }), expectedGeneration: expected.generation,
    endMs: T1, declaredSpeedBaselines: BASELINES, retainQuota: true,
  };
  const { cache } = await composeLocalAccountingFastPath({ ...options, projectWeeklyIntervals: project });
  assert.deepEqual(cache.weeklyApiIntervals, expected.cache.weeklyApiIntervals);
  assert.equal(cache.weeklyApiIntervals.rows.at(-1).quotaPp, 1);
  assert.ok(cache.weeklyApiIntervals.rows.at(-1).weeklyUsd > 0);
  assert.deepEqual(cache.freshness.weeklyApiIntervals, { status: "exact", asOf: new Date(T1).toISOString() });
  assert.deepEqual(cache.weeklyCalibration, base.cache.weeklyCalibration);
  assert.equal(cache.freshness.calibration.status, "retained");
  assert.equal(cache.freshness.quota.status, "retained");

  const unavailable = await composeLocalAccountingFastPath({
    ...options, projectWeeklyIntervals: async () => { throw new Error("fixture chart unavailable"); },
  });
  assert.deepEqual(unavailable.cache.weeklyApiIntervals.rows, base.cache.weeklyApiIntervals.rows);
  assert.equal(unavailable.cache.freshness.weeklyApiIntervals.status, "retained");
  assert.equal(unavailable.cache.freshness.weeklyApiIntervals.asOf, base.cache.weeklyApiIntervals.generatedAt);
  await assert.rejects(composeLocalAccountingFastPath({
    ...options,
    projectWeeklyIntervals: input => project({ ...input, calculationRevision: input.calculationRevision + 1 }),
  }), error => error.code === "accounting_unified_generation_mismatch");

  writer.begin();
  quota(T0 + 15 * 60_000, 13);
  publish();
  const pendingGeneration = readLocalIndexGenerationIdentity({ indexFile });
  const pending = await project({
    previous: cache.weeklyApiIntervals, expectedGeneration: pendingGeneration, endMs: T0 + 20 * 60_000,
    calculationRevision: pendingGeneration.calculationRevision, previousCalculationRevision: newWindow.calculationRevision,
  });
  assert.equal(pending.rows.at(-1).reason, "missing_usage");
  assert.equal(pending.rows.at(-1).weeklyUsd, null);
  writer.begin();
  usage(T0 + 14 * 60_000);
  publish();
  const completeGeneration = readLocalIndexGenerationIdentity({ indexFile });
  const completed = await project({
    previous: pending, expectedGeneration: completeGeneration, endMs: T0 + 21 * 60_000,
    calculationRevision: completeGeneration.calculationRevision, previousCalculationRevision: pendingGeneration.calculationRevision,
    staleFromMs: T0 + 14 * 60_000,
  });
  assert.equal(completed.rows.at(-1).reason, null);
  assert.ok(completed.rows.at(-1).weeklyUsd > 0);

  const recoveredAt = T0 - 4 * 60_000;
  writer.begin();
  usage(recoveredAt);
  writer.recordSourceChange({
    sourceId, mode: "source_replace", reason: "model_attribution_recovery", confidence: "exact",
    oldEventCount: 3, newEventCount: 4,
    factCounts: [{ factKind: "usage", oldCount: 3, newCount: 4,
      oldMinAtMs: T0 - 5 * 60_000, oldMaxAtMs: T0 + 14 * 60_000,
      newMinAtMs: T0 - 5 * 60_000, newMaxAtMs: T0 + 14 * 60_000 }],
  });
  publish();
  const repairedGeneration = readLocalIndexGenerationIdentity({ indexFile });
  const repairedAt = Date.now() + 1;
  const repair = {
    previous: completed, expectedGeneration: repairedGeneration, endMs: repairedAt,
    calculationRevision: repairedGeneration.calculationRevision,
    previousCalculationRevision: completeGeneration.calculationRevision, staleFromMs: recoveredAt,
  };
  const corrected = await project(repair);
  assert.deepEqual(corrected.rows[0].quotaPosition, completed.rows[0].quotaPosition);
  assert.equal(corrected.rows[0].reason, null);
  assert.equal(corrected.rows[0].usageEvents, completed.rows[0].usageEvents + 1);
  assert.equal(corrected.rows[0].weeklyUsd, completed.rows[0].weeklyUsd * 2);
  assert.equal(corrected.rows.at(-1).weeklyUsd, completed.rows.at(-1).weeklyUsd);

  const retained = { ...completed, sourceGeneration: String(repairedGeneration.id),
    sourceFingerprint: repairedGeneration.fingerprint };
  assert.deepEqual(await project({ ...repair, previous: retained,
    previousCalculationRevision: repairedGeneration.calculationRevision }), corrected);
  assert.equal(await project({ ...repair, previous: corrected, endMs: repairedAt + 1,
    previousCalculationRevision: repairedGeneration.calculationRevision }), null);

  let prior = corrected;
  let priorRevision = repairedGeneration.calculationRevision;
  for (const [mode, reason] of [['source_replace', 'session_rescan'],
    ['range_rescan', 'segment_mismatch'], ['fact_correction', 'response_reconciliation']]) {
    writer.begin();
    usage(recoveredAt);
    writer.recordSourceChange({ sourceId, mode, reason, confidence: 'exact',
      factCounts: [{ factKind: 'usage', oldCount: 1, newCount: 1,
        oldMinAtMs: recoveredAt, oldMaxAtMs: recoveredAt,
        newMinAtMs: recoveredAt, newMaxAtMs: recoveredAt }],
    });
    publish();
    const generation = readLocalIndexGenerationIdentity({ indexFile });
    const next = await project({ previous: prior, expectedGeneration: generation,
      endMs: Date.now() + 1, calculationRevision: generation.calculationRevision,
      previousCalculationRevision: priorRevision, staleFromMs: recoveredAt });
    assert.ok(next, `${mode} reprices existing intervals without a new quota reading`);
    assert.equal(next.rows[0].usageEvents, prior.rows[0].usageEvents + 1);
    assert.equal(next.rows[0].quotaPp, prior.rows[0].quotaPp);
    assert.ok(next.rows[0].weeklyUsd > prior.rows[0].weeklyUsd);
    prior = next;
    priorRevision = generation.calculationRevision;
  }
});

test("fast path composes exact windows and timeline after a late fact", async t => {
  const workspace = createWorkspace({
    files: 3, events: 500, days: 40, fillerBytesPerEvent: 0,
  });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, "index.sqlite");
  await refreshLocalIndex({
    codexHome: workspace.codexHome, indexFile,
    secretFile: workspace.secretFile, workerCount: 1,
  });
  const base = await buildFull({ workspace, indexFile, atMs: T0 });
  const receipts0 = await createAccountingWindowReceipts({
    indexFile, hmacKey: KEY, declaredSpeedBaselines: BASELINES, now: () => T0,
  });
  assert.equal(
    base.dayAccumulatorsRevision,
    receipts0.calculationRevision,
    "the day map carries the exact revision of its read snapshot",
  );
  const windowCache0 = await createAccountingWindowCache({
    indexFile, receipts: receipts0, hmacKey: KEY, endMs: T0,
    declaredSpeedBaselines: BASELINES, dayAccumulators: base.dayAccumulators,
    dayAccumulatorsRevision: receipts0.calculationRevision,
    now: () => T0,
  });
  assert.deepEqual(windowCache0.periods, base.cache.periods);
  assert.deepEqual(windowCache0.history, base.cache.history.period);
  completeAccountingFreshness({
    cache: base.cache,
    provenance: PROVENANCE,
    windowDigest: accountingWindowCacheDigest(windowCache0),
    windowCache: windowCache0,
  });
  const rebound = structuredClone(base.cache);
  const nextProvenance = {
    ...PROVENANCE,
    originFingerprint: "n".repeat(64),
    originSessionCount: 2,
  };
  completeAccountingFreshness({
    cache: rebound,
    provenance: nextProvenance,
    windowDigest: accountingWindowCacheDigest(windowCache0),
    windowCache: windowCache0,
  });
  assert.deepEqual(rebound.freshness.provenance, nextProvenance,
    "a new proof replaces stale provenance instead of preserving it");

  // One late fact inside an older day and one fact in the new tail. The late
  // fact is what forces a real dirty-day rescan rather than a tail append.
  insertSyntheticUsageAt(indexFile, T0 - 3 * 86_400_000 + 3_600_000);
  insertSyntheticUsageAt(indexFile, T0 + 5 * 60_000);

  const receiptUpdate = await updateAccountingWindowReceipts({
    previous: receipts0, indexFile, hmacKey: KEY,
    unknownSpeedPolicy: undefined,
    declaredSpeedBaselines: BASELINES, now: () => T1,
  });
  const receipts1 = receiptUpdate.mode === "full"
    ? await createAccountingWindowReceipts({
      indexFile, hmacKey: KEY, declaredSpeedBaselines: BASELINES, now: () => T1,
    })
    : receiptUpdate.receipts;
  const updated = await updateAccountingWindowCache({
    previous: windowCache0, indexFile, receipts: receipts1, hmacKey: KEY,
    endMs: T1, declaredSpeedBaselines: BASELINES, now: () => T1,
  });
  assert.ok(Number.isSafeInteger(updated.dirtyFromMs));
  assert.ok(updated.dirtyFromMs <= T0 - 3 * 86_400_000 + 3_600_000);

  const composed = await composeLocalAccountingFastPath({
    previousCache: base.cache,
    windowCache: updated.cache,
    previousWindowDigest: accountingWindowCacheDigest(windowCache0),
    windowVerified: true,
    scan: createLocalIndexAccountingScan({ indexFile }),
    expectedGeneration: base.generation,
    endMs: T1,
    windowDays: 365,
    staleFromMs: updated.dirtyFromMs,
    declaredSpeedBaselines: BASELINES,
    provenance: PROVENANCE,
    now: () => T1,
  });
  const expected = await buildFull({ workspace, indexFile, atMs: T1 });
  assert.deepEqual(composed.cache.periods, expected.cache.periods);
  assert.deepEqual(composed.cache.history.period, expected.cache.history.period);
  assert.deepEqual(composed.cache.timeline, expected.cache.timeline);
  assert.deepEqual(
    composed.cache.sparkUsageTimeline, expected.cache.sparkUsageTimeline,
  );
  assert.deepEqual(
    composed.cache.quotaTimeline, expected.cache.quotaTimeline,
  );
  assert.deepEqual(
    composed.cache.sparkQuotaTimeline, expected.cache.sparkQuotaTimeline,
  );
  assert.deepEqual(composed.cache.weekly, expected.cache.weekly);
  assert.deepEqual(
    composed.cache.diagnostics,
    base.cache.diagnostics,
    "the fast path retains the last full-rebuild diagnostics instead of zeroing them",
  );
  assert.equal(composed.cache.freshness.windows.digest,
    accountingWindowCacheDigest(updated.cache));
  assert.equal(composed.cache.freshness.calibration.status, "retained");
  assert.equal(composed.cache.freshness.calibration.asOf,
    base.cache.weeklyCalibration.generatedAt);
  assert.equal(composed.cache.freshness.timeline.status, "exact");

  const retainedQuota = await composeLocalAccountingFastPath({
    previousCache: base.cache,
    windowCache: updated.cache,
    previousWindowDigest: accountingWindowCacheDigest(windowCache0),
    windowVerified: true,
    scan: createLocalIndexAccountingScan({ indexFile }),
    expectedGeneration: base.generation,
    endMs: T1,
    windowDays: 365,
    staleFromMs: updated.dirtyFromMs,
    declaredSpeedBaselines: BASELINES,
    provenance: PROVENANCE,
    retainQuota: true,
    now: () => T1,
  });
  assert.deepEqual(retainedQuota.cache.quotaTimeline,
    base.cache.quotaTimeline);
  assert.deepEqual(retainedQuota.cache.sparkQuotaTimeline,
    base.cache.sparkQuotaTimeline);
  assert.deepEqual(retainedQuota.cache.weekly, base.cache.weekly);
  assert.equal(retainedQuota.cache.freshness.quota.status, "retained");
  assert.equal(retainedQuota.cache.freshness.quota.asOf,
    base.cache.freshness.quota.asOf);
});

test("a freshness envelope is validated once it exists", async t => {
  const workspace = createWorkspace({
    files: 2, events: 200, days: 20, fillerBytesPerEvent: 0,
  });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, "index.sqlite");
  await refreshLocalIndex({
    codexHome: workspace.codexHome, indexFile,
    secretFile: workspace.secretFile, workerCount: 1,
  });
  const base = await buildFull({ workspace, indexFile, atMs: T0 });
  const receipts = await createAccountingWindowReceipts({
    indexFile, hmacKey: KEY, declaredSpeedBaselines: BASELINES, now: () => T0,
  });
  const windowCache = await createAccountingWindowCache({
    indexFile, receipts, hmacKey: KEY, endMs: T0,
    declaredSpeedBaselines: BASELINES, dayAccumulators: base.dayAccumulators,
    dayAccumulatorsRevision: receipts.calculationRevision,
    now: () => T0,
  });
  completeAccountingFreshness({
    cache: base.cache,
    provenance: PROVENANCE,
    windowDigest: accountingWindowCacheDigest(windowCache),
    windowCache,
  });
  assert.doesNotThrow(() => assertReplaySafeAccountingCache(base.cache));

  for (const mutate of [
    cache => { delete cache.freshness.quota; },
    cache => { cache.freshness.calibration.asOf = "not-an-instant"; },
    cache => { cache.freshness.windows.digest = "not-a-digest"; },
    cache => { delete cache.freshness.schemaVersion; },
  ]) {
    const copy = structuredClone(base.cache);
    mutate(copy);
    assert.throws(
      () => assertReplaySafeAccountingCache(copy),
      error => error.code === "cache_invalid",
    );
  }

  const legacy = structuredClone(base.cache);
  delete legacy.freshness;
  assert.doesNotThrow(() => assertReplaySafeAccountingCache(legacy));

  const withoutDigest = structuredClone(legacy);
  completeAccountingFreshness({
    cache: withoutDigest,
    provenance: PROVENANCE,
  });
  assert.equal(withoutDigest.freshness, undefined);
});

test("fast-path fallback codes stay bounded across producer prefixes", () => {
  assert.equal(
    normalizeAccountingFastPathFallbackCode("accounting_window_cache_baselines_mismatch"),
    "baselines_mismatch",
  );
  assert.equal(
    normalizeAccountingFastPathFallbackCode("accounting_window_manifest_range_missing"),
    "manifest_range_missing",
  );
  assert.equal(
    normalizeAccountingFastPathFallbackCode("accounting_fast_path_basis_changed"),
    "basis_changed",
  );
  assert.equal(
    normalizeAccountingFastPathFallbackCode("private/free-form-code"),
    "fast_path_failed",
  );
});

test("fast path provenance accepts an unchanged or append-only origin set", () => {
  const current = {
    originFingerprint: "a".repeat(64),
    originSessionCount: 2,
    policyIdentity: "b".repeat(64),
  };
  assert.equal(accountingFastPathProvenanceMatches(current, { ...current }), true);
  assert.equal(accountingFastPathProvenanceMatches(current, {
    ...current, originFingerprint: "c".repeat(64),
  }), false);
  assert.equal(accountingFastPathProvenanceMatches(current, {
    ...current, policyIdentity: "d".repeat(64),
  }), false);

  const appended = {
    ...current,
    originFingerprint: "c".repeat(64),
    originSessionCount: 3,
  };
  assert.equal(accountingFastPathProvenanceMatches(current, appended, {
    originPrefixKey: current.originFingerprint,
  }), true, "a proven prefix lets a new session stay incremental");
  assert.equal(accountingFastPathProvenanceMatches(current, appended, {
    originPrefixKey: "d".repeat(64),
  }), false, "a changed prefix is a reclassification or removal, not an append");
  assert.equal(accountingFastPathProvenanceMatches(current, appended), false,
    "append eligibility requires the prefix proof");
  assert.equal(accountingFastPathProvenanceMatches({
    ...current, originSessionCount: 3,
  }, appended, { originPrefixKey: current.originFingerprint }), false,
    "the current count must grow");
  assert.equal(accountingFastPathProvenanceMatches({
    ...current, originSessionCount: undefined,
  }, appended, { originPrefixKey: current.originFingerprint }), false,
    "a legacy proof without a count cannot prove an append");

  assert.equal(accountingFastPathProvenanceMatches(null, current), false);
  assert.equal(accountingFastPathProvenanceMatches(current, null), false);
});

test("fast path refuses a window state the retained cache did not consume", async t => {  const workspace = createWorkspace({
    files: 2, events: 300, days: 30, fillerBytesPerEvent: 0,
  });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, "index.sqlite");
  await refreshLocalIndex({
    codexHome: workspace.codexHome, indexFile,
    secretFile: workspace.secretFile, workerCount: 1,
  });
  const base = await buildFull({ workspace, indexFile, atMs: T0 });
  const receipts = await createAccountingWindowReceipts({
    indexFile, hmacKey: KEY, declaredSpeedBaselines: BASELINES, now: () => T0,
  });
  const windowCache = await createAccountingWindowCache({
    indexFile, receipts, hmacKey: KEY, endMs: T0,
    declaredSpeedBaselines: BASELINES, dayAccumulators: base.dayAccumulators,
    dayAccumulatorsRevision: receipts.calculationRevision,
    now: () => T0,
  });
  completeAccountingFreshness({
    cache: base.cache,
    provenance: PROVENANCE,
    windowDigest: accountingWindowCacheDigest(windowCache),
    windowCache,
  });
  await assert.rejects(
    composeLocalAccountingFastPath({
      previousCache: base.cache,
      windowCache,
      previousWindowDigest: accountingWindowCacheDigest(windowCache),
      scan: createLocalIndexAccountingScan({ indexFile }),
      expectedGeneration: base.generation,
      endMs: T1,
      declaredSpeedBaselines: BASELINES,
      provenance: PROVENANCE,
    }),
    error => error.code === "accounting_fast_path_window_unverified",
  );
  await assert.rejects(
    composeLocalAccountingFastPath({
      previousCache: base.cache,
      windowCache,
      previousWindowDigest: "f".repeat(64),
      windowVerified: true,
      scan: createLocalIndexAccountingScan({ indexFile }),
      expectedGeneration: base.generation,
      endMs: T1,
      declaredSpeedBaselines: BASELINES,
      provenance: PROVENANCE,
    }),
    error => error.code === "accounting_fast_path_window_state_changed",
  );
});
