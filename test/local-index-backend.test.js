import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createCachedLocalUnifiedProjectionReader } from "../apps/local/server.js";
import { buildLocalCompanionSnapshot } from "../src/local-companion-data.js";
import { createLocalCollectorRefreshRunner } from "../src/local-companion-refresh.js";
import { configureLocalIndexSshPolling, createLocalIndexBackend } from "../src/local-index-backend.js";
import {
  readLocalIndexCompanionProjection,
  readLocalIndexGenerationIdentity,
  readLocalIndexProjectionValidUntil,
  readLocalIndexWorkProjection,
} from "../src/local-index-companion-source.js";
import { refreshLocalIndex } from "../src/local-index-refresh.js";
import { readLocalIndexWindowBreakdown } from "../src/local-index-window-breakdown.js";
import { appendSyntheticCodexEvents } from "../src/synthetic-codex-rollout-corpus.js";
import { createWorkspace } from "./helpers/local-index-facts.js";
import { writeInitialProtectedFixtureFile } from "./helpers/windows-owner-only-fixture.js";

const END_MS = Date.parse("2026-09-01T00:00:00.000Z");
const NOW_MS = END_MS + 3_600_000;

test("rejected SSH configuration preserves local ingestion and surfaces through the backend", async t => {
  const workspace = createWorkspace({ files: 1, events: 16 });
  t.after(() => workspace.cleanup());
  const sshPoll = configureLocalIndexSshPolling({ SystemRoot: "C:\\Windows",
    USAGE_MONITOR_CODEX_SSH_TARGETS: "synthetic," });
  const backend = createLocalIndexBackend({ indexFile: join(workspace.state, "index.sqlite"),
    secretFile: workspace.secretFile, workerCount: 1, sshPoll });
  const result = await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
  assert.equal(result.status, "ingested");
  assert.ok(result.generation.usageEvents > 0);
  assert.deepEqual(result.sshCoverage, { status: "configuration_invalid", deferred: 0,
    lastSuccessfulDiscoveryAtMs: null });
});

test("SSH discovery can finish on its own while the local backend commits and reports partial coverage", async t => {
  const workspace = createWorkspace({ files: 1, events: 16 });
  t.after(() => workspace.cleanup());
  const discovery = Promise.withResolvers();
  const sshPoll = configureLocalIndexSshPolling({ SystemRoot: "C:\\Windows",
    USAGE_MONITOR_CODEX_SSH_TARGETS: "synthetic" }, undefined, {
    now: () => NOW_MS, readerFactory: () => ({ discover: () => discovery.promise }),
  });
  t.after(() => { discovery.resolve({ status: "discovered", sources: [] }); return sshPoll.close(); });
  const backend = createLocalIndexBackend({ indexFile: join(workspace.state, "index.sqlite"),
    secretFile: workspace.secretFile, workerCount: 1, sshPoll });
  const refresh = () => backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
  const first = await refresh();
  assert.equal(first.status, "ingested");
  assert.ok(first.generation.usageEvents > 0);
  assert.equal(first.sshCoverage.status, "partial");
  discovery.resolve({ status: "discovered", sources: [] });
  const second = await refresh();
  assert.equal(second.sshCoverage.status, "no_reported_gap");
  assert.equal(second.sshCoverage.lastSuccessfulDiscoveryAtMs, NOW_MS);
});

function comparableWorkProjection(value) {
  const copy = structuredClone(value);
  for (const period of Object.values(copy.periods ?? {})) {
    for (const snapshot of Object.values(period.snapshots)) delete snapshot.metadata.observedAt;
  }
  return copy;
}

test('a future SSH fact state stays source-local while the composed local backend updates', async t => {
  const workspace = createWorkspace({ files: 1, events: 16 });
  t.after(() => workspace.cleanup());
  let reads = 0;
  const sshPoll = configureLocalIndexSshPolling({ SystemRoot: 'C:\\Windows',
    USAGE_MONITOR_CODEX_SSH_TARGETS: 'synthetic' }, undefined, {
    now: () => NOW_MS, readerFactory: options => {
      assert.equal(typeof options.projectObservations, 'function');
      return { discover: async () => ({ status: 'discovered', sources: [{ key: 'a'.repeat(64),
        stat: { device: '1', inode: '2', ctime: '3', mtime: '4', size: 100 } }] }),
      read: async () => {
        reads++;
        throw Object.assign(new TypeError('Unsupported synthetic resume state'),
          { code: 'codex_ssh_fact_version_unavailable' });
      } };
    },
  });
  t.after(() => sshPoll.close());
  const backend = createLocalIndexBackend({ indexFile: join(workspace.state, 'index.sqlite'),
    secretFile: workspace.secretFile, workerCount: 1, sshPoll });
  let result;
  for (let i = 0; i < 4; i++) result = await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
  assert.ok(reads > 0);
  assert.equal(result.status, 'ingested');
  assert.ok(result.generation.usageEvents > 0);
  assert.equal(result.sshCoverage.status, 'partial');
});

test("work-only projection preserves every period without constructing a companion report", async () => {
  const workspace = createWorkspace({ variety: true, files: 4, events: 100, days: 6, seed: 52 });
  try {
    const indexFile = join(workspace.state, "work-only.sqlite");
    const backend = createLocalIndexBackend({ indexFile, secretFile: workspace.secretFile, workerCount: 1 });
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
    const options = { indexFile, codexHome: workspace.codexHome, secretFile: workspace.secretFile,
      nowMs: NOW_MS, declaredSpeedBaselines: [] };
    const standalone = await readLocalIndexWorkProjection(options);
    const stages = [];
    const { secretFile: _secretFile, ...backendOptions } = options;
    const work = await backend.readWorkUsage({ ...backendOptions, onTiming: span => stages.push(span.stage) });
    assert.equal(work.status, "available");
    assert.deepEqual(comparableWorkProjection(work), comparableWorkProjection(standalone));
    assert.ok(stages.includes("projection_work"));
    assert.equal(stages.includes("projection_report"), false);

    // A report-only table is unavailable: work still reads its own retained
    // facts and publication proof. This would fail in the combined reader.
    const writer = new DatabaseSync(indexFile);
    try { writer.exec("ALTER TABLE cache_candidate RENAME TO unavailable_report_candidate"); }
    finally { writer.close(); }
    const independent = await backend.readWorkUsage(options);
    assert.deepEqual(comparableWorkProjection(independent), comparableWorkProjection(work));
  } finally { workspace.cleanup(); }
});

test("work-only projection refuses publication changes and propagates cancellation", async () => {
  const workspace = createWorkspace({ files: 2, events: 20, days: 2, seed: 53 });
  try {
    const indexFile = join(workspace.state, "work-fence.sqlite");
    await refreshLocalIndex({ indexFile, codexHome: workspace.codexHome,
      secretFile: workspace.secretFile, workerCount: 1 });
    const options = { indexFile, codexHome: workspace.codexHome,
      secretFile: workspace.secretFile, nowMs: NOW_MS };
    let changed = false;
    const refused = await readLocalIndexWorkProjection({ ...options, onTiming(span) {
      if (span.stage !== "work_memberships" || changed) return;
      changed = true;
      const writer = new DatabaseSync(indexFile);
      try { writer.exec("UPDATE store_state SET commit_seq=commit_seq+1 WHERE id=1"); }
      finally { writer.close(); }
    } });
    assert.equal(changed, true);
    assert.deepEqual(refused, { status: "unavailable", asOfMs: NOW_MS, errorCode: "work_usage_unavailable" });
    const controller = new AbortController();
    await assert.rejects(readLocalIndexWorkProjection({ ...options, signal: controller.signal,
      onTiming(span) { if (span.stage === "work_memberships") controller.abort(); },
    }), { name: "AbortError" });
    const beforeStart = new AbortController(); beforeStart.abort();
    await assert.rejects(readLocalIndexWorkProjection({ ...options, signal: beforeStart.signal }), { name: "AbortError" });
    for (const invalid of [{ onTiming: 1 }, { monotonicClock: 1 }]) {
      await assert.rejects(readLocalIndexWorkProjection({ ...options, ...invalid }), TypeError);
    }
    assert.equal((await readLocalIndexWorkProjection({ ...options,
      indexFile: join(workspace.state, "absent.sqlite") })).status, "missing");
    const writer = new DatabaseSync(indexFile);
    try { writer.exec("INSERT INTO rollup_context_start(start_tokens) VALUES (123456789)"); }
    finally { writer.close(); }
    const companion = await readLocalIndexCompanionProjection(options);
    assert.equal(companion.status, "unavailable");
    assert.equal(companion.errorCode, "local_index_rollup_basis_stale");
    assert.equal((await readLocalIndexWorkProjection(options)).status, "unavailable");
  } finally { workspace.cleanup(); }
});

test("companion figures and publication descriptor share the same read snapshot", async () => {
  const workspace = createWorkspace({ files: 2, events: 20, days: 2, seed: 54 });
  try {
    const indexFile = join(workspace.state, "descriptor-fence.sqlite");
    await refreshLocalIndex({ indexFile, codexHome: workspace.codexHome,
      secretFile: workspace.secretFile, workerCount: 1 });
    const options = { indexFile, nowMs: NOW_MS };
    const initial = await readLocalIndexCompanionProjection(options);
    let changed = false;
    const result = await readLocalIndexCompanionProjection({ ...options, onTiming(span) {
      if (span.stage !== "projection_report" || changed) return;
      changed = true;
      const writer = new DatabaseSync(indexFile);
      try { writer.exec("UPDATE store_state SET commit_seq=commit_seq+1, calculation_revision=calculation_revision+1 WHERE id=1"); }
      finally { writer.close(); }
    } });
    assert.equal(changed, true);
    assert.deepEqual(result.generation, initial.generation,
      "a publication immediately after the report cannot replace its descriptor metadata");
    const later = await readLocalIndexCompanionProjection(options);
    assert.equal(later.generation.calculationRevision, initial.generation.calculationRevision + 1);
    assert.equal(later.generation.id, initial.generation.id + 1);
  } finally { workspace.cleanup(); }
});

const COLLECTED_INDEXING = Object.freeze({
  mode: "recent_7d",
  status: "recent_7d_complete",
  phase: "complete",
  boundedBy: "modified_at_and_collection_start",
  filesDiscovered: 1,
  filesSelected: 1,
  filesProcessed: 1,
  recordsWritten: 1,
  coveredAt: { startAt: "2026-08-25T00:00:00.000Z", endAt: "2026-09-01T00:00:00.000Z" },
});

// The collector's own pass is out of scope here; this stands in for it so the
// runner's unified-index and accounting steps are the ones under test.
function collector(recordsWritten) {
  return async () => ({
    rolloutRecordsWritten: recordsWritten(),
    filesDiscovered: 1,
    refresh: { attempted: false, recordWritten: false, errorCode: null },
    indexing: COLLECTED_INDEXING,
  });
}

function compose(workspace, backend, { written }) {
  const indexFile = backend.indexFile;
  const stateFile = join(workspace.state, "collector.sqlite");
  const runner = createLocalCollectorRefreshRunner({
    codexHome: workspace.codexHome,
    stateFile,
    accountingSourceMode: "unified",
    unifiedIndexFile: indexFile,
    unifiedIndexSecretFile: workspace.secretFile,
    selectAccountObservationSecret: () => ({ loadAccountObservationSecret: null }),
    runCollector: collector(written),
    refreshUnifiedIndex: backend.refreshUnifiedIndex,
    refreshAccounting: backend.refreshAccounting,
    clock: () => NOW_MS,
  });
  const snapshot = async () => {
    const root = mkdtempSync(join(tmpdir(), "backend-snapshot-"));
    try {
      return await buildLocalCompanionSnapshot({
        root,
        collectorStateFile: stateFile,
        accountingSourceMode: "unified",
        unifiedIndexFile: indexFile,
        unifiedProjectionReader: (options, controls) => backend.projectionReader.reader(options, controls),
        now: () => NOW_MS,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  return { runner, snapshot, stateFile };
}

test("the runner publishes the v2 generation and the snapshot reads the cache built for it", async () => {
  const workspace = createWorkspace({ variety: true, files: 20, events: 600, days: 6, seed: 41 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    const backend = createLocalIndexBackend({
      indexFile, secretFile: workspace.secretFile, workerCount: 1, now: () => NOW_MS,
    });
    let written = 1;
    const { runner, snapshot } = compose(workspace, backend, { written: () => written });

    const first = await runner();
    assert.equal(first.unifiedIndex.status, "ingested");
    assert.equal(first.unifiedIndex.unchanged, false);
    assert.ok(first.unifiedIndex.generation.id >= 1);
    assert.ok(first.unifiedIndex.totalUsageEvents > 0);
    assert.equal(first.accounting.sourceMode, "unified");
    assert.equal(first.accounting.refreshStatus, "rebuilt");

    const before = await snapshot();
    assert.equal(before.overview.accounting.generation, String(first.unifiedIndex.generation.id));
    assert.equal(
      before.overview.accounting.generationFingerprint, first.unifiedIndex.generation.fingerprint,
    );

    // Nothing was collected and nothing grew, so the index publication is
    // unchanged. The synthetic corpus has no origin evidence, so the runner
    // must not claim calculation reuse even though the index did not move.
    written = 0;
    const idle = await runner();
    assert.equal(idle.unifiedIndex.unchanged, true);
    assert.equal(idle.unifiedIndex.generation.id, first.unifiedIndex.generation.id);
    assert.equal(idle.accounting.refreshStatus, "rebuilt");

    // New events advance the publication; the cache follows it.
    appendSyntheticCodexEvents(workspace.receipt.sources.slice(0, 2), {
      seed: 9, events: 4, fillerBytesPerEvent: 100, atMs: Date.parse("2026-09-01T00:30:00Z"),
    });
    written = 1;
    const grown = await runner();
    assert.ok(grown.unifiedIndex.generation.id > first.unifiedIndex.generation.id);
    assert.equal(grown.accounting.refreshStatus, "rebuilt");
    const after = await snapshot();
    assert.equal(after.overview.accounting.generation, String(grown.unifiedIndex.generation.id));
    assert.ok(
      after.overview.accounting.periods.length === before.overview.accounting.periods.length,
    );
  } finally {
    workspace.cleanup();
  }
});

test("a refresh that deferred under log pressure is not a publication", async () => {
  const workspace = createWorkspace({ files: 6, events: 120, days: 4, seed: 42 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    const backend = createLocalIndexBackend({
      indexFile,
      secretFile: workspace.secretFile,
      workerCount: 1,
      refresh: async () => ({ status: "deferred", deferred: { reason: "wal_limit" } }),
    });
    const { runner } = compose(workspace, backend, { written: () => 1 });
    const result = await runner();
    assert.equal(result.unifiedIndex.status, "failed");
    assert.equal(result.unifiedIndex.errorCode, "local_unified_index_publication_busy");
    assert.notEqual(result.accounting?.refreshStatus, "rebuilt");
  } finally {
    workspace.cleanup();
  }
});

test('the backend drains a shared model and parent-proof repair queue and rejects stalls', async t => {
  const workspace = createWorkspace({ files: 1, events: 16 });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, 'repair.sqlite');
  const reasons = ['model_attribution_recovery', 'parent_replay_proof_recovery'];
  let calls = 0;
  const backend = createLocalIndexBackend({ indexFile, secretFile: workspace.secretFile, workerCount: 1,
    refresh: async options => {
      const result = await refreshLocalIndex(options);
      const pass = calls++;
      return pass < reasons.length ? { ...result, status: 'deferred',
        deferred: { reason: reasons[pass], pendingSources: reasons.length - pass } } : result;
    } });
  assert.equal((await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome })).status, 'ingested');
  assert.equal(calls, 3);
  const stalled = createLocalIndexBackend({ indexFile, refresh: async () => ({ status: 'deferred',
    deferred: { reason: 'parent_replay_proof_recovery', pendingSources: 1 } }) });
  await assert.rejects(stalled.refreshUnifiedIndex({ codexHome: workspace.codexHome }),
    { code: 'local_unified_index_model_recovery_stalled' });
});

test("ordinals are seeded from the previous index only while the store is empty", async () => {
  const workspace = createWorkspace({ files: 8, events: 200, days: 4, seed: 43 });
  try {
    // The previous index is read only through its ordinal map, injected below.
    const legacy = join(workspace.state, "legacy.sqlite");
    writeFileSync(legacy, "");
    // An existing installation's identity is required for ordinal carry.
    writeInitialProtectedFixtureFile(workspace.secretFile, Buffer.alloc(32, 43));
    const legacyOrdinals = new Map([["ab".repeat(32), 7]]);
    const readOrdinalMap = () => ({ ordinalSeed: legacyOrdinals });
    const indexFile = join(workspace.state, "v2.sqlite");
    const seeds = [];
    const backend = createLocalIndexBackend({
      indexFile,
      secretFile: workspace.secretFile,
      legacyIndexFile: legacy,
      workerCount: 1,
      readOrdinalMap,
      refresh: async (options) => {
        seeds.push(options.ordinalSeed);
        return refreshLocalIndex(options);
      },
    });
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
    assert.equal(seeds[0], legacyOrdinals, "first pass carries the map");
    assert.equal(seeds[1], null, "a store with sources is never reseeded");

    // An unreadable previous index must not silently mint fresh ordinals.
    const failing = createLocalIndexBackend({
      indexFile: join(workspace.state, "other.sqlite"),
      secretFile: workspace.secretFile,
      legacyIndexFile: legacy,
      workerCount: 1,
      readOrdinalMap: () => { throw new Error("unreadable"); },
    });
    await assert.rejects(
      failing.refreshUnifiedIndex({ codexHome: workspace.codexHome }),
      (error) => error.code === "local_unified_index_legacy_ordinals_unavailable",
    );
  } finally {
    workspace.cleanup();
  }
});

test("the projection reader callbacks plug into the cached reader and honour the publication", async () => {
  const workspace = createWorkspace({ files: 10, events: 300, days: 5, seed: 44 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    const backend = createLocalIndexBackend({
      indexFile, secretFile: workspace.secretFile, workerCount: 1, now: () => NOW_MS,
    });
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });

    const identity = readLocalIndexGenerationIdentity({ indexFile });
    const projection = await readLocalIndexCompanionProjection({ indexFile, nowMs: NOW_MS });
    const database = new DatabaseSync(indexFile, { readOnly: true });
    let calculationRevision;
    try {
      calculationRevision = Number(database.prepare(
        "SELECT calculation_revision FROM store_state WHERE id=1",
      ).get().calculation_revision);
    } finally {
      database.close();
    }
    assert.deepEqual(identity, {
      id: projection.generation.id, fingerprint: projection.generation.fingerprint,
      calculationRevision,
    });
    assert.equal(readLocalIndexGenerationIdentity({ indexFile: join(workspace.state, "none") }), null);

    // A different publication, or none at all, is never reusable.
    assert.equal(
      readLocalIndexProjectionValidUntil({
        indexFile, generationFingerprint: `generation-v2-${"0".repeat(64)}`, nowMs: NOW_MS,
      }),
      NOW_MS,
    );
    const validUntil = readLocalIndexProjectionValidUntil({
      indexFile, generationFingerprint: identity.fingerprint, nowMs: NOW_MS,
    });
    assert.ok(validUntil > NOW_MS);

    const cached = createCachedLocalUnifiedProjectionReader(backend.projectionReader);
    try {
      const options = {
        mode: "full", indexFile, nowMs: NOW_MS,
      };
      const first = await cached(options);
      assert.equal(first.status, "available");
      assert.equal(first.generation.fingerprint, identity.fingerprint);
      const second = await cached(options);
      assert.deepEqual(second.generation, first.generation);
    } finally {
      await cached.close();
    }
  } finally {
    workspace.cleanup();
  }
});

test("a projection stays exact until the instant the validity bound names", async () => {
  const workspace = createWorkspace({ variety: true, files: 16, events: 500, days: 6, seed: 45 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    await refreshLocalIndex({
      codexHome: workspace.codexHome, indexFile, secretFile: workspace.secretFile, workerCount: 1,
    });
    // Place the clock just inside the corpus so periods and the future cutoff
    // both have rows near their boundaries.
    const nowMs = END_MS - 30 * 3_600_000;
    const read = (at) => readLocalIndexCompanionProjection({ indexFile, nowMs: at });
    const { fingerprint } = readLocalIndexGenerationIdentity({ indexFile });
    const base = await read(nowMs);
    const until = readLocalIndexProjectionValidUntil({
      indexFile, generationFingerprint: fingerprint, nowMs,
    });
    assert.ok(until > nowMs && Number.isFinite(until), "the corpus has a pending boundary");

    const comparable = (projection) => ({
      usageEvents: projection.usageEvents,
      quotaObservations: projection.quotaObservations,
      usage: projection.usage,
      timeline: projection.timeline,
    });
    const inside = await read(until - 1);
    assert.deepEqual(comparable(inside), comparable(base));
    const outside = await read(until);
    assert.notDeepEqual(comparable(outside), comparable(base));
  } finally {
    workspace.cleanup();
  }
});

test("the window breakdown answers the store's ranges and refuses an invalid one", async () => {
  const workspace = createWorkspace({ variety: true, files: 20, events: 700, days: 7, seed: 46 });
  try {
    const v2File = join(workspace.state, "v2.sqlite");
    await refreshLocalIndex({
      codexHome: workspace.codexHome, indexFile: v2File, secretFile: workspace.secretFile,
      workerCount: 1,
    });
    const day = 24 * 3_600_000;
    for (const [fromMs, toMs] of [
      [END_MS - 3 * day, END_MS - day],
      [END_MS - 10 * day, END_MS + day],
      [END_MS - 2 * day - 17, END_MS - 2 * day + 4_001],
    ]) {
      const actual = await readLocalIndexWindowBreakdown({ indexFile: v2File, fromMs, toMs });
      assert.equal(actual.status, "available");
    }
    const whole = await readLocalIndexWindowBreakdown({
      indexFile: v2File, fromMs: END_MS - 10 * day, toMs: END_MS + day,
    });
    assert.ok(whole.events > 0 && whole.byModel.length > 0, "the corpus has priced events");

    await assert.rejects(
      readLocalIndexWindowBreakdown({ indexFile: v2File, fromMs: 5, toMs: 5 }),
      (error) => error.code === "window_range_invalid",
    );
    const missing = await readLocalIndexWindowBreakdown({
      indexFile: join(workspace.state, "missing.sqlite"), fromMs: 1, toMs: 2,
    });
    assert.equal(missing.status, "unavailable");
  } finally {
    workspace.cleanup();
  }
});

test("refresh progress is counts only and monotone", async () => {
  const workspace = createWorkspace({ files: 12, events: 240, days: 4, seed: 47 });
  try {
    const reports = [];
    const backend = createLocalIndexBackend({
      indexFile: join(workspace.state, "v2.sqlite"), secretFile: workspace.secretFile,
      workerCount: 1,
    });
    await backend.refreshUnifiedIndex({
      codexHome: workspace.codexHome,
      onProgress: (value) => { reports.push(value); },
    });
    assert.ok(reports.length >= 1);
    let scanned = 0;
    let events = 0;
    for (const report of reports) {
      assert.deepEqual(Object.keys(report).sort(), ["sources", "sourcesScanned", "usageEvents"]);
      assert.ok(report.sourcesScanned <= report.sources);
      assert.ok(report.sourcesScanned >= scanned && report.usageEvents >= events);
      scanned = report.sourcesScanned;
      events = report.usageEvents;
    }
    // A consumer that throws never fails the refresh.
    const again = await backend.refreshUnifiedIndex({
      codexHome: workspace.codexHome,
      onProgress: () => { throw new Error("consumer failure"); },
    });
    assert.equal(again.status, "ingested");
  } finally {
    workspace.cleanup();
  }
});

test("a missing or stale-stamped store gets the cold refresh deadline", async () => {
  const workspace = createWorkspace({ files: 6, events: 90, days: 3, seed: 48 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    const backend = createLocalIndexBackend({
      indexFile, secretFile: workspace.secretFile, workerCount: 1,
    });
    const timeouts = { existingTimeoutMs: 300_000, freshTimeoutMs: 14_400_000 };
    assert.equal(backend.refreshTimeoutMs(timeouts), 14_400_000);
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });
    assert.equal(backend.refreshTimeoutMs(timeouts), 300_000);

    const database = new DatabaseSync(indexFile);
    try {
      database.exec("UPDATE source SET parser_version = 'older-stamp' WHERE rowid = (SELECT MIN(rowid) FROM source)");
    } finally {
      database.close();
    }
    assert.equal(backend.refreshTimeoutMs(timeouts), 14_400_000);
  } finally {
    workspace.cleanup();
  }
});

test("the local index backend exposes no contribution reader or publication bridge", () => {
  const workspace = createWorkspace({ files: 1, events: 2, days: 1, seed: 49 });
  try {
    const backend = createLocalIndexBackend({ indexFile: join(workspace.state, "v2.sqlite"), secretFile: workspace.secretFile, workerCount: 1 });
    assert.equal(Object.hasOwn(backend, "contribution"), false);
  } finally { workspace.cleanup(); }
});

test("the audit is read-only, content-free and sees a derived table that drifted", async () => {
  const workspace = createWorkspace({ variety: true, files: 8, events: 240, days: 4, seed: 50 });
  try {
    const indexFile = join(workspace.state, "v2.sqlite");
    const backend = createLocalIndexBackend({
      indexFile, secretFile: workspace.secretFile, workerCount: 1,
    });
    assert.deepEqual(backend.audit(), { status: "unavailable", consistent: false });
    await backend.refreshUnifiedIndex({ codexHome: workspace.codexHome });

    const clean = backend.audit();
    assert.equal(clean.status, "audited");
    assert.equal(clean.consistent, true);
    assert.deepEqual([clean.rollup, clean.work, clean.workload, clean.pairing], [0, 0, 0, 0]);
    assert.deepEqual(Object.keys(clean).sort(), [
      "commitSeq", "consistent", "pairing", "projections", "rollup", "status", "work", "workload",
    ]);
    assert.deepEqual(
      Object.fromEntries(Object.entries(clean.projections)
        .map(([name, value]) => [name, value.status])),
      { work_rollup: "ready", workload_bucket: "ready" },
    );

    const database = new DatabaseSync(indexFile);
    try {
      database.exec("UPDATE usage_rollup SET events = events + 1");
    } finally {
      database.close();
    }
    const drifted = backend.audit();
    assert.equal(drifted.consistent, false);
    assert.ok(drifted.rollup > 0);
    assert.equal(drifted.commitSeq, clean.commitSeq, "the audit does not commit");
  } finally {
    workspace.cleanup();
  }
});
