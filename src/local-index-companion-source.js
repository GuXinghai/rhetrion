import { createHash } from "node:crypto";
import { createLocalRefreshTimer } from "./local-refresh-timing.js";
import { lstatSync } from "node:fs";

import {
  localIndexToolProvenanceComplete,
  readLocalIndexCoverage,
  readLocalIndexReport,
  readLocalIndexReportMetadata,
  readLocalIndexReportValidUntil,
} from "./local-index-report.js";
import {
  LOCAL_INDEX_PARSER_VERSION,
  openLocalIndexStore,
  readCalculationRevision,
  readCommitSeq,
  readLocalIndexUserVersion,
  withReadSnapshot,
} from "./local-index-store.js";
import { readLocalIndexWorkUsage } from "./local-index-work-usage.js";
import { rollupBasisCurrent } from "./local-index-rollup.js";
import { LOCAL_UNIFIED_INDEX_PARSER_VERSION } from "./codex-usage-vocabulary.js";

// The companion's unified projection, read from the v2 local index store.
//
// It returns the envelope `readLocalUnifiedCompanionProjection` returns for the
// previous index, so the snapshot builder consumes it unchanged. What differs
// is the proof of publication: there is no staged generation to attest, so the
// generation descriptor is derived from one read snapshot of the store and its
// `id` is that snapshot's `commit_seq`, which only moves forward.

const PROJECTION_MODES = new Set(["full", "deferred"]);
const QUARANTINED_BLOCK_REASON = "codex_rollout_sources_quarantined";
const TOOL_BLOCK_REASON = "tool_provenance_incomplete";
const SCAN_BLOCK_REASON = "local_index_source_scan_pending";

function unavailable(status, errorCode = null) {
  return {
    status,
    errorCode,
    generatedAt: null,
    indexStatus: null,
    generation: null,
    coveredAt: { startAt: null, endAt: null },
    usageEvents: 0,
    quotaObservations: 0,
    sourceCount: 0,
    sourceBytes: 0,
    discoveredSourceCount: 0,
    discoveredSourceBytes: 0,
    indexedSourceCount: 0,
    indexedSourceBytes: 0,
    skippedSourceCount: 0,
    skippedSourceBytes: 0,
    skippedThreadCount: 0,
    responseUnverifiedPrefixTurns: null,
    cumulativePrefixUnattributed: null,
    parentReplayProofUnavailableSources: null,
    rolloutIssueCounts: {},
    indexBytes: 0,
    latestExportableRecordAt: null,
    tools: { total: 0, counts: {} },
    toolCoverageStatus: "unavailable",
    toolCoverageBlockReason: null,
    usage: [],
    cacheSwitchImpact: null,
    cacheContinuityImpact: null,
    timeline: null,
  };
}

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function issueCounts(database) {
  const counts = {};
  for (const row of database.prepare(`
    SELECT quarantine_code AS code, COUNT(*) AS source_count,
           COALESCE(SUM(size_bytes), 0) AS source_bytes,
           COUNT(DISTINCT session_id) AS thread_count
    FROM source WHERE quarantine_code IS NOT NULL
    GROUP BY quarantine_code ORDER BY quarantine_code`).iterate()) {
    counts[row.code] = Object.freeze({
      threadCount: Number(row.thread_count),
      sourceCount: Number(row.source_count),
      sourceBytes: Number(row.source_bytes),
    });
  }
  return Object.freeze(counts);
}

// The identity of one publication: only values that are functions of the
// committed snapshot alone. The report clock changes the usage count (events
// past the future cutoff), and two readers at different clocks must still
// agree on the generation, so no clock-dependent count is part of it.
function generationIdentity(database, commitSeq, coverage, toolsComplete) {
  const skipped = coverage.skippedSourceCount > 0;
  const pending = coverage.pendingLocalSourceCount > 0;
  const status = skipped || pending || !toolsComplete ? "partial" : "complete";
  const blockReason = skipped
    ? QUARANTINED_BLOCK_REASON
    : pending ? SCAN_BLOCK_REASON : toolsComplete ? null : TOOL_BLOCK_REASON;
  const material = [
    commitSeq, LOCAL_INDEX_PARSER_VERSION, readLocalIndexUserVersion(database),
    coverage.discoveredSourceCount, coverage.indexedSourceCount, coverage.skippedSourceCount,
    status, blockReason ?? "",
  ].join("\u001f");
  return {
    status,
    blockReason,
    fingerprint: `generation-v2-${createHash("sha256").update(material, "utf8").digest("hex")}`,
  };
}

/** The publication descriptor for one read snapshot of the store. */
export function describeLocalIndexGeneration(database, report, commitSeq) {
  if (!Number.isSafeInteger(commitSeq) || commitSeq < 1) return null;
  const toolsComplete = report.toolCoverageStatus === "complete";
  const scannedLocalSources = !(report.pendingLocalSourceCount > 0);
  const { status, blockReason, fingerprint } = generationIdentity(database, commitSeq, report, toolsComplete);
  const committedAtMs = Number(database.prepare(
    "SELECT MAX(committed_at_ms) AS at FROM commit_log WHERE seq <= ?",
  ).get(commitSeq)?.at ?? 0);
  return {
    id: commitSeq,
    calculationRevision: readCalculationRevision(database),
    fingerprint,
    status,
    blockReason,
    schemaVersion: String(readLocalIndexUserVersion(database)),
    parserVersion: LOCAL_INDEX_PARSER_VERSION,
    contractVersion: null,
    startedAtMs: committedAtMs,
    completedAtMs: committedAtMs,
    discoveredSourceCount: report.discoveredSourceCount,
    discoveredSourceBytes: report.discoveredSourceBytes,
    indexedSourceCount: report.indexedSourceCount,
    indexedSourceBytes: report.indexedSourceBytes,
    skippedSourceCount: report.skippedSourceCount,
    skippedSourceBytes: report.skippedSourceBytes,
    skippedThreadCount: report.skippedThreadCount,
    issueCounts: issueCounts(database),
    usageEvents: report.usageEvents,
    quotaOccurrences: null,
    coveredStartMs: report.coveredAt.startAt === null ? null : Date.parse(report.coveredAt.startAt),
    coveredEndMs: report.coveredAt.endAt === null ? null : Date.parse(report.coveredAt.endAt),
    // The store records every one of these as a fact of its own commit; there
    // is no separate publication step that could leave them unattested.
    discoveryComplete: true,
    diagnosticsComplete: true,
    usageProvenanceComplete: scannedLocalSources,
    sourceOrderComplete: true,
    quotaProvenanceComplete: scannedLocalSources,
    toolFacts: report.tools.total,
    toolFactFingerprint: null,
    toolProvenanceComplete: toolsComplete,
  };
}

/**
 * The identity (`{ id, fingerprint }`) of the store's current publication,
 * without building the report. It is the same value the projection's
 * generation carries, from a handful of catalog aggregates; `null` when the
 * store is absent, unreadable, or has never committed.
 */
export function readLocalIndexGenerationIdentity({ indexFile } = {}) {
  if (typeof indexFile !== "string" || indexFile.length < 1) {
    throw new TypeError("indexFile must be a non-empty string");
  }
  let database;
  try {
    const metadata = lstatSync(indexFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    database = openLocalIndexStore(indexFile, { readOnly: true });
  } catch {
    return null;
  }
  try {
    return withReadSnapshot(database, ({ commitSeq }) => {
      if (!Number.isSafeInteger(commitSeq) || commitSeq < 1) return null;
      const identity = generationIdentity(
        database, commitSeq, readLocalIndexCoverage(database), localIndexToolProvenanceComplete(database),
      );
      return { id: commitSeq, fingerprint: identity.fingerprint, calculationRevision: readCalculationRevision(database) };
    });
  } catch {
    return null;
  } finally {
    database.close();
  }
}

/** The complete publication descriptor without a discarded presentation report. */
export function readLocalIndexGenerationDescriptor({
  indexFile, nowMs = Date.now(), signal = null,
} = {}) {
  if (typeof indexFile !== "string" || indexFile.length < 1) {
    throw new TypeError("indexFile must be a non-empty string");
  }
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite epoch timestamp");
  signal?.throwIfAborted();
  let database;
  try {
    const metadata = lstatSync(indexFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    database = openLocalIndexStore(indexFile, { readOnly: true });
  } catch {
    signal?.throwIfAborted();
    return null;
  }
  try {
    const generation = withReadSnapshot(database, ({ commitSeq }) => {
      signal?.throwIfAborted();
      if (!Number.isSafeInteger(commitSeq) || commitSeq < 1) return null;
      const report = readLocalIndexReportMetadata(database, { nowMs });
      signal?.throwIfAborted();
      return describeLocalIndexGeneration(database, report, commitSeq);
    });
    signal?.throwIfAborted();
    return generation;
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    database.close();
  }
}

/**
 * The publication proof a local snapshot consumer fences a pass with, over an
 * open connection: the publication fingerprint plus the connection-level
 * change counters that detect another writer committing mid-pass. Throws
 * `local_unified_index_unavailable` when the store has never committed.
 */
export function readLocalIndexPublication(database) {
  const identity = withReadSnapshot(database, ({ commitSeq }) => {
    if (!Number.isSafeInteger(commitSeq) || commitSeq < 1) return null;
    return generationIdentity(
      database, commitSeq, readLocalIndexCoverage(database), localIndexToolProvenanceComplete(database),
    );
  });
  if (identity === null) {
    const error = new Error("local_unified_index_unavailable");
    error.code = "local_unified_index_unavailable";
    throw error;
  }
  return Object.freeze({
    fingerprint: identity.fingerprint,
    // The hosted contract names the extractor, not the local storage format.
    // The compound v2 store stamp remains in the publication fingerprint.
    parserVersion: LOCAL_UNIFIED_INDEX_PARSER_VERSION,
    dataVersion: database.prepare("PRAGMA data_version").get().data_version,
    changes: database.prepare("SELECT total_changes() AS count").get().count,
  });
}

/**
 * How long a projection read at `nowMs` for `generationFingerprint` stays
 * exact. Anything unproven (a different publication, an unreadable store)
 * answers `nowMs`: not reusable, so the caller reads in full.
 */
export function readLocalIndexProjectionValidUntil({
  indexFile, generationFingerprint, nowMs,
} = {}) {
  let database;
  try {
    const metadata = lstatSync(indexFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return nowMs;
    database = openLocalIndexStore(indexFile, { readOnly: true });
  } catch {
    return nowMs;
  }
  try {
    return withReadSnapshot(database, ({ commitSeq }) => {
      const identity = generationIdentity(
        database, commitSeq, readLocalIndexCoverage(database), localIndexToolProvenanceComplete(database),
      );
      if (commitSeq < 1 || identity.fingerprint !== generationFingerprint) return nowMs;
      return readLocalIndexReportValidUntil(database, { nowMs });
    });
  } catch {
    return nowMs;
  } finally {
    database.close();
  }
}

/** Work-only read; the publication fence does not require a companion report. */
export async function readLocalIndexWorkProjection({
  indexFile, codexHome, secretFile = null, nowMs = Date.now(),
  declaredSpeedBaselines = [], signal = null, onTiming = null,
  monotonicClock = undefined,
} = {}) {
  if (typeof indexFile !== "string" || indexFile.length < 1
      || typeof codexHome !== "string" || !Number.isFinite(nowMs)) {
    throw new TypeError("work projection options are invalid");
  }
  signal?.throwIfAborted();
  const unavailableWork = (status = "unavailable", errorCode = "work_usage_unavailable") => ({
    status, asOfMs: nowMs, errorCode,
  });
  const timing = createLocalRefreshTimer({ onTiming, clock: monotonicClock });
  let database;
  try {
    const metadata = lstatSync(indexFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return unavailableWork();
    database = openLocalIndexStore(indexFile, { readOnly: true });
  } catch (error) {
    return unavailableWork(error?.code === "ENOENT" ? "missing" : "unavailable");
  }
  try {
    // Capture before any asynchronous metadata access. A source transaction
    // during any part of the read invalidates the entire work result, just as
    // the former combined report/work reader did. No completed result cache.
    const before = readCommitSeq(database);
    if (before < 1) return unavailableWork("missing");
    // The combined reader admitted the pricing basis through its report.
    // Work's raw-event fallback still groups with stored context classes, so
    // it cannot authorize a stale pricing basis by itself.
    if (!rollupBasisCurrent(database)) return unavailableWork();
    const result = await timing.measure("projection_work", () => readLocalIndexWorkUsage({
      database, indexFile, codexHome, secretFile, nowMs, signal,
      declaredSpeedBaselines, onTiming, monotonicClock,
    }));
    signal?.throwIfAborted();
    if (readCommitSeq(database) !== before) return unavailableWork();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    return unavailableWork("unavailable", error?.code === "work_usage_capacity_exceeded"
      ? error.code : "work_usage_unavailable");
  } finally {
    database.close();
  }
}

/** Read companion figures and their publication from one read snapshot. */
export async function readLocalIndexCompanionProjection({
  indexFile,
  nowMs = Date.now(),
  declaredSpeedBaselines = [],
  mode = "full",
  signal = null,
  onTiming = null, monotonicClock = undefined,
} = {}) {
  const timing = createLocalRefreshTimer({ onTiming, clock: monotonicClock });
  signal?.throwIfAborted();
  if (typeof indexFile !== "string" || indexFile.length < 1) {
    throw new TypeError("indexFile must be a non-empty string");
  }
  if (!Number.isFinite(nowMs)) throw new TypeError("nowMs must be a finite epoch timestamp");
  if (!PROJECTION_MODES.has(mode)) throw new TypeError("mode must be full or deferred");
  if (mode === "deferred") return unavailable("deferred", "local_unified_index_deferred");
  const baselines = Array.isArray(declaredSpeedBaselines) ? declaredSpeedBaselines : [];

  let size;
  try {
    const metadata = lstatSync(indexFile);
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      return unavailable("unavailable", "local_unified_index_unavailable");
    }
    size = metadata.size;
  } catch (error) {
    if (error?.code === "ENOENT") return unavailable("missing");
    return unavailable("unavailable", "local_unified_index_unavailable");
  }

  let database;
  try {
    database = openLocalIndexStore(indexFile, { readOnly: true });
  } catch (error) {
    return unavailable("unavailable", error?.code ?? "local_unified_index_unavailable");
  }
  try {
    return readSnapshot({ database, nowMs, baselines, signal, size, timing });
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code?.startsWith("local_unified_index_") || error?.code?.startsWith("local_index_")) {
      return unavailable("unavailable", error.code);
    }
    throw fixedError("local_unified_index_unavailable");
  } finally {
    database.close();
  }
}

function readSnapshot({ database, nowMs, baselines, signal, size, timing }) {
  const { report, generation } = timing.measureSync("projection_report", () => withReadSnapshot(database, ({ commitSeq }) => {
    const report = readLocalIndexReport(database, { nowMs, declaredSpeedBaselines: baselines });
    return { report, generation: describeLocalIndexGeneration(database, report, commitSeq) };
  }));
  signal?.throwIfAborted();
  if (generation === null) return unavailable("missing");
  const { commitSeq, buildInProgress, expandedBuckets, pendingLocalSourceCount, readWallMs, ...projection } = report;
  void commitSeq; void expandedBuckets; void pendingLocalSourceCount;
  return {
    ...projection,
    generatedAt: generation.completedAtMs === 0 ? null : new Date(generation.completedAtMs).toISOString(),
    indexStatus: generation.status,
    generation,
    rolloutIssueCounts: generation.issueCounts ?? {},
    indexBytes: size,
    buildInProgress,
    readWallMs,
  };
}
