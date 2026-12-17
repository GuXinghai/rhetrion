import { randomInt, randomUUID } from "node:crypto";
import { DEFAULT_UNKNOWN_SPEED_POLICY, validateUnknownSpeedPolicy, unknownSpeedCalculationIdentity } from "./unknown-speed-policy.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createLocalRefreshTimer, createLocalRefreshTimingRecorder, reportLocalRefreshReuseDiagnostic } from "./local-refresh-timing.js";
export { createLocalRefreshTimer };
import {
  createResetEventClassifier,
  isValidQuotaWindowDuration,
} from "@app-usagemonitor/quota-analysis";
import { selectProductionAccountObservationSecret } from "./account-observation-production.js";
import { runCollectorOnce } from "./passive-collector.js";
import { createLocalIndexAccountingReuse } from "./local-index-accounting-reuse.js";
import { createLocalIndexAccountingScan, projectLocalIndexAccountingTime, projectLocalIndexWeeklyApiIntervals } from "./local-index-accounting-cache.js";
import { refreshAccountingWindowShadow } from "./local-accounting-window-refresh.js";
import {
  LOCAL_ACCOUNTING_FRESHNESS_VERSION,
  accountingFastPathProvenanceMatches,
  accountingProvenanceFromProof,
  composeLocalAccountingFastPath,
  completeAccountingFreshness,
  normalizeAccountingFastPathFallbackCode,
} from "./local-accounting-fast-path.js";
import { writeLocalCollectorAccountingCache } from "./local-collector-state.js";
import { EXPORT_RESOURCE_FAILURE_CODES } from "./export/index.js";
import { CODEX_LOG_SOURCE_FAILURE_CODES } from "./providers/codex/logs.js";
import {
  ACCOUNTING_CALIBRATION_DEFAULT_HOURS,
  accountingCalibrationDue,
  normalizeAccountingCalibrationIntervalHours,
} from "./local-accounting-calibration-policy.js";
import {
  REPLAY_SAFE_ACCOUNTING_SCHEMA_VERSION,
  readReplaySafeAccountingCache,
} from "./replay-safe-accounting-cache.js";

const PUBLIC_REFRESH_ERROR_CODES = new Set([
  "app_server_unavailable",
  "authentication_failure",
  "malformed_output",
  "quota_publication_failed",
  "request_failed",
  "request_timeout",
  "temporary_disconnect",
]);
const EARLY_HEADLINE_RECENT_RUN_BYTES = 128 * 1024 * 1024;
// The first pass exists to make the dashboard useful quickly on machines with
// a large Codex history. Keep one individual rollout bounded as well as the
// whole pass: otherwise a single multi-gigabyte rollout can consume the entire
// headline budget before the UI receives either a result or a useful progress
// update. The collector is quota-only; rollout ingestion belongs to the local index.
const EARLY_HEADLINE_RECENT_TAIL_BYTES = 4 * 1024 * 1024;
const EARLY_HEADLINE_RECENT_PRELUDE_BYTES = 512 * 1024;
const EARLY_HEADLINE_BUFFERED_LINE_BYTES = 1024 * 1024;
// After an accounting rebuild misses its memory budget the FULL rebuild is
// backed off for this long. The refresh endpoint is driven by an external
// ~5-minute scheduler, and without a backoff every tick re-ran the same doomed
// pass — the live incident looped that way for five hours, blanking the
// dashboard on each miss. During the backoff the cheap recent collector pass
// and quota refresh still run and the retained accounting cache is served, so
// the surface stays populated instead of flip-flopping; a successful rebuild
// clears the backoff immediately.
const ACCOUNTING_REBUILD_BUDGET_BACKOFF_MS = 30 * 60 * 1_000;
// A due calibration refit or a basis change is a real rebuild, but a transient
// failure must not be retried on every scheduler tick. A due refit keeps the
// last-good cache visible; a basis change stays unavailable until a successful
// rebuild.
const ACCOUNTING_REBUILD_FAILURE_BACKOFF_MS = 5 * 60 * 1_000;
// Standing owner rule (2026-08-08, after five rounds of cap-shuffling): NEVER
// introduce or retain small data-window caps — a history limit is either
// absent or extreme (365+ days), never convenience-sized. 31 and 93 were both
// wrong. This window now bounds only the periods/timeline scan; the
// calibration corpus itself is sourced from the unified index (no time bound
// at all) whenever that index is present.
const ACCOUNTING_SCAN_WINDOW_DAYS = 365;
const INDEXING_MODES = new Set(["recent_7d", "prospective"]);
const INDEXING_STATUSES = new Set([
  "recent_7d_indexing",
  "recent_7d_complete",
  "recent_7d_partial",
  "prospective_only",
  "bounded_pause",
]);
const INDEXING_PHASES = new Set([
  "discovering",
  "rollout_index",
  "quota_refresh",
  "quick_result",
  "complete",
  "paused",
  "prospective",
]);
const LOCAL_REFRESH_MODES = new Set(["quick", "detailed", "overview"]);
const ACCOUNTING_REFRESH_STATUSES = new Set(["reused", "rebuilt", "deferred", "fast_path"]);
const ACCOUNTING_REBUILD_CAUSES = new Set([
  "calibration_due",
  "basis_changed",
  "manual",
]);
const ACCOUNTING_REPAIR_SCOPES = new Set(["window", "range", "full"]);
const ACCOUNTING_REPAIR_STATUSES = new Set(["completed", "unavailable"]);
const ACCOUNTING_REPAIR_MAX_MS = Object.freeze({
  window: 2 * 86_400_000,
  range: 31 * 86_400_000,
});
const ACCOUNTING_WINDOW_COUNTERS_SCHEMA = "local-accounting-window-counters-v1";
const ACCOUNTING_WINDOW_FULL_REBUILD_REASONS = Object.freeze([
  "calibration_due",
  "basis_changed",
  "manual",
]);
const GENERATION_TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/u;
// Accounting reader failures are deliberately closed over a fixed vocabulary.
// A caller-controlled `accounting_*` string must never become a public
// diagnostic or an implicit promise that an unreviewed failure is safe to
// expose.
const ACCOUNTING_UNAVAILABLE_CODES = new Set([
  "accounting_unified_source_unavailable",
  "accounting_unified_coverage_incomplete",
  "accounting_unified_coverage_unavailable",
  "accounting_unified_index_missing",
  "accounting_unified_index_unavailable",
  "accounting_unified_generation_changed",
  "accounting_unified_generation_mismatch",
  "accounting_unified_generation_required",
  "accounting_unified_generation_unavailable",
  "accounting_unified_index_incompatible",
  "accounting_unified_index_invalid",
  "local_unified_index_schema_newer",
  "accounting_unified_read_failed",
  "accounting_unified_callback_failed",
  "accounting_unified_history_unavailable",
  "accounting_calibration_corpus_unavailable",
  "accounting_history_unavailable",
  "accounting_price_card_provenance_limit",
  "accounting_refresh_aborted",
]);
const ACCOUNTING_RESOURCE_LIMIT_CODES = new Set([
  "accounting_scan_source_bytes_limit_exceeded",
  "accounting_scan_rss_limit_exceeded",
  "accounting_transition_rss_limit_exceeded",
  "accounting_transition_memory_budget_exceeded",
  "accounting_transition_usage_limit_exceeded",
  "accounting_transition_snapshot_limit_exceeded",
  "accounting_transition_input_limit_exceeded",
  "accounting_transition_derivation_limit_exceeded",
  "accounting_archive_rss_limit_exceeded",
]);
const ACCOUNTING_TERMINAL_FAILURE_CODES = new Set([
  "accounting_transition_rss_measurement_invalid",
  "accounting_archive_rss_measurement_invalid",
]);
// Only reviewed, content-free unified-index failures may cross the public
// refresh boundary. Prefix/shape validation is insufficient here: an
// arbitrary internal string can still be well formed while carrying an
// unreviewed diagnostic promise.
const UNIFIED_INDEX_PUBLIC_ERROR_CODES = new Set([
  ...CODEX_LOG_SOURCE_FAILURE_CODES,
  "local_index_family_mismatch",
  "local_index_newer_version",
  "local_index_file_invalid",
  "local_index_unavailable",
  "codex_rollout_source_changed",
  "local_unified_index_publication_busy",
  "local_unified_index_model_recovery_stalled",
  "codex_response_usage_checkpoint_conflict",
  "codex_response_usage_invalid",
  "codex_response_usage_timestamp_invalid",
  "codex_response_usage_identity_invalid",
  "codex_response_usage_session_unattributed",
  "codex_response_usage_identity_conflict",
  "codex_response_usage_chain_incomplete",
  "codex_response_usage_legacy_conflict",
  "codex_response_usage_legacy_scope_unattributed",
  "codex_response_usage_resource_limit",
  "codex_response_usage_rescan_required",
  "local_index_aborted",
  "local_index_worker_failed",
  "local_index_wal_limit",
  "local_index_candidate_replay_required",
  "local_index_candidate_unfinished",
  "local_index_journal_mode_refused",
  "local_index_quarantine_invalid",
  "local_index_transaction_open",
  "local_index_transaction_required",
  "local_unified_index_publication_timed_out",
  "local_unified_index_publication_failed",
  "local_index_maintenance_failed",
  "local_index_maintenance_cancelled",
  "local_index_maintenance_deferred",
  "local_index_secret_invalid",
  "local_index_secret_unavailable",
  "local_unified_index_legacy_ordinals_unavailable",
  "codex_rollout_compression_unsupported",
  "codex_rollout_filename_identity_mismatch",
  "codex_rollout_generation_ambiguous",
  "codex_rollout_lineage_invalid",
  "codex_rollout_content_invalid",
  "codex_rollout_tail_incomplete",
  "local_unified_index_aborted",
  "local_unified_index_directory_sync_failed",
  "local_unified_index_file_changed",
  "local_unified_index_file_invalid",
  "local_unified_index_generation_invalid",
  "local_unified_index_generation_mismatch",
  "local_unified_index_integrity_failed",
  "local_unified_index_journal_mode_refused",
  "local_unified_index_meta_invalid",
  "local_unified_index_missing",
  "local_unified_index_publication_durability_uncertain",
  "local_unified_index_schema_invalid",
  "local_unified_index_schema_newer",
  "local_unified_index_secondary_indexes_failed",
  "local_unified_index_secondary_indexes_missing",
  "local_unified_index_secret_invalid",
  "local_unified_index_secret_unavailable",
  "local_unified_index_unavailable",
  "local_unified_index_worker_failed",
]);
const DEFAULT_UNIFIED_INDEX_PUBLIC_ERROR_CODE =
  "local_unified_index_refresh_failed";
const REFRESH_DIAGNOSTIC_CODES = new Set([
  "refresh_failed", "refresh_timed_out", "refresh_resource_limited", "refresh_degraded", "refresh_cancelled",
  "accounting_rebuild_deferred", "collection_failed",
  "app_record_checkpoint_unavailable", "collector_invalid_size", "collector_unavailable",
  "local_collector_state_missing", "local_collector_state_unavailable", "local_collector_state_corrupt",
  "local_collector_state_schema_invalid", "local_collector_state_integrity_failed",
  "local_collector_state_migration_busy", "local_collector_state_migration_lease_invalid",
  "local_collector_state_migration_lease_unavailable", "local_collector_state_migration_lease_changed",
  "local_collector_accounting_migration_required", "local_collector_accounting_window_cache_oversize",
  "local_collector_accounting_window_cache_stale", "local_collector_projection_aborted",
  "local_collector_projection_worker_failed", "local_companion_snapshot_reload_aborted",
  "local_unified_companion_projection_aborted", "local_unified_companion_projection_worker_failed",
  DEFAULT_UNIFIED_INDEX_PUBLIC_ERROR_CODE,
  "collector_resource_limit_exceeded", "collector_resource_directory_entries_limit_exceeded",
  "collector_resource_rollout_files_limit_exceeded", "collector_resource_source_bytes_limit_exceeded",
  "codex_log_discovery_directory_entries", "codex_log_discovery_rollout_files",
]);

/** A diagnostic sink admits reviewed failures, never an arbitrary code-shaped string. */
export function normalizeLocalRefreshDiagnosticCode(value) {
  return REFRESH_DIAGNOSTIC_CODES.has(value) || PUBLIC_REFRESH_ERROR_CODES.has(value)
    || ACCOUNTING_UNAVAILABLE_CODES.has(value) || ACCOUNTING_RESOURCE_LIMIT_CODES.has(value)
    || ACCOUNTING_TERMINAL_FAILURE_CODES.has(value) || UNIFIED_INDEX_PUBLIC_ERROR_CODES.has(value)
    || EXPORT_RESOURCE_FAILURE_CODES.includes(value) ? value : null;
}
const ROLLOUT_QUARANTINE_CODES = Object.freeze([
  "codex_rollout_compression_unsupported",
  "codex_rollout_filename_identity_mismatch",
  "codex_rollout_generation_ambiguous",
  "codex_rollout_lineage_invalid",
  "codex_rollout_content_invalid",
  "codex_rollout_tail_incomplete",
]);
const UNIFIED_INDEX_PROGRESS_KIND = "unified_index";
const ACCOUNTING_PROGRESS_KIND = "accounting";
const REFRESH_FAILURE_STEPS = new Set([
  "collector",
  "accounting",
  "unified_index",
  "assemble",
]);
const REFRESH_FAILURE_CODE_PATTERN = /^[a-z0-9_]{1,64}$/u;
const HEADLINE_READY_INDEXING_STATUSES = new Set([
  "recent_7d_complete",
  "recent_7d_partial",
  "prospective_only",
  "bounded_pause",
]);
const QUOTA_NOTIFICATION_EVIDENCE_SCHEMA =
  "usagemonitor-notification-evidence-v2";
const QUOTA_NOTIFICATION_LANES = new Set(["primary", "secondary"]);
const QUOTA_NOTIFICATION_CONTINUITY_KEY = /^[A-Za-z0-9_-]{43}$/u;
const MAX_NOTIFICATION_EVIDENCE_AGE_MS = 5 * 60 * 1_000;

function safeUnifiedIndexPublicErrorCode(value) {
  return UNIFIED_INDEX_PUBLIC_ERROR_CODES.has(value)
    ? value
    : DEFAULT_UNIFIED_INDEX_PUBLIC_ERROR_CODE;
}

// A five-hour refresh_resource_limited loop once wrote NOTHING to
// diagnostics-v0.1.log: the terminal classification lived only in the
// in-memory refresh state, so once the dashboard moved on there was zero
// local trail. Every settled failed or degraded refresh files one bounded note —
// codes and a step name only, matching the log's privacy posture.
//
// Rate limit: a scheduler retry loop repeats an identical failure signature
// every few minutes (the incident looped for five hours), so one note per
// distinct (code, step, detail) signature per hour bounds that loop to 24
// lines/day (~4 KB against the log's 256 KiB cap) while a genuinely NEW
// signature — a different terminal code, failing step, or underlying typed
// error — is never suppressed and lands immediately.
const REFRESH_FAILURE_NOTE_INTERVAL_MS = 60 * 60 * 1_000;
// The signature map cannot grow with a pathological churn of codes: bounded
// vocabulary in practice, hard-capped here regardless.
const REFRESH_FAILURE_NOTE_SIGNATURE_LIMIT = 64;
const REFRESH_FAILURE_NOTE_SURFACE = "local_refresh";
// Same alphabet the dashboard mints references from (Crockford-style base32,
// no I/L/O/U), so a server-minted note is quotable to support exactly like a
// dashboard-minted one.
const DIAGNOSTIC_REFERENCE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * The onTerminalFailure sink for LocalCompanionRefreshController: shapes a
 * settled failed or degraded refresh into one bounded diagnostics note and rate-limits
 * it. Everything written is either chosen from a fixed set (surface, step),
 * chosen from the reviewed failure vocabulary (codes), or minted here (the
 * reference). No message text, path, or payload can pass through.
 */
export function createTerminalRefreshFailureRecorder({
  recordNote,
  clock = () => Date.now(),
  randomIndex = (bound) => randomInt(bound),
} = {}) {
  if (typeof recordNote !== "function") {
    throw new TypeError("recordNote must be a function");
  }
  if (typeof clock !== "function" || typeof randomIndex !== "function") {
    throw new TypeError("terminal refresh failure recorder controls are invalid");
  }
  const lastNoteAtBySignature = new Map();
  return async function recordTerminalRefreshFailure(failure) {
    const code = normalizeLocalRefreshDiagnosticCode(failure?.errorCode) ?? "refresh_failed";
    const step = REFRESH_FAILURE_STEPS.has(failure?.failedStep)
      ? failure.failedStep
      : null;
    const detailCode = normalizeLocalRefreshDiagnosticCode(failure?.failureCode);
    const detail = detailCode !== code ? detailCode : null;
    const signature = `${code}\0${step ?? ""}\0${detail ?? ""}`;
    const now = clock();
    const lastAt = lastNoteAtBySignature.get(signature);
    if (Number.isFinite(lastAt)
        && now - lastAt < REFRESH_FAILURE_NOTE_INTERVAL_MS) {
      return false;
    }
    // Re-inserting keeps the map in recency order, so the hard cap evicts the
    // stalest signature. The stamp lands BEFORE the write: a broken log can
    // cost this hour's line, never turn the failure loop into a write storm.
    lastNoteAtBySignature.delete(signature);
    lastNoteAtBySignature.set(signature, now);
    if (lastNoteAtBySignature.size > REFRESH_FAILURE_NOTE_SIGNATURE_LIMIT) {
      lastNoteAtBySignature.delete(
        lastNoteAtBySignature.keys().next().value,
      );
    }
    let reference = "TT-";
    for (let symbol = 0; symbol < 6; symbol += 1) {
      reference += DIAGNOSTIC_REFERENCE_ALPHABET[randomIndex(32)];
    }
    try {
      await recordNote({
        reference,
        surface: REFRESH_FAILURE_NOTE_SURFACE,
        code,
        requestId: "",
        ...(step === null ? {} : { step }),
        ...(detail === null ? {} : { detail }),
      });
    } catch {
      // The diagnostics trail must never affect the refresh outcome.
      return false;
    }
    return true;
  };
}

/**
 * The onDegradedOutcome sink for LocalCompanionRefreshController: a rebuild
 * that missed its memory budget is now a SOFT outcome (the refresh succeeds
 * serving the retained cache), so the terminal-failure recorder never sees it.
 * This files the one bounded, rate-limited diagnostics note that keeps the
 * trail the incident was found by — a fixed surface/code/step plus the budget
 * reason code, no message text, path, or payload. Rate-limited on the same
 * (code, step, detail) signature cadence as the terminal recorder so a backed
 * off scheduler loop cannot turn it into a write storm.
 */
export function createDeferredAccountingRebuildRecorder({
  recordNote,
  clock = () => Date.now(),
  randomIndex = (bound) => randomInt(bound),
} = {}) {
  if (typeof recordNote !== "function") {
    throw new TypeError("recordNote must be a function");
  }
  if (typeof clock !== "function" || typeof randomIndex !== "function") {
    throw new TypeError("deferred accounting rebuild recorder controls are invalid");
  }
  const lastNoteAtBySignature = new Map();
  return async function recordDeferredAccountingRebuild(outcome) {
    const detail = normalizeLocalRefreshDiagnosticCode(outcome?.reason);
    const signature = `accounting_rebuild_deferred\0accounting\0${detail ?? ""}`;
    const now = clock();
    const lastAt = lastNoteAtBySignature.get(signature);
    if (Number.isFinite(lastAt)
        && now - lastAt < REFRESH_FAILURE_NOTE_INTERVAL_MS) {
      return false;
    }
    lastNoteAtBySignature.delete(signature);
    lastNoteAtBySignature.set(signature, now);
    if (lastNoteAtBySignature.size > REFRESH_FAILURE_NOTE_SIGNATURE_LIMIT) {
      lastNoteAtBySignature.delete(
        lastNoteAtBySignature.keys().next().value,
      );
    }
    let reference = "TT-";
    for (let symbol = 0; symbol < 6; symbol += 1) {
      reference += DIAGNOSTIC_REFERENCE_ALPHABET[randomIndex(32)];
    }
    try {
      await recordNote({
        reference,
        surface: REFRESH_FAILURE_NOTE_SURFACE,
        code: "accounting_rebuild_deferred",
        requestId: "",
        step: "accounting",
        ...(detail === null ? {} : { detail }),
        // The guard's own three quantities when it recorded them. The note
        // writer re-validates and drops anything that is not the closed
        // three-key MiB shape, so this can only ever add integers.
        ...(outcome?.measurements == null
          ? {}
          : { measurements: outcome.measurements }),
      });
    } catch {
      // The diagnostics trail must never affect the refresh outcome.
      return false;
    }
    return true;
  };
}

function isResourceLimitedRefreshError(error) {
  const code = error?.code;
  return typeof code === "string"
    && (
      ACCOUNTING_RESOURCE_LIMIT_CODES.has(code)
      || code.startsWith("export_resource_")
      || code.startsWith("collector_resource_")
      || code.startsWith("codex_log_discovery_")
    );
}

function collectorResourceLimit(result) {
  const limit = result?.resourceLimit;
  return limit && typeof limit === "object"
      && typeof limit.code === "string"
      && limit.code.startsWith("collector_resource_")
    ? limit
    : null;
}

function throwCollectorResourceLimit() {
  const error = new Error("collector_resource_limit_exceeded");
  error.code = "collector_resource_limit_exceeded";
  throw error;
}

function safeCollectorErrorCode(code) {
  return PUBLIC_REFRESH_ERROR_CODES.has(code) ? code : "collection_failed";
}

function safeCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function safeGenerationToken(value) {
  if (typeof value === "string" && GENERATION_TOKEN_PATTERN.test(value)) {
    return value;
  }
  if (Number.isSafeInteger(value) && value >= 1) return String(value);
  return null;
}

function publicUnifiedGeneration(value) {
  const source = value?.generationDescriptor ?? value?.generation;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return null;
  }
  const id = Number(source.id ?? source.generationId);
  const fingerprint = safeGenerationToken(
    source.fingerprint ?? source.generationFingerprint,
  );
  const status = ["complete", "partial"].includes(source.status)
    ? source.status
    : null;
  if (!Number.isSafeInteger(id) || id < 1 || fingerprint === null
      || status === null) {
    return null;
  }
  const token = (candidate) => safeGenerationToken(candidate);
  // The runner projects the ingest descriptor before it uses the generation
  // as accounting authority, and the controller projects the complete runner
  // result once more for the HTTP receipt. Accept both the internal
  // millisecond/count names and that already-bounded public shape so the
  // second pass is lossless rather than replacing real coverage with zeros.
  const publicCoveredStart = source.coveredAt?.startAt;
  const publicCoveredEnd = source.coveredAt?.endAt;
  const coveredStart = Number.isSafeInteger(source.coveredStartMs)
    ? new Date(source.coveredStartMs).toISOString()
    : publicCoveredStart === null || publicCoveredStart === undefined
      ? null
      : safeCanonicalInstant(publicCoveredStart);
  const coveredEnd = Number.isSafeInteger(source.coveredEndMs)
    ? new Date(source.coveredEndMs).toISOString()
    : publicCoveredEnd === null || publicCoveredEnd === undefined
      ? null
      : safeCanonicalInstant(publicCoveredEnd);
  if ((publicCoveredStart !== null && publicCoveredStart !== undefined
        && coveredStart === null)
      || (publicCoveredEnd !== null && publicCoveredEnd !== undefined
        && coveredEnd === null)) {
    return null;
  }
  const discoveredSourceCount = safeCount(
    source.discoveredSourceCount ?? source.sourceCount,
  );
  const discoveredSourceBytes = safeCount(
    source.discoveredSourceBytes ?? source.sourceBytes,
  );
  const indexedSourceCount = safeCount(
    source.indexedSourceCount ?? source.sourceCount
      ?? source.discoveredSourceCount,
  );
  const indexedSourceBytes = safeCount(
    source.indexedSourceBytes ?? source.sourceBytes
      ?? source.discoveredSourceBytes,
  );
  const skippedSourceCount = safeCount(source.skippedSourceCount);
  const skippedSourceBytes = safeCount(source.skippedSourceBytes);
  const skippedThreadCount = safeCount(source.skippedThreadCount);
  const reasonCounts = {};
  for (const code of ROLLOUT_QUARANTINE_CODES) {
    const issue = source.issueCounts?.[code];
    const count = safeCount(
      issue?.threadCount ?? source.reasonCounts?.[code],
    );
    if (count > 0) reasonCounts[code] = count;
  }
  return {
    id,
    fingerprint,
    status,
    blockReason: token(source.blockReason),
    schemaVersion: token(source.schemaVersion),
    parserVersion: token(source.parserVersion),
    contractVersion: token(source.contractVersion),
    coveredAt: {
      startAt: coveredStart,
      endAt: coveredEnd,
    },
    sourceCount: indexedSourceCount,
    sourceBytes: indexedSourceBytes,
    discoveredSourceCount,
    discoveredSourceBytes,
    indexedSourceCount,
    indexedSourceBytes,
    skippedSourceCount,
    skippedSourceBytes,
    skippedThreadCount,
    reasonCounts,
    usageEvents: safeCount(source.usageEvents),
    quotaOccurrences: safeCount(source.quotaOccurrences),
    toolFacts: safeCount(source.toolFacts),
    toolFactFingerprint: safeGenerationToken(source.toolFactFingerprint),
    discoveryComplete: source.discoveryComplete === true,
    diagnosticsComplete: source.diagnosticsComplete === true,
    usageProvenanceComplete: source.usageProvenanceComplete === true,
    sourceOrderComplete: source.sourceOrderComplete === true,
    quotaProvenanceComplete: source.quotaProvenanceComplete === true,
    toolProvenanceComplete: source.toolProvenanceComplete === true,
  };
}

function unifiedGenerationAuthoritative(value) {
  const generation = value?.generation;
  const accountingStatus = generation?.status === "complete"
    || (generation?.status === "partial"
      && ((generation?.blockReason === "tool_provenance_incomplete"
          && generation?.toolProvenanceComplete === false)
        || (generation?.blockReason === "codex_rollout_sources_quarantined"
          && generation?.skippedSourceCount > 0
          && generation?.skippedThreadCount > 0)));
  return value?.status === "ingested"
    && accountingStatus
    && generation.discoveryComplete === true
    && generation.diagnosticsComplete === true
    && generation.usageProvenanceComplete === true
    && generation.sourceOrderComplete === true
    && generation.quotaProvenanceComplete === true;
}

function safeAccountingUnavailableCode(value) {
  return typeof value === "string"
      && ACCOUNTING_UNAVAILABLE_CODES.has(value)
    ? value
    : "accounting_unified_source_unavailable";
}

function unifiedAccountingCacheHasZeroFallback(cache) {
  const fallbackCount = cache?.sourceDescriptor?.fallbackCount;
  return Number.isSafeInteger(fallbackCount) && fallbackCount === 0;
}

function publicAccountingCapabilities(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  for (const key of [
    "readsRawSources",
    "deterministicCanonicalOrder",
    "sourceOrderingProvenance",
    "sourceOffsetProvenance",
    "sourceScopedQuotaOccurrences",
    "durableDiagnostics",
    "crashSafeGenerationPublication",
  ]) {
    if (typeof value[key] !== "boolean") return null;
    result[key] = value[key];
  }
  return result;
}

function safeCanonicalInstant(value) {
  if (typeof value !== "string") return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value
    ? value
    : null;
}

function hasExactKeys(value, keys) {
  return value !== null
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.keys(value).sort().join("\u0000") === [...keys].sort().join("\u0000");
}

/**
 * A manual repair is a bounded request, never an arbitrary range. `window`
 * covers at most two UTC days, `range` at most 31 days, and `full` skips the
 * incremental path entirely.
 */
function publicAccountingRepair(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !ACCOUNTING_REPAIR_SCOPES.has(value.scope)
      || !ACCOUNTING_REPAIR_STATUSES.has(value.status)) {
    return null;
  }
  return Object.freeze({
    scope: value.scope,
    status: value.status,
    ...(Number.isSafeInteger(value.repairedDays) && value.repairedDays >= 0
      ? { repairedDays: value.repairedDays }
      : {}),
  });
}

function incrementBounded(value, amount) {
  if (!Number.isSafeInteger(amount) || amount < 0) return value;
  return value + amount > Number.MAX_SAFE_INTEGER
    ? Number.MAX_SAFE_INTEGER
    : value + amount;
}

/**
 * Runtime counters are cumulative for the runner's lifetime. They are counts,
 * never window identities, and a malformed value is omitted rather than
 * coerced into a confident zero.
 */
export function publicAccountingWindowCounters(value) {
  if (!hasExactKeys(value, [
    "dirtyWindows",
    "fullRebuilds",
    "fullRebuildsByReason",
    "mismatchWindows",
    "recomputedWindows",
    "schemaVersion",
    "unavailableWindows",
  ])
      || value.schemaVersion !== ACCOUNTING_WINDOW_COUNTERS_SCHEMA
      || !Number.isSafeInteger(value.dirtyWindows) || value.dirtyWindows < 0
      || !Number.isSafeInteger(value.recomputedWindows) || value.recomputedWindows < 0
      || !Number.isSafeInteger(value.unavailableWindows) || value.unavailableWindows < 0
      || !Number.isSafeInteger(value.mismatchWindows) || value.mismatchWindows < 0
      || !Number.isSafeInteger(value.fullRebuilds) || value.fullRebuilds < 0
      || !hasExactKeys(
        value.fullRebuildsByReason,
        ACCOUNTING_WINDOW_FULL_REBUILD_REASONS,
      )) {
    return null;
  }
  const byReason = {};
  for (const reason of ACCOUNTING_WINDOW_FULL_REBUILD_REASONS) {
    const count = value.fullRebuildsByReason[reason];
    if (!Number.isSafeInteger(count) || count < 0) return null;
    byReason[reason] = count;
  }
  return Object.freeze({
    schemaVersion: ACCOUNTING_WINDOW_COUNTERS_SCHEMA,
    dirtyWindows: value.dirtyWindows,
    recomputedWindows: value.recomputedWindows,
    unavailableWindows: value.unavailableWindows,
    mismatchWindows: value.mismatchWindows,
    fullRebuilds: value.fullRebuilds,
    fullRebuildsByReason: Object.freeze(byReason),
  });
}

export function normalizeAccountingRepair(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)
      || !ACCOUNTING_REPAIR_SCOPES.has(value.scope)) {
    throw new TypeError("accounting repair is invalid");
  }
  if (value.scope === "full") {
    if (!hasExactKeys(value, ["scope"])) {
      throw new TypeError("accounting repair is invalid");
    }
    return Object.freeze({ scope: "full" });
  }
  if (!hasExactKeys(value, ["fromMs", "scope", "toMs"])
      || !Number.isSafeInteger(value.fromMs)
      || !Number.isSafeInteger(value.toMs)
      || value.fromMs < 0
      || value.fromMs > value.toMs
      || value.toMs - value.fromMs > ACCOUNTING_REPAIR_MAX_MS[value.scope]) {
    throw new TypeError("accounting repair is invalid");
  }
  return Object.freeze({
    scope: value.scope,
    fromMs: value.fromMs,
    toMs: value.toMs,
  });
}

/**
 * The loopback response deliberately exposes a closed, minimal notification
 * contract instead of a dashboard/ledger projection.  Anything that is not
 * a just-collected direct provider observation is omitted rather than being
 * relabelled as fresh evidence for the native shell.
 */
function publicNotificationEvidence(value, now = Date.now()) {
  const evidenceKeys = [
    "continuityKey",
    "freshness",
    "observedAt",
    "provider",
    "schemaVersion",
    "source",
    "status",
    "windows",
  ];
  if (!hasExactKeys(value, evidenceKeys)
      || value.schemaVersion !== QUOTA_NOTIFICATION_EVIDENCE_SCHEMA
      || value.status !== "fresh_provider_observation"
      || value.provider !== "openai_codex"
      || value.source !== "app_server_read"
      || value.freshness !== "fresh"
      || safeCanonicalInstant(value.observedAt) === null
      || !QUOTA_NOTIFICATION_CONTINUITY_KEY.test(value.continuityKey)
      || !Array.isArray(value.windows)
      || value.windows.length < 1
      || value.windows.length > QUOTA_NOTIFICATION_LANES.size) return null;
  const ageMs = now - Date.parse(value.observedAt);
  if (!Number.isFinite(now)
      || !Number.isFinite(ageMs)
      || ageMs < 0
      || ageMs > MAX_NOTIFICATION_EVIDENCE_AGE_MS) return null;
  const seenLanes = new Set();
  const windows = [];
  for (const window of value.windows) {
    if (!hasExactKeys(window, [
      "durationMinutes",
      "lane",
      "resetAt",
      "resetProofKind",
      "usedPercent",
    ])
        || !QUOTA_NOTIFICATION_LANES.has(window.lane)
        || seenLanes.has(window.lane)
        || !Number.isFinite(window.usedPercent)
        || window.usedPercent < 0
        || window.usedPercent > 100
        || !Number.isSafeInteger(window.durationMinutes)
        || !isValidQuotaWindowDuration(window.durationMinutes)
        || safeCanonicalInstant(window.resetAt) === null
        || Date.parse(window.resetAt) <= Date.parse(value.observedAt)
        || window.resetProofKind !== "provider_reported_schedule_only") return null;
    seenLanes.add(window.lane);
    windows.push({
      lane: window.lane,
      usedPercent: window.usedPercent,
      durationMinutes: window.durationMinutes,
      resetAt: window.resetAt,
      resetProofKind: "provider_reported_schedule_only",
    });
  }
  return {
    schemaVersion: QUOTA_NOTIFICATION_EVIDENCE_SCHEMA,
    status: "fresh_provider_observation",
    provider: "openai_codex",
    source: "app_server_read",
    freshness: "fresh",
    observedAt: value.observedAt,
    continuityKey: value.continuityKey,
    windows: windows.sort((left, right) => left.lane.localeCompare(right.lane)),
  };
}

function publicIndexingResult(value) {
  if (!value || !INDEXING_MODES.has(value.mode)
      || !INDEXING_STATUSES.has(value.status)
      || !INDEXING_PHASES.has(value.phase)
      || value.boundedBy !== "modified_at_and_collection_start") return null;
  const rawStartAt = value.coveredAt?.startAt;
  const startAt = rawStartAt === null ? null : safeCanonicalInstant(rawStartAt);
  const endAt = value.coveredAt?.endAt === null
    ? null
    : safeCanonicalInstant(value.coveredAt?.endAt);
  if ((startAt === null
        && !(value.status === "recent_7d_partial" && rawStartAt === null))
      || (value.coveredAt?.endAt !== null && endAt === null)) return null;
  return {
    mode: value.mode,
    status: value.status,
    phase: value.phase,
    boundedBy: "modified_at_and_collection_start",
    filesDiscovered: safeCount(value.filesDiscovered),
    filesSelected: safeCount(value.filesSelected),
    filesProcessed: safeCount(value.filesProcessed),
    recordsWritten: safeCount(value.recordsWritten),
    coveredAt: { startAt, endAt },
  };
}

// Unified ingestion reports an internal diagnostics object after each source.
// Project only bounded counts into refresh status: paths, source bytes,
// quarantine details, and parser counters remain inside the companion.
function publicUnifiedIndexProgress(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const publicKeys = [
    "filesDiscovered",
    "filesProcessed",
    "filesSelected",
    "kind",
    "phase",
    "recordsWritten",
    "status",
  ];
  if (value.kind === UNIFIED_INDEX_PROGRESS_KIND) {
    if (!hasExactKeys(value, publicKeys)
        || value.status !== "scanning"
        || value.phase !== "rollout_index"
        || ![
          value.filesDiscovered,
          value.filesSelected,
          value.filesProcessed,
          value.recordsWritten,
        ].every((count) => Number.isSafeInteger(count) && count >= 0)
        || value.filesSelected > value.filesDiscovered
        || value.filesProcessed > value.filesSelected) return null;
    return {
      kind: UNIFIED_INDEX_PROGRESS_KIND,
      status: "scanning",
      phase: "rollout_index",
      filesDiscovered: value.filesDiscovered,
      filesSelected: value.filesSelected,
      filesProcessed: value.filesProcessed,
      recordsWritten: value.recordsWritten,
    };
  }
  if (![
    "sources",
    "sourcesScanned",
    "usageEvents",
    "insertedUsageEvents",
  ].some((key) => Object.hasOwn(value, key))) return null;
  const filesDiscovered = safeCount(value.sources);
  const filesProcessed = safeCount(value.sourcesScanned);
  if (filesProcessed > filesDiscovered) return null;
  return {
    kind: UNIFIED_INDEX_PROGRESS_KIND,
    status: "scanning",
    phase: "rollout_index",
    filesDiscovered,
    filesSelected: filesDiscovered,
    filesProcessed,
    recordsWritten: safeCount(value.usageEvents ?? value.insertedUsageEvents),
  };
}

function publicRefreshProgress(value) {
  if (value?.kind === ACCOUNTING_PROGRESS_KIND) {
    return hasExactKeys(value, ["kind", "status"])
        && value.status === "calculating"
      ? { kind: ACCOUNTING_PROGRESS_KIND, status: "calculating" }
      : null;
  }
  return publicIndexingResult(value)
    ?? publicUnifiedIndexProgress(value);
}

function terminalRefreshProgress(value) {
  return value?.kind === ACCOUNTING_PROGRESS_KIND ? null : value;
}

export function createLocalCollectorRefreshRunner({
  codexHome = join(homedir(), ".codex"),
  stateFile = null,
  accountObservationOperationLockFile = null,
  selectAccountObservationSecret = selectProductionAccountObservationSecret,
  runCollector = runCollectorOnce,
  readAccountingCache = readReplaySafeAccountingCache,
  projectAccountingTime = projectLocalIndexAccountingTime,
  projectWeeklyIntervals = projectLocalIndexWeeklyApiIntervals,
  refreshAccounting = null,
  // Shipping fast path: compose periods/history from the incremental window
  // cache and re-read only the dirty timeline tail, instead of replaying the
  // full history. Every eligibility check fails closed to the existing reuse
  // or full-rebuild path.
  accountingFastPath = true,
  // Quota-series selection is range-global and capped, so it is refreshed as
  // a low-frequency component. Between refreshes it is retained with an
  // explicit asOf instead of being silently presented as current.
  accountingQuotaRefreshIntervalMs = 10 * 60_000,
  // Calibration is a low-frequency component. Until the settings surface is
  // wired, the closed default interval still forces a real refit instead of
  // retaining the model indefinitely on fast-path-only profiles.
  accountingCalibrationIntervalHours = ACCOUNTING_CALIBRATION_DEFAULT_HOURS,
  accountingCalibrationChangedAtMs = null,
  // Optional per-pass settings read. The companion owns the persisted value,
  // so a change applies on the next pass without recreating the runner.
  getAccountingCalibrationSettings = null,
  composeAccountingFastPath = composeLocalAccountingFastPath,
  writeAccountingCache = writeLocalCollectorAccountingCache,
  createCalculationReuse = createLocalIndexAccountingReuse,
  // Shadow maintenance of the incremental window cache. It never changes the
  // shipping accounting result; a failure is bounded to this stage.
  runAccountingWindowShadow = refreshAccountingWindowShadow,
  onAccountingWindowShadow = null,
  getUnknownSpeedPolicy = () => DEFAULT_UNKNOWN_SPEED_POLICY,
  // Cursor-based incremental advance of the local index. An ordinary
  // pass reads only the bytes the rollout corpus grew since the last one, so
  // it is safe to run on every foreground refresh.
  refreshUnifiedIndex = null,
  unifiedIndexFile = null,
  unifiedIndexSecretFile = null,
  // Collection-time capture of the Codex speed-mode baseline. Codex writes the
  // mode to the rollout log only when it is applied or changed, so a session's
  // baseline exists nowhere but the configuration's `service_tier` key - and
  // that key is rewritten on every toggle, so it proves only the value at the
  // moment it is read. Reading it here stamps it with that moment; it is never
  // used to backfill anything earlier. Returns the covering windows.
  recordCodexSpeedBaseline = null,
  clock = () => Date.now(),
  monotonicClock = () => performance.now(),
} = {}) {
  if (typeof selectAccountObservationSecret !== "function") {
    throw new TypeError("selectAccountObservationSecret must be a function");
  }
  if (typeof runCollector !== "function") throw new TypeError("runCollector must be a function");
  if (typeof readAccountingCache !== "function") {
    throw new TypeError("readAccountingCache must be a function");
  }
  if (typeof projectAccountingTime !== "function") {
    throw new TypeError("projectAccountingTime must be a function");
  }
  if (refreshAccounting !== null && typeof refreshAccounting !== "function") {
    throw new TypeError("refreshAccounting must be a function or null");
  }
  if (typeof accountingFastPath !== "boolean") {
    throw new TypeError("accountingFastPath must be boolean");
  }
  if (!Number.isSafeInteger(accountingQuotaRefreshIntervalMs)
      || accountingQuotaRefreshIntervalMs < 0) {
    throw new TypeError(
      "accountingQuotaRefreshIntervalMs must be a non-negative safe integer",
    );
  }
  if (accountingCalibrationChangedAtMs !== null
      && (!Number.isSafeInteger(accountingCalibrationChangedAtMs)
        || accountingCalibrationChangedAtMs < 0)) {
    throw new TypeError(
      "accountingCalibrationChangedAtMs must be a non-negative safe integer or null",
    );
  }
  if (getAccountingCalibrationSettings !== null
      && typeof getAccountingCalibrationSettings !== "function") {
    throw new TypeError(
      "getAccountingCalibrationSettings must be a function or null",
    );
  }
  for (const [name, value] of Object.entries({
    composeAccountingFastPath,
    projectWeeklyIntervals,
    writeAccountingCache,
    createCalculationReuse,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`${name} must be a function`);
    }
  }
  if (typeof runAccountingWindowShadow !== "function") {
    throw new TypeError("runAccountingWindowShadow must be a function");
  }
  if (onAccountingWindowShadow !== null
      && typeof onAccountingWindowShadow !== "function") {
    throw new TypeError("onAccountingWindowShadow must be a function or null");
  }
  if (refreshUnifiedIndex !== null && typeof refreshUnifiedIndex !== "function") {
    throw new TypeError("refreshUnifiedIndex must be a function or null");
  }
  if (recordCodexSpeedBaseline !== null
      && typeof recordCodexSpeedBaseline !== "function") {
    throw new TypeError("recordCodexSpeedBaseline must be a function or null");
  }
  for (const [name, value] of Object.entries({
    stateFile,
    accountObservationOperationLockFile,
    unifiedIndexFile,
    unifiedIndexSecretFile,
  })) {
    if (value !== null && (typeof value !== "string" || value.length < 1)) {
      throw new TypeError(`${name} must be a non-empty string or null`);
    }
  }
  if (typeof clock !== "function") throw new TypeError("clock must be a function");
  if (typeof getUnknownSpeedPolicy !== "function") throw new TypeError("getUnknownSpeedPolicy must be a function");
  let lastUnknownSpeedIdentity = null;
  // Cross-invocation backoff for a memory-budget miss. Held in the runner
  // closure so it survives between the external scheduler's ticks: once a
  // rebuild defers, the FULL rebuild is skipped (the retained cache is served)
  // until this instant passes. A successful rebuild resets it to 0.
  let accountingRebuildDeferUntilMs = 0;
  // How many rebuild ATTEMPTS in a row deferred over budget, across ticks.
  // Backoff passes that never attempt the rebuild do not count and do not
  // reset it; only a completed rebuild does. The count is what lets a surface
  // distinguish one soft miss from a rebuild that is never landing (the
  // 2026-08-19 livelock ran for hours behind a bare unavailable estimate).
  let accountingRebuildDeferredStreak = 0;
  // Cross-pass fast-path observability: the count is lifetime for this runner;
  // the code is the last bounded reason a pass could not compose.
  let accountingFastPathFallbackCount = 0;
  let accountingFastPathFallbackCode = null;
  // Cumulative window-cache counters for this runner. They are diagnostic
  // evidence only: no reader decision depends on them. `dirtyWindows` is the
  // receipt change set the planner had to consider, `recomputedWindows` is the
  // rows actually rebuilt, and `unavailableWindows` includes proof failures and
  // mismatches. `fullRebuilds` counts every rebuilt accounting pass; the
  // by-reason map counts only the explicit rebuild causes.
  const accountingWindowCounters = {
    dirtyWindows: 0,
    recomputedWindows: 0,
    unavailableWindows: 0,
    mismatchWindows: 0,
    fullRebuilds: 0,
    fullRebuildsByReason: {
      calibration_due: 0,
      basis_changed: 0,
      manual: 0,
    },
  };
  let accountingWindowPasses = 0;
  const recordAccountingWindowShadow = shadow => {
    if (shadow === null || typeof shadow !== "object") return;
    accountingWindowPasses += 1;
    accountingWindowCounters.dirtyWindows = incrementBounded(
      accountingWindowCounters.dirtyWindows,
      safeCount(shadow.dirtyDays),
    );
    accountingWindowCounters.recomputedWindows = incrementBounded(
      accountingWindowCounters.recomputedWindows,
      safeCount(shadow.rebuiltDays),
    );
    if (shadow.status === "invalid" || shadow.status === "mismatch") {
      const scopeDays = safeCount(shadow.scopeDays);
      accountingWindowCounters.unavailableWindows = incrementBounded(
        accountingWindowCounters.unavailableWindows,
        scopeDays,
      );
      if (shadow.status === "mismatch") {
        accountingWindowCounters.mismatchWindows = incrementBounded(
          accountingWindowCounters.mismatchWindows,
          scopeDays,
        );
      }
    }
  };
  const recordAccountingFullRebuild = cause => {
    accountingWindowCounters.fullRebuilds = incrementBounded(
      accountingWindowCounters.fullRebuilds,
      1,
    );
    if (ACCOUNTING_WINDOW_FULL_REBUILD_REASONS.includes(cause)) {
      accountingWindowCounters.fullRebuildsByReason[cause] = incrementBounded(
        accountingWindowCounters.fullRebuildsByReason[cause],
        1,
      );
    }
  };
  const accountingWindowCountersSnapshot = () => accountingWindowPasses === 0
    ? null
    : Object.freeze({
      schemaVersion: ACCOUNTING_WINDOW_COUNTERS_SCHEMA,
      dirtyWindows: accountingWindowCounters.dirtyWindows,
      recomputedWindows: accountingWindowCounters.recomputedWindows,
      unavailableWindows: accountingWindowCounters.unavailableWindows,
      mismatchWindows: accountingWindowCounters.mismatchWindows,
      fullRebuilds: accountingWindowCounters.fullRebuilds,
      fullRebuildsByReason: Object.freeze({
        ...accountingWindowCounters.fullRebuildsByReason,
      }),
    });
  let hasReadQuota = false;
  // Raw provider credit IDs never enter the collector store. The classifier's
  // bounded keyed-fingerprint checkpoint is committed with the existing
  // collector state so an ordinary companion restart preserves continuity.
  const resetEventClassifier = createResetEventClassifier();
  const calculationReuse = createCalculationReuse({
    indexFile: unifiedIndexFile, codexHome, stateFile,
  });
  return async function refreshLocalCollector({
    signal = null,
    onProgress = null,
    onQuotaReady = null,
    onTiming = null,
    onReuseDiagnostic = null,
    onOriginDiagnostic = null,
    mode = "detailed",
    repair = null,
  } = {}) {
    const repairRequest = normalizeAccountingRepair(repair);
    const unknownSpeedPolicy = validateUnknownSpeedPolicy(getUnknownSpeedPolicy());
    const unknownSpeedIdentity = unknownSpeedCalculationIdentity(unknownSpeedPolicy);
    const cachePolicyMatches = cache => {
      try { return unknownSpeedCalculationIdentity(cache?.unknownSpeedPolicy) === unknownSpeedIdentity; }
      catch { return false; }
    };
    // A budget miss for another estimation policy cannot delay this policy's
    // first attempt or authorize its retained-cache fallback.
    if (lastUnknownSpeedIdentity !== unknownSpeedIdentity) {
      accountingRebuildDeferUntilMs = 0;
      accountingRebuildDeferredStreak = 0;
      lastUnknownSpeedIdentity = unknownSpeedIdentity;
    }
    const timing = createLocalRefreshTimer({ onTiming, clock: monotonicClock });
    if (onQuotaReady !== null && typeof onQuotaReady !== "function") {
      throw new TypeError("onQuotaReady must be a function");
    }
    if (onProgress !== null && typeof onProgress !== "function") {
      throw new TypeError("onProgress must be a function");
    }
    if (signal !== null && (typeof signal !== "object"
        || typeof signal.aborted !== "boolean"
        || typeof signal.addEventListener !== "function")) {
      throw new TypeError("signal must be an AbortSignal or null");
    }
    if (!LOCAL_REFRESH_MODES.has(mode)) {
      throw new TypeError("mode must be quick or detailed");
    }
    const detailed = mode === "detailed";
    // A refresh failure that reaches the app collapses to one generic code,
    // and companion stderr is deliberately discarded. Stamp every escaping
    // error with the pipeline step it left from, so the refresh status can
    // name the failing step without carrying content.
    let refreshStep = "collector";
    const stampStep = (error) => {
      if (error !== null && typeof error === "object"
          && error.refreshStep === undefined) {
        error.refreshStep = refreshStep;
      }
      throw error;
    };
    try {
      return await (async () => {
    // Record the declared baseline before the pass reads any usage, so the
    // reading is stamped no later than the turns it may attribute. A failure
    // here is never allowed to block collection: it simply leaves those turns
    // to the stated preference, or unknown.
    let declaredSpeedBaselines = [];
    const finishSetup = timing.start("refresh_setup");
    if (recordCodexSpeedBaseline !== null) {
      try {
        const recorded = await recordCodexSpeedBaseline();
        if (Array.isArray(recorded)) declaredSpeedBaselines = recorded;
      } catch {
        declaredSpeedBaselines = [];
      }
    }
    let selection = { loadAccountObservationSecret: null };
    try {
      selection = selectAccountObservationSecret(
        accountObservationOperationLockFile === null
          ? {}
          : {
            operationLockFile:
              accountObservationOperationLockFile,
          },
      );
    } catch {
      selection = { loadAccountObservationSecret: null };
    }
    const collectorOptions = {
      codexHome,
      ...(stateFile === null ? {} : { stateFile }),
      staleAfterMs: 0,
      refreshStale: true,
      // First read after companion startup and explicit detailed refreshes
      // retain reset details; subsequent automatic quick polls need only usage.
      excludeResetCreditDetails: !detailed && hasReadQuota,
      // The collector reads only provider quota/headline evidence; usage
      // facts belong to the local index.
      backfill: false,
      skipRolloutIngestion: true,
      signal,
      onProgress: async (value) => {
        const progress = publicIndexingResult(value);
        if (progress !== null) await onProgress?.(progress);
      },
      maximumBufferedLineBytes: 16 * 1024 * 1024,
      maximumRecordBatchSize: 500,
      maximumRecentEventKeys: 5_000,
      loadAccountObservationSecret: selection.loadAccountObservationSecret,
      resetEventClassifier,
    };
    // The headline pass uses the collector's ordinary atomic SQLite state
    // transaction with a much smaller read budget. It therefore publishes
    // only after a durable bounded pass, while leaving the same checkpoint
    // resumable.
    let result;
    finishSetup();
    try {
      result = await timing.measure("quota_collect", () => runCollector({
        ...collectorOptions,
        maximumRecentRunBytes: EARLY_HEADLINE_RECENT_RUN_BYTES,
        maximumRecentTailBytes: EARLY_HEADLINE_RECENT_TAIL_BYTES,
        maximumRecentPreludeBytes: EARLY_HEADLINE_RECENT_PRELUDE_BYTES,
        maximumBufferedLineBytes: EARLY_HEADLINE_BUFFERED_LINE_BYTES,
      }));
    } catch (error) {
      // Only reviewed provider transport failures are soft. Durable state,
      // permissions, integrity and cancellation failures keep their old gate.
      if (signal?.aborted === true || !PUBLIC_REFRESH_ERROR_CODES.has(error?.code)) throw error;
      result = { refresh: { attempted: true, recordWritten: false, errorCode: error.code } };
    }
    await onQuotaReady?.({
      attempted: result?.refresh?.attempted === true,
      recordWritten: result?.refresh?.recordWritten === true,
      errorCode: result?.refresh?.errorCode
        ? safeCollectorErrorCode(result.refresh.errorCode) : null,
    });
    if (result?.refresh?.recordWritten === true && !result.refresh.errorCode) {
      hasReadQuota = true;
    }
    let headlinePublished = false;
    let collectorResourceLimitDeferred = false;
    const publishHeadline = async (indexing) => {
      if (headlinePublished
          || signal?.aborted === true
          || indexing === null
          || !HEADLINE_READY_INDEXING_STATUSES.has(indexing.status)) return;
      headlinePublished = true;
      await onProgress?.({
        ...indexing,
        phase: "quick_result",
      });
    };
    const earlyIndex = publicIndexingResult(result?.indexing);
    await publishHeadline(earlyIndex);
    if (earlyIndex?.status === "bounded_pause"
        && signal?.aborted !== true) {
      const earlyLimit = collectorResourceLimit(result);
      // A custom/injected collector may still report its own bounded pause
      // even though quota-only collection opts out of rollout ingestion.
      // Remember the fixed limit for the assemble decision.
      collectorResourceLimitDeferred = earlyLimit !== null;
    }
    const completedIndex = publicIndexingResult(result?.indexing);
    await publishHeadline(completedIndex);
    // Accounting reads the independently published local index. The
    // quota-only collector's own indexing descriptor never gates it;
    // `unifiedGenerationAuthoritative` is the fail-closed source gate.
    const accountingMayRun = detailed || mode === "overview";
    let unifiedIndex = null;
    refreshStep = "unified_index";
    if ((detailed || mode === "overview")
        && refreshUnifiedIndex !== null
        && signal?.aborted !== true) {
      const publishUnifiedIndexProgress = onProgress === null
        ? null
        : async (value) => {
          if (signal?.aborted === true) return;
          const progress = publicUnifiedIndexProgress(value);
          if (progress !== null) await onProgress(progress);
        };
      // Leave the misleading quick-result phase as soon as deep ingestion
      // starts, even before discovery has produced its first measured count.
      if (publishUnifiedIndexProgress !== null) {
        await publishUnifiedIndexProgress({
          sources: 0,
          sourcesScanned: 0,
          usageEvents: 0,
        });
      }
      // The unified index advances by its cursors, so this ordinarily reads
      // only appended bytes. It runs BEFORE accounting so the full-history
      // calibration corpus the accounting rebuild reads from the index
      // already includes this pass's collection. A failure here must never
      // block collection or quota reporting: the snapshot degrades honestly
      // to the bounded window and says so.
      try {
        unifiedIndex = publicUnifiedIndexResult(await timing.measure("index_refresh", () => refreshUnifiedIndex({
          onTiming, monotonicClock, onReuseDiagnostic,
          codexHome,
          ...(unifiedIndexFile === null ? {} : { indexFile: unifiedIndexFile }),
          ...(unifiedIndexSecretFile === null
            ? {}
            : { secretFile: unifiedIndexSecretFile }),
          ...(publishUnifiedIndexProgress === null
            ? {}
            : { onProgress: publishUnifiedIndexProgress }),
          signal,
        })));
      } catch (error) {
        unifiedIndex = {
          status: "failed",
          errorCode: safeUnifiedIndexPublicErrorCode(error?.code),
        };
      }
    }
    const unifiedAccountingReady = unifiedGenerationAuthoritative(unifiedIndex);
    let accounting = null;
    let accountingRefreshStatus = null;
    let accountingRetainedGeneration = false;
    let accountingRebuildDeferred = null;
    let capturedDayAccumulators = null;
    let capturedDayAccumulatorsRevision = null;
    let pendingReuseProof = null;
    let reuseProofPersisted = false;
    let fastPathUsed = false;
    let fastPathReason = null;
    // One explicit reason drives the reuse, retained, and rebuild decisions.
    // Calibration is a low-frequency model and must be checked even when the
    // fast path is disabled or unavailable. A manual full rebuild is the
    // strongest request and pre-empts the other causes.
    let rebuildCause = repairRequest?.scope === "full" ? "manual" : "none";
    let repairOutcome = repairRequest === null
      ? null
      : { scope: repairRequest.scope, status: "unavailable" };
    const isBasisChangeReason = value => value === "basis_changed"
      || value === "accounting_fast_path_basis_changed";
    const calibrationDueFor = cache => {
      if (cache === null || cache === undefined) return false;
      try {
        const calibrationAsOfMs = Date.parse(
          cache.freshness?.calibration?.asOf
            ?? cache.weeklyCalibration?.generatedAt
            ?? cache.coveredAt?.endAt,
        );
        return !Number.isFinite(calibrationAsOfMs)
          || accountingCalibrationDue({
            nowMs: clock(),
            intervalHours: calibrationIntervalHours,
            changedAtMs: calibrationChangedAtMs,
            lastRefitAtMs: calibrationAsOfMs,
          });
      } catch {
        // An unreadable schedule is not a reason to retain the model.
        return true;
      }
    };
    let calculationProof = null;
    let accountingUnavailableCode = accountingMayRun
        && !unifiedAccountingReady
      ? unifiedIndex?.status === "failed"
        ? "accounting_unified_source_unavailable"
        : "accounting_unified_coverage_incomplete"
      : null;
    refreshStep = "accounting";
    let calibrationSettings = null;
    if (getAccountingCalibrationSettings !== null) {
      try {
        calibrationSettings = await getAccountingCalibrationSettings();
      } catch {
        // A settings read failure must not fail the refresh. The static
        // defaults remain the fail-closed schedule.
        calibrationSettings = null;
      }
    }
    const calibrationIntervalHours =
      normalizeAccountingCalibrationIntervalHours(
        calibrationSettings?.intervalHours ?? accountingCalibrationIntervalHours,
      );
    const calibrationChangedAtMs =
      calibrationSettings?.changedAtMs === null
        || (Number.isSafeInteger(calibrationSettings?.changedAtMs)
          && calibrationSettings.changedAtMs >= 0)
        ? calibrationSettings.changedAtMs
        : accountingCalibrationChangedAtMs;
    const withinRebuildBackoff = clock() < accountingRebuildDeferUntilMs;
    // Read the retained cache once, before the fast-path gate, so calibration
    // due is evaluated even when the fast path is disabled or unavailable.
    let previousAccountingCache = null;
    if (refreshAccounting !== null && accountingMayRun && unifiedAccountingReady
        && stateFile !== null && unifiedIndex?.generation !== undefined
        && signal?.aborted !== true) {
      try {
        const existing = await timing.measure("cache_read", () => readAccountingCache({
          stateFile,
          now: clock,
          sourceMode: "unified",
          contextBehavior: "source_native",
          expectedGeneration: unifiedIndex.generation,
          includeStaleGeneration: true,
        }));
        previousAccountingCache = existing?.status === "available"
          ? existing.cache
          : existing?.staleCache?.reason === "cache_generation_mismatch"
            ? existing.staleCache.cache
            : null;
      } catch {
        // An unreadable cache cannot prove a calibration model; the normal
        // reuse/rebuild path below remains authoritative.
      }
    }
    if (rebuildCause === "none"
        && calibrationDueFor(previousAccountingCache)) {
      rebuildCause = "calibration_due";
    }
    // Read the last good cache under the same policy checks everywhere a
    // failed or deferred pass needs to keep the surface usable.
    const readLastGoodAccounting = async ({
      includeStaleGeneration = false,
      requireWeeklyIntervals = false,
    } = {}) => {
      try {
        const existing = await timing.measure("cache_read", () => readAccountingCache({
          ...(stateFile === null ? {} : { stateFile }),
          now: clock,
          sourceMode: "unified",
          contextBehavior: "source_native",
          expectedGeneration: unifiedIndex.generation,
          ...(includeStaleGeneration ? { includeStaleGeneration: true } : {}),
        }));
        const retained = includeStaleGeneration
            && existing?.staleCache?.reason === "cache_generation_mismatch"
          ? existing.staleCache.cache : null;
        const selected = ["available", "stale"].includes(existing?.status)
          ? existing.cache : retained;
        if (signal?.aborted === true
            || selected?.schemaVersion
              !== REPLAY_SAFE_ACCOUNTING_SCHEMA_VERSION
            || !cachePolicyMatches(selected)
            || (requireWeeklyIntervals
              && selected?.weeklyApiIntervals?.status !== "available")
            || !unifiedAccountingCacheHasZeroFallback(selected)) {
          return null;
        }
        return {
          cache: selected,
          retained: retained !== null,
          status: existing?.status,
        };
      } catch {
        // A failed cache read is never authoritative.
        return null;
      }
    };
    if (refreshAccounting !== null
        && accountingMayRun
        && unifiedAccountingReady) {
      if (accountingFastPath
          && repairRequest?.scope !== "full"
          && !withinRebuildBackoff
          && unifiedIndexFile !== null
          && stateFile !== null
          && unifiedIndexSecretFile !== null
          && signal?.aborted !== true) {
        try {
          calculationProof = await timing.measure("reuse_proof_before", () => calculationReuse.readProof({
            generation: unifiedIndex.generation, declaredSpeedBaselines, unknownSpeedPolicy, nowMs: clock(), signal, onTiming, monotonicClock, onReuseDiagnostic, onOriginDiagnostic,
            previousOriginCount: previousAccountingCache?.freshness?.provenance?.originSessionCount ?? null,
          }));
          const previousCache = previousAccountingCache;
          const provenance = accountingProvenanceFromProof(calculationProof);
          if (rebuildCause === "calibration_due") {
            fastPathReason = "calibration_due";
          } else if (previousCache?.freshness?.schemaVersion
                === LOCAL_ACCOUNTING_FRESHNESS_VERSION
              && typeof previousCache.freshness?.windows?.digest === "string"
              && accountingFastPathProvenanceMatches(
                previousCache.freshness?.provenance, provenance,
                { originPrefixKey: calculationProof?.originPrefixKey ?? null },
              )) {
            const fastPathEndMs = clock();
            let windowCache = null;
            const shadow = await timing.measure(
              "accounting_window_shadow",
              () => runAccountingWindowShadow({
                indexFile: unifiedIndexFile,
                stateFile,
                secretFile: unifiedIndexSecretFile,
                unknownSpeedPolicy,
                declaredSpeedBaselines,
                endMs: fastPathEndMs,
                expectedPeriods: null,
                expectedHistory: null,
                mode: "foreground",
                repairFromMs: repairRequest?.scope === "window"
                    || repairRequest?.scope === "range"
                  ? repairRequest.fromMs : null,
                repairToMs: repairRequest?.scope === "window"
                    || repairRequest?.scope === "range"
                  ? repairRequest.toMs : null,
                onCache: cache => { windowCache = cache; },
                signal,
                now: clock,
              }),
            );
            recordAccountingWindowShadow(shadow);
            if (windowCache !== null
                && ["created", "updated", "unchanged"].includes(shadow.status)
                && typeof shadow.previousDigest === "string") {
              const quotaAsOfMs = Date.parse(
                previousCache.freshness?.quota?.asOf
                  ?? previousCache.coveredAt.endAt,
              );
              const retainQuota = Number.isFinite(quotaAsOfMs)
                && fastPathEndMs - quotaAsOfMs
                  < accountingQuotaRefreshIntervalMs;
              const composed = await timing.measure(
                "accounting_fast_path",
                () => composeAccountingFastPath({
                  previousCache,
                  windowCache,
                  previousWindowDigest: shadow.previousDigest,
                  windowVerified: true,
                  scan: createLocalIndexAccountingScan({
                    indexFile: unifiedIndexFile,
                  }),
                  expectedGeneration: unifiedIndex.generation,
                  endMs: fastPathEndMs,
                  windowDays: ACCOUNTING_SCAN_WINDOW_DAYS,
                  staleFromMs: shadow.dirtyFromMs ?? null,
                  retainQuota,
                  projectWeeklyIntervals: options => timing.measure("accounting_weekly_refresh",
                    () => projectWeeklyIntervals({ indexFile: unifiedIndexFile, stateFile, codexHome, ...options })),
                  declaredSpeedBaselines,
                  provenance,
                  signal,
                  now: clock,
                  onTiming,
                  monotonicClock,
                }),
              );
              await timing.measure("accounting_publish",
                () => writeAccountingCache({
                  stateFile, cache: composed.cache, signal,
                }));
              accounting = composed.cache;
              accountingRefreshStatus = "fast_path";
              fastPathUsed = true;
              accountingFastPathFallbackCode = null;
              accountingRebuildDeferUntilMs = 0;
              accountingRebuildDeferredStreak = 0;
              if (repairRequest !== null) {
                repairOutcome = {
                  scope: repairRequest.scope,
                  status: "completed",
                  repairedDays: Number.isSafeInteger(shadow.repairedDays)
                    ? shadow.repairedDays : 0,
                };
              }
            } else {
              fastPathReason = shadow.reason ?? shadow.status;
              if (isBasisChangeReason(fastPathReason)) {
                rebuildCause = "basis_changed";
              }
            }
          } else {
            fastPathReason = "retained_marker_absent";
          }
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          fastPathReason = REFRESH_FAILURE_CODE_PATTERN.test(error?.code ?? "")
            ? error.code : "fast_path_failed";
          if (isBasisChangeReason(fastPathReason)) {
            rebuildCause = "basis_changed";
            fastPathReason = "basis_changed";
          } else if (repairRequest !== null) {
            repairOutcome = {
              scope: repairRequest.scope,
              status: "unavailable",
            };
            fastPathReason = "repair_unavailable";
          }
          reportLocalRefreshReuseDiagnostic(
            onReuseDiagnostic, "lookup", "fast_path_fallback",
          );
        }
      }
      let timeProjectionFailed = false;
      if (!fastPathUsed) {
      try {
        if (signal?.aborted !== true && rebuildCause === "none") {
          if (calculationProof === null) {
            calculationProof = await timing.measure("reuse_proof_before", () => calculationReuse.readProof({
              generation: unifiedIndex.generation, declaredSpeedBaselines, unknownSpeedPolicy, nowMs: clock(), signal, onTiming, monotonicClock, onReuseDiagnostic, onOriginDiagnostic,
            }));
          }
          const reused = await timing.measure("reuse_check", () => calculationReuse.reuse({
            proof: calculationProof, nowMs: clock(),
            signal, onReuseDiagnostic,
          }));
          if (reused !== null && calibrationDueFor(reused)) {
            rebuildCause = "calibration_due";
          } else {
            accounting = reused;
          }
        }
        if (accounting !== null && unifiedIndexFile !== null && stateFile !== null) {
          try {
            accounting = await timing.measure("accounting_time_projection", () => projectAccountingTime({
              indexFile: unifiedIndexFile, stateFile, cache: accounting, expectedGeneration: unifiedIndex.generation,
              now: clock, declaredSpeedBaselines, signal, onTiming, monotonicClock,
            }));
            const after = await calculationReuse.readProof({ generation: unifiedIndex.generation,
              declaredSpeedBaselines, unknownSpeedPolicy, nowMs: clock(), signal });
            if (!await calculationReuse.persist({ cache: accounting, before: calculationProof, after, signal })) {
              throw new Error("accounting_time_projection_inputs_changed");
            }
          } catch (error) {
            accounting = null;
            timeProjectionFailed = true;
            throw error;
          }
        }
        if (accounting !== null) accountingRefreshStatus = "reused";
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        if (timeProjectionFailed) {
          const failure = new Error("accounting_unified_source_unavailable");
          failure.code = "accounting_unified_source_unavailable";
          throw failure;
        }
        // A missing or changing proof is an ordinary cache miss. Preserve the
        // existing authoritative reader/rebuild path and its last-good state.
        reportLocalRefreshReuseDiagnostic(onReuseDiagnostic, "lookup", "operation_failed");
      }
      }
      // A provider quota observation does not alter replay-safe token
      // accounting. Reuse a current cache when no rollout usage record was
      // added, while the collector state continues to supply the fresh quota
      // card independently.
      const collectorWroteNoRolloutUsage =
        result?.rolloutRecordsWritten === 0;
      // A recent rebuild that missed its memory budget backs the FULL rebuild
      // off: within this window we serve the retained cache rather than re-run
      // the doomed pass on every scheduler tick and blank the surface again.
      const existingCalculationProven = !timeProjectionFailed && (unifiedIndexFile === null || stateFile === null
        || calculationReuse.matches(calculationProof));
      if (accounting === null
          && (collectorWroteNoRolloutUsage || withinRebuildBackoff)
          && (withinRebuildBackoff || existingCalculationProven)
          && (rebuildCause === "none" || withinRebuildBackoff)
          && signal?.aborted !== true) {
        const lastGood = await readLastGoodAccounting({
          includeStaleGeneration: withinRebuildBackoff,
          requireWeeklyIntervals: !withinRebuildBackoff,
        });
        if (lastGood !== null
            && (lastGood.status === "available" || withinRebuildBackoff)) {
          accounting = lastGood.cache;
          accountingRetainedGeneration = lastGood.retained;
          // Zero new collector rows do not prove age, origin or speed inputs.
          // A backoff result remains deferred unless it also satisfies every
          // ordinary reuse gate.
          accountingRefreshStatus = collectorWroteNoRolloutUsage
              && existingCalculationProven && lastGood.status === "available"
              && lastGood.cache?.weeklyApiIntervals?.status === "available"
            ? "reused"
            : "deferred";
        }
      }
      if (accounting === null && !withinRebuildBackoff) {
        if (signal?.aborted !== true) {
          // This exact count-free marker is emitted only after the current
          // cache has failed the authoritative reuse check and immediately
          // before a full replay-safe rebuild. The controller can therefore
          // grant the bounded cold-work deadline without guessing from stale
          // presentation state or extending an ordinary cache-hit refresh.
          // Keep it through the controller's full snapshot reload; neither
          // boundary is itself a completion claim.
          await onProgress?.({
            kind: ACCOUNTING_PROGRESS_KIND,
            status: "calculating",
          });
        }
        let rebuilt = null;
        try {
          rebuilt = await timing.measure("accounting_rebuild", () => refreshAccounting({
            codexHome,
            ...(stateFile === null ? {} : { stateFile }),
            now: clock,
            // The scan window bounds only the periods/timeline scan and obeys
            // the standing rule above: extreme, never convenience-sized. The
            // calibration corpus does not follow this window at all.
            windowDays: ACCOUNTING_SCAN_WINDOW_DAYS,
            ...(unifiedIndexFile === null ? {} : { indexFile: unifiedIndexFile }),
            expectedGeneration: unifiedIndex.generation,
            contextBehavior: "source_native",
            declaredSpeedBaselines,
            unknownSpeedPolicy,
            onDayAccumulators: (map, calculationRevision) => {
              // Both values come from the builder's exact read snapshot; a
              // mismatch against the shadow receipts fails closed in the
              // window cache instead of seeding days from another commit.
              if (map instanceof Map && map.size > 0
                  && Number.isSafeInteger(calculationRevision)) {
                capturedDayAccumulators = map;
                capturedDayAccumulatorsRevision = calculationRevision;
              }
            },
            signal,
            onTiming,
            monotonicClock,
          }));
        } catch (error) {
          if (error?.name === "AbortError") throw error;
          // Resource limits are terminal refresh safety stops, not ordinary
          // unavailable evidence. Let the controller classify the fixed code
          // as refresh_resource_limited; swallowing it here would report a
          // misleading successful refresh with an unavailable cache.
          if (ACCOUNTING_RESOURCE_LIMIT_CODES.has(error?.code)
              || ACCOUNTING_TERMINAL_FAILURE_CODES.has(error?.code)) {
            throw error;
          }
          // Unified mode never falls back to raw logs or the old index. Keep
          // the last cache on disk untouched and return a bounded unavailable
          // receipt; a later complete generation can validate and reuse it.
          accountingUnavailableCode = safeAccountingUnavailableCode(
            error?.code,
          );
          if (rebuildCause !== "none") {
            accountingRebuildDeferUntilMs = clock()
              + ACCOUNTING_REBUILD_FAILURE_BACKOFF_MS;
            // A due refit or a failed manual repair does not make the existing
            // cache invalid. Serve its last-good values now; the retry after
            // the pause re-attempts the rebuild. A basis change is different:
            // the old cache is not authoritative under the new basis, so leave
            // it unavailable.
            if (rebuildCause === "calibration_due"
                || rebuildCause === "manual") {
              const lastGood = await readLastGoodAccounting({
                includeStaleGeneration: true,
                requireWeeklyIntervals: true,
              });
              if (lastGood !== null) {
                accounting = lastGood.cache;
                accountingRetainedGeneration = lastGood.retained;
                accountingRefreshStatus = "deferred";
                accountingUnavailableCode = null;
              }
            }
          }
        }
        if (rebuilt?.status === "accounting_rebuild_deferred") {
          // Memory-budget miss soft-failed inside the rebuild: the prior
          // on-disk cache was retained untouched. Do NOT fail the refresh —
          // back off the full rebuild and serve whatever valid cache is on
          // disk so the dashboard keeps its last honest estimate instead of
          // blanking.
          accountingRebuildDeferUntilMs = clock()
            + ACCOUNTING_REBUILD_BUDGET_BACKOFF_MS;
          accountingRebuildDeferredStreak += 1;
          accountingRebuildDeferred = {
            reason: normalizeLocalRefreshDiagnosticCode(rebuilt.reason) ?? "accounting_rebuild_deferred",
            retained: rebuilt.retained === true,
            consecutive: accountingRebuildDeferredStreak,
          };
          if (rebuilt.retained === true && signal?.aborted !== true) {
            const lastGood = await readLastGoodAccounting({
              includeStaleGeneration: true,
            });
            if (lastGood !== null) {
              accounting = lastGood.cache;
              accountingRetainedGeneration = lastGood.retained;
              accountingRefreshStatus = "deferred";
            } else {
              accountingUnavailableCode =
                "accounting_unified_source_unavailable";
            }
          }
        } else if (rebuilt !== null) {
          if (!unifiedAccountingCacheHasZeroFallback(rebuilt) || !cachePolicyMatches(rebuilt)) {
            // A unified cache is authoritative only when its source receipt
            // proves that no legacy/raw fallback was used. Do not publish a
            // plausible-looking result when the attestation is absent or
            // non-zero.
            accountingUnavailableCode = "accounting_unified_source_unavailable";
          } else {
            accounting = rebuilt;
          }
          if (accounting !== null) {
            accountingRefreshStatus = "rebuilt";
            recordAccountingFullRebuild(rebuildCause);
            if (repairRequest !== null) {
              repairOutcome = {
                scope: repairRequest.scope,
                status: "completed",
              };
            }
            try {
              const after = await timing.measure("reuse_proof_after", () => calculationReuse.readProof({
                generation: unifiedIndex.generation, declaredSpeedBaselines, unknownSpeedPolicy, nowMs: clock(), signal, onTiming, monotonicClock,
                onReuseDiagnostic, onOriginDiagnostic, diagnosticPhase: "proof_after",
              }));
              // The cache is republished once more after the window-shadow
              // pass attaches its digest, so write the receipt together with
              // that final byte image instead of here.
              pendingReuseProof = { before: calculationProof, after };
            } catch (error) {
              if (error?.name === "AbortError") throw error;
              reportLocalRefreshReuseDiagnostic(onReuseDiagnostic, "remember", "operation_failed");
            }
            // A successful rebuild clears any prior budget-miss backoff and
            // ends the deferral streak.
            accountingRebuildDeferUntilMs = 0;
            accountingRebuildDeferredStreak = 0;
          }
        }
      }
    }
    // Maintain the shadow window cache beside the shipping artifact. It is
    // created during a full rebuild (one-time measured cost) and updated
    // incrementally afterwards. A failure here never changes the shipping
    // result or the last-good accounting cache.
    if (accounting !== null
        && unifiedIndexFile !== null
        && stateFile !== null
        && unifiedIndexSecretFile !== null
        && accountingRefreshStatus !== "deferred"
        && !accountingRetainedGeneration
        && !fastPathUsed
        && signal?.aborted !== true) {
      let shadowCache = null;
      try {
        const shadow = await timing.measure("accounting_window_shadow",
          () => runAccountingWindowShadow({
            indexFile: unifiedIndexFile,
            stateFile,
            secretFile: unifiedIndexSecretFile,
            unknownSpeedPolicy,
            declaredSpeedBaselines,
            endMs: Date.parse(accounting.coveredAt.endAt),
            expectedPeriods: Array.isArray(accounting.periods)
              ? accounting.periods
              : null,
            expectedHistory: accounting.history?.period ?? null,
            // A full rebuild can hand over its per-day accumulators from the
            // same fused history read, so creating the first window cache no
            // longer needs a second 251-day scan. Without that handoff only an
            // existing cache is maintained.
            dayAccumulators: capturedDayAccumulators,
            dayAccumulatorsRevision: capturedDayAccumulatorsRevision,
            // This pass follows a real accounting rebuild, so it is the
            // maintenance point that may recreate the window cache under a
            // new basis. The foreground fast path still uses `foreground`.
            mode: "maintain",
            onCache: cache => { shadowCache = cache; },
            signal,
            now: clock,
          }));
        recordAccountingWindowShadow(shadow);
        capturedDayAccumulators = null;
        capturedDayAccumulatorsRevision = null;
        if (onAccountingWindowShadow !== null) {
          try {
            await onAccountingWindowShadow(shadow);
          } catch {
            // An observer never affects the refresh.
          }
        }
        // Mark the rebuilt cache with the exact window state it consumed. The
        // digest is what authorizes the next fast path to mutate only the
        // diff since this state; without it the next pass fails closed.
        if (pendingReuseProof !== null
            && shadowCache !== null
            && typeof shadow.digest === "string"
            && ["created", "updated", "unchanged"].includes(shadow.status)) {
          completeAccountingFreshness({
            cache: accounting,
            provenance: accountingProvenanceFromProof(calculationProof),
            windowDigest: shadow.digest,
            windowCache: shadowCache,
          });
          await timing.measure("reuse_remember",
            () => calculationReuse.persist({
              cache: accounting,
              before: pendingReuseProof.before,
              after: pendingReuseProof.after,
              signal,
              onReuseDiagnostic,
            }));
          reuseProofPersisted = true;
        }
      } catch {
        // The accounting cache was already published. A cancellation or
        // failure during shadow maintenance must not turn a successful rebuild
        // into a failed refresh; the prior shadow copy stays untouched.
      }
    }
    if (pendingReuseProof !== null && !reuseProofPersisted) {
      // No window shadow ran (or it did not produce a digest): persist the
      // ordinary reuse receipt so a later pass can still prove this rebuild.
      try {
        await timing.measure("reuse_remember",
          () => calculationReuse.persist({
            cache: accounting,
            before: pendingReuseProof.before,
            after: pendingReuseProof.after,
            signal,
            onReuseDiagnostic,
          }));
        reuseProofPersisted = true;
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        reportLocalRefreshReuseDiagnostic(
          onReuseDiagnostic, "remember", "operation_failed",
        );
      }
    }
    if (repairRequest !== null
        && repairOutcome !== null
        && repairOutcome.status !== "completed"
        && accounting !== null
        && fastPathReason === null) {
      fastPathReason = "repair_unavailable";
    }
    const notificationEvidence = publicNotificationEvidence(
      result?.refresh?.notificationEvidence,
      clock(),
    );
    refreshStep = "assemble";
    const unifiedCollectorPauseSoftened = unifiedAccountingReady
      && accounting !== null;
    if (collectorResourceLimitDeferred && !unifiedCollectorPauseSoftened) {
      throwCollectorResourceLimit();
    }
    if (!fastPathUsed && fastPathReason !== null) {
      accountingFastPathFallbackCount += 1;
      accountingFastPathFallbackCode =
        normalizeAccountingFastPathFallbackCode(fastPathReason);
    }
    const windowCounters = accountingWindowCountersSnapshot();
    return {
      rolloutRecordsWritten: Number.isSafeInteger(result?.rolloutRecordsWritten)
        ? result.rolloutRecordsWritten
        : 0,
      filesDiscovered: Number.isSafeInteger(result?.filesDiscovered) ? result.filesDiscovered : 0,
      quotaRefresh: {
        attempted: result?.refresh?.attempted === true,
        recordWritten: result?.refresh?.recordWritten === true,
        errorCode: result?.refresh?.errorCode
          ? safeCollectorErrorCode(result.refresh.errorCode)
          : null,
      },
      ...(notificationEvidence === null ? {} : { notificationEvidence }),
      ...(accounting !== null
        ? {
          accounting: {
            status: "replay_safe",
            sourceMode: "unified",
            refreshStatus: accountingRefreshStatus,
            ...(ACCOUNTING_REBUILD_CAUSES.has(rebuildCause)
              ? { rebuildCause }
              : {}),
            ...(repairOutcome === null ? {} : { repair: repairOutcome }),
            ...(windowCounters === null ? {} : { windowCounters }),
            ...(accountingFastPathFallbackCode === null
              ? {}
              : { fastPathFallbackCode: accountingFastPathFallbackCode }),
            ...(accountingFastPathFallbackCount > 0
              ? { fastPathFallbackCount: accountingFastPathFallbackCount }
              : {}),
            readerVersion: accounting.sourceDescriptor?.readerVersion ?? null,
            compatibilityBehavior:
              accounting.sourceDescriptor?.contextBehavior ?? null,
            coverageStatus:
              accounting.sourceDescriptor?.coverageStatus ?? null,
            generation: accounting.sourceDescriptor?.generation ?? null,
            generationFingerprint:
              accounting.sourceDescriptor?.generationFingerprint ?? null,
            generationMatched:
              accounting.sourceDescriptor?.generationMatched === true
                && !accountingRetainedGeneration,
            fallbackCount:
              safeCount(accounting.sourceDescriptor?.fallbackCount),
            diagnosticsAvailable:
              accounting.sourceDescriptor?.diagnosticsAvailable === true,
            capabilities: accounting.sourceDescriptor?.capabilities ?? null,
            generatedAt: accounting.generatedAt,
            events: accounting.periods
              ?.find((period) => period.id === "7d")?.events ?? 0,
            forkReplayEventsExcluded:
              accounting.diagnostics?.forkReplayEventsExcluded ?? 0,
          },
        }
        : accountingMayRun
          ? {
            accounting: {
              status: "unavailable",
              sourceMode: "unified",
              errorCode: safeAccountingUnavailableCode(
                accountingUnavailableCode,
              ),
              ...(ACCOUNTING_REBUILD_CAUSES.has(rebuildCause)
                ? { rebuildCause }
                : {}),
              ...(repairOutcome === null ? {} : { repair: repairOutcome }),
              ...(windowCounters === null ? {} : { windowCounters }),
              compatibilityBehavior: "source_native",
              coverageStatus: unifiedIndex?.generation?.status ?? "unavailable",
              generation: unifiedIndex?.generation?.id ?? null,
              generationFingerprint:
                unifiedIndex?.generation?.fingerprint ?? null,
              generationMatched: false,
              fallbackCount: 0,
              diagnosticsAvailable: false,
            },
          }
          : {}),
      ...(accountingRebuildDeferred === null
        ? {}
        : { accountingRebuildDeferred }),
      ...(unifiedIndex === null ? {} : { unifiedIndex }),
      ...(publicIndexingResult(result?.indexing) === null
        ? {}
        : { indexing: publicIndexingResult(result.indexing) }),
    };
      })();
    } catch (error) {
      stampStep(error);
    }
  };
}

// Content-free projection of an incremental unified-index pass: counts,
// bytes and timings only. Anything malformed collapses to a typed failure
// rather than leaking whatever shape the ingest returned.
function publicUnifiedIndexResult(value) {
  if (value?.status !== "ingested") {
    return {
      status: "failed",
      errorCode: value?.status === "failed" ? safeUnifiedIndexPublicErrorCode(value.errorCode)
        : DEFAULT_UNIFIED_INDEX_PUBLIC_ERROR_CODE,
    };
  }
  const generation = publicUnifiedGeneration(value);
  if (generation === null) {
    return {
      status: "failed",
      errorCode: "local_unified_index_generation_invalid",
    };
  }
  const counts = {};
  const coverage = value.sshCoverage;
  const sshCoverage = ["configuration_invalid", "partial", "no_reported_gap"].includes(coverage?.status)
    && Number.isSafeInteger(coverage.deferred) && coverage.deferred >= 0
    ? { status: coverage.status, deferred: coverage.deferred,
      lastSuccessfulDiscoveryAtMs: Number.isSafeInteger(coverage.lastSuccessfulDiscoveryAtMs)
        && coverage.lastSuccessfulDiscoveryAtMs >= 0 ? coverage.lastSuccessfulDiscoveryAtMs : null }
    : null;
  for (const key of [
    "sources",
    "sourcesSkipped",
    "sourcesTouched",
    "sourcesResumed",
    "sourcesRescanned",
    "sourcesScanned",
    "bytesScanned",
    "forkReplayEventsSkipped",
    "unattributedForkReplayEventsSkipped",
    "insertedUsageEvents",
    "totalUsageEvents",
  ]) {
    counts[key] = Number.isSafeInteger(value[key]) && value[key] >= 0
      ? value[key]
      : 0;
  }
  return {
    status: "ingested",
    unchanged: value.unchanged === true,
    generation,
    ...(sshCoverage === null ? {} : { sshCoverage }),
    ...counts,
    wallMs: Number.isFinite(value.wallMs) && value.wallMs >= 0
      ? Math.round(value.wallMs)
      : 0,
  };
}

export function publicRefreshResult(result, now = Date.now()) {
  const fastPathFallbackCount = safeCount(
    result?.accounting?.fastPathFallbackCount,
  );
  const projected = {
    rolloutRecordsWritten: Number.isSafeInteger(result?.rolloutRecordsWritten)
      ? result.rolloutRecordsWritten
      : 0,
    filesDiscovered: Number.isSafeInteger(result?.filesDiscovered) ? result.filesDiscovered : 0,
    quotaRefresh: {
      attempted: result?.quotaRefresh?.attempted === true,
      recordWritten: result?.quotaRefresh?.recordWritten === true,
      errorCode: result?.quotaRefresh?.errorCode
        ? safeCollectorErrorCode(result.quotaRefresh.errorCode)
        : null,
    },
  };
  const notificationEvidence = publicNotificationEvidence(
    result?.notificationEvidence,
    now,
  );
  if (notificationEvidence !== null) {
    projected.notificationEvidence = notificationEvidence;
  }
  const indexing = publicIndexingResult(result?.indexing);
  if (indexing !== null) projected.indexing = indexing;
  if (["ingested", "failed"].includes(result?.unifiedIndex?.status)) {
    projected.unifiedIndex = publicUnifiedIndexResult(result.unifiedIndex);
  }
  if (result?.accounting?.status === "replay_safe"
      && safeCanonicalInstant(result.accounting.generatedAt) !== null
      && result.accounting.sourceMode === "unified"
      && Number.isSafeInteger(result.accounting.fallbackCount)
      && result.accounting.fallbackCount === 0) {
    const capabilities = publicAccountingCapabilities(
      result.accounting.capabilities,
    );
    const repair = publicAccountingRepair(result.accounting.repair);
    const windowCounters = publicAccountingWindowCounters(
      result.accounting.windowCounters,
    );
    projected.accounting = {
      status: "replay_safe",
      sourceMode: "unified",
      ...(ACCOUNTING_REFRESH_STATUSES.has(result.accounting.refreshStatus)
        ? { refreshStatus: result.accounting.refreshStatus }
        : {}),
      ...(ACCOUNTING_REBUILD_CAUSES.has(result.accounting.rebuildCause)
        ? { rebuildCause: result.accounting.rebuildCause }
        : {}),
      ...(repair === null ? {} : { repair }),
      ...(windowCounters === null ? {} : { windowCounters }),
      ...(typeof result.accounting.fastPathFallbackCode === "string"
        ? {
          fastPathFallbackCode: normalizeAccountingFastPathFallbackCode(
            result.accounting.fastPathFallbackCode,
          ),
        }
        : {}),
      ...(fastPathFallbackCount > 0 ? { fastPathFallbackCount } : {}),
      readerVersion: safeGenerationToken(result.accounting.readerVersion),
      compatibilityBehavior:
        result.accounting.compatibilityBehavior === "source_native"
          ? result.accounting.compatibilityBehavior
          : null,
      coverageStatus: ["complete", "partial"].includes(
        result.accounting.coverageStatus,
      ) ? result.accounting.coverageStatus : null,
      generation: safeGenerationToken(result.accounting.generation),
      generationFingerprint: safeGenerationToken(
        result.accounting.generationFingerprint,
      ),
      generationMatched: result.accounting.generationMatched === true,
      fallbackCount: safeCount(result.accounting.fallbackCount),
      diagnosticsAvailable:
        result.accounting.diagnosticsAvailable === true,
      ...(capabilities === null ? {} : { capabilities }),
      generatedAt: result.accounting.generatedAt,
      events: safeCount(result.accounting.events),
      forkReplayEventsExcluded:
        safeCount(result.accounting.forkReplayEventsExcluded),
    };
  } else if (result?.accounting?.sourceMode === "unified"
      && ["unavailable", "replay_safe"].includes(result.accounting.status)) {
    const repair = publicAccountingRepair(result.accounting.repair);
    const windowCounters = publicAccountingWindowCounters(
      result.accounting.windowCounters,
    );
    projected.accounting = {
      status: "unavailable",
      sourceMode: "unified",
      errorCode: safeAccountingUnavailableCode(
        result.accounting.status === "replay_safe"
          ? "accounting_unified_source_unavailable"
          : result.accounting.errorCode,
      ),
      ...(ACCOUNTING_REBUILD_CAUSES.has(result.accounting.rebuildCause)
        ? { rebuildCause: result.accounting.rebuildCause }
        : {}),
      ...(repair === null ? {} : { repair }),
      ...(windowCounters === null ? {} : { windowCounters }),
      compatibilityBehavior: "source_native",
      coverageStatus: ["complete", "partial"].includes(
        result.accounting.coverageStatus,
      ) ? result.accounting.coverageStatus : "unavailable",
      generation: safeGenerationToken(result.accounting.generation),
      generationFingerprint: safeGenerationToken(
        result.accounting.generationFingerprint,
      ),
      generationMatched: false,
      fallbackCount: 0,
      diagnosticsAvailable: false,
    };
  }
  const deferred = result?.accountingRebuildDeferred;
  if (deferred && typeof deferred === "object" && !Array.isArray(deferred)) {
    // A memory-budget miss is a soft, non-terminal outcome: the refresh
    // succeeded serving the retained cache. Surface it so a first-party caller
    // can show "using the estimate from <time>; a fuller rebuild is pending"
    // instead of treating the run as breakage. Content-free: a fixed status
    // plus the bounded budget reason code, and how many rebuild attempts in a
    // row have now deferred — the count that separates one soft miss from a
    // rebuild that is never landing.
    projected.accountingRebuildDeferred = {
      status: "deferred",
      reason: normalizeLocalRefreshDiagnosticCode(deferred.reason) ?? "accounting_rebuild_deferred",
      retained: deferred.retained === true,
      consecutive: Number.isSafeInteger(deferred.consecutive)
          && deferred.consecutive >= 1
        ? deferred.consecutive
        : 1,
    };
  }
  return projected;
}

function reusableUnifiedProjection(result) {
  const unified = result?.unifiedIndex;
  const fingerprint = unified?.generation?.fingerprint;
  if (unified?.unchanged !== true
      || typeof fingerprint !== "string"
      || !/^generation-v2-[0-9a-f]{64}$/u.test(fingerprint)) return null;
  return { generationFingerprint: fingerprint };
}

function unifiedIndexDegradation(result) {
  const unified = result?.unifiedIndex;
  if (unified?.status === "failed") {
    return {
      failedStep: "unified_index",
      failureCode: safeUnifiedIndexPublicErrorCode(unified.errorCode),
    };
  }
  const generation = unified?.generationDescriptor ?? unified?.generation;
  if (generation?.status === "partial"
      && generation?.blockReason === "codex_rollout_sources_quarantined"
      && !unifiedGenerationAuthoritative(unified)) {
    const reason = ROLLOUT_QUARANTINE_CODES.find((code) => (
      safeCount(generation?.issueCounts?.[code]?.threadCount
        ?? generation?.reasonCounts?.[code]) > 0
    ));
    return {
      failedStep: "unified_index",
      failureCode: reason ?? "codex_rollout_generation_ambiguous",
    };
  }
  if (result?.accounting?.status === "unavailable") {
    return {
      failedStep: "accounting",
      failureCode: safeAccountingUnavailableCode(result.accounting.errorCode),
    };
  }
  return null;
}

// A fresh unified index can require a full retained-history scan. Keep that
// first publication bounded, but do not apply its four-hour recovery window to
// ordinary cursor-based incremental refreshes.
export const LOCAL_COMPANION_FRESH_INDEX_REFRESH_TIMEOUT_MS =
  4 * 60 * 60_000;
export const LOCAL_COMPANION_REFRESH_TIMEOUT_MAX_MS =
  LOCAL_COMPANION_FRESH_INDEX_REFRESH_TIMEOUT_MS;
export const LOCAL_COMPANION_REFRESH_CANCEL_SETTLEMENT_MS = 30_000;
const LOCAL_COMPANION_REFRESH_CANCEL_SETTLEMENT_MAX_MS = 60_000;
const CANCEL_SETTLEMENT_EXPIRED = Symbol("cancel_settlement_expired");

function refreshCapabilities(mode) {
  return { quota: true, usage: mode !== "quick", resetDetails: mode === "detailed" };
}

export class LocalCompanionRefreshController {
  #accountingTimeoutMs;
  #abortController = null;
  #beginCancellationSettlement = null;
  #cancelSettlementMs;
  #cancelRequested = false;
  #clearTimeoutImpl;
  #clock;
  #createRefreshId;
  #dataStore;
  #degradedNotified = false;
  #failureNotified = false;
  #inFlight = null;
  #onDegradedOutcome;
  #onTerminalFailure;
  #onIndexPublished;
  #runner;
  #setTimeoutImpl;
  #state;
  #timeoutMs;
  #timeoutMsForRun;
  #monotonicClock;
  #pendingRequest = null;
  #reason = null;
  #repair = null;
  #quota = { status: "skipped", errorCode: null, publishedAt: null };
  #quotaFailures = 0;

  #recordQuotaRead(read) {
    if (read?.attempted !== true) return;
    if (read.errorCode) this.#quotaFailures = Math.min(3, this.#quotaFailures + 1);
    else if (read.recordWritten === true) this.#quotaFailures = 0;
  }
  #usage = { status: "skipped" };
  #timing = null;
  #listeners = new Set();
  #publication = null;

  constructor({
    runner,
    dataStore,
    timeoutMs = 5 * 60_000,
    timeoutMsForRun = null,
    accountingTimeoutMs = LOCAL_COMPANION_FRESH_INDEX_REFRESH_TIMEOUT_MS,
    cancelSettlementMs = LOCAL_COMPANION_REFRESH_CANCEL_SETTLEMENT_MS,
    clock = () => Date.now(),
    monotonicClock = () => performance.now(),
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    createRefreshId = randomUUID,
    // Observer for settled failed or degraded refresh outcomes. Receives only the bounded
    // identity the failed state itself carries — errorCode, and failedStep /
    // failureCode when known — so a sink can file a content-free diagnostics
    // note. Never invoked for success, cancellation, or non-terminal states,
    // and at most once per run; its own failures are swallowed.
    onTerminalFailure = null,
    // Observer for a SOFT degraded outcome: a refresh that SUCCEEDED but whose
    // accounting rebuild missed its memory budget and was deferred (the
    // retained cache is served). Receives only { reason, retained }, so a sink
    // can file a content-free note keeping the trail the terminal recorder no
    // longer sees. At most once per run; its own failures are swallowed.
    onDegradedOutcome = null,
    // Signals a validated, changed index only after the local snapshot reload.
    // Observers cannot change refresh success or authorize contribution.
    onIndexPublished = null,
  }) {
    if (typeof runner !== "function") throw new TypeError("runner must be a function");
    if (!dataStore || typeof dataStore.reload !== "function") {
      throw new TypeError("dataStore.reload must be a function");
    }
    if (!Number.isSafeInteger(timeoutMs)
        || timeoutMs < 1_000
        || timeoutMs > LOCAL_COMPANION_REFRESH_TIMEOUT_MAX_MS) {
      throw new TypeError("timeoutMs must be between 1,000 and 14,400,000");
    }
    if (timeoutMsForRun !== null && typeof timeoutMsForRun !== "function") {
      throw new TypeError("timeoutMsForRun must be a function or null");
    }
    if (!Number.isSafeInteger(accountingTimeoutMs)
        || accountingTimeoutMs < 1_000
        || accountingTimeoutMs > LOCAL_COMPANION_REFRESH_TIMEOUT_MAX_MS) {
      throw new TypeError(
        "accountingTimeoutMs must be between 1,000 and 14,400,000",
      );
    }
    if (!Number.isSafeInteger(cancelSettlementMs)
        || cancelSettlementMs < 1_000
        || cancelSettlementMs
          > LOCAL_COMPANION_REFRESH_CANCEL_SETTLEMENT_MAX_MS) {
      throw new TypeError(
        "cancelSettlementMs must be between 1,000 and 60,000",
      );
    }
    if (typeof monotonicClock !== "function") {
      throw new TypeError("monotonicClock must be a function");
    }
    if (typeof setTimeoutImpl !== "function"
        || typeof clearTimeoutImpl !== "function") {
      throw new TypeError(
        "setTimeoutImpl and clearTimeoutImpl must be functions",
      );
    }
    if (typeof createRefreshId !== "function") {
      throw new TypeError("createRefreshId must be a function");
    }
    if (onTerminalFailure !== null && typeof onTerminalFailure !== "function") {
      throw new TypeError("onTerminalFailure must be a function or null");
    }
    if (onDegradedOutcome !== null && typeof onDegradedOutcome !== "function") {
      throw new TypeError("onDegradedOutcome must be a function or null");
    }
    if (onIndexPublished !== null && typeof onIndexPublished !== "function") {
      throw new TypeError("onIndexPublished must be a function or null");
    }
    this.#runner = runner;
    this.#dataStore = dataStore;
    this.#timeoutMs = timeoutMs;
    this.#timeoutMsForRun = timeoutMsForRun;
    this.#accountingTimeoutMs = accountingTimeoutMs;
    this.#cancelSettlementMs = cancelSettlementMs;
    this.#clock = clock;
    this.#monotonicClock = monotonicClock;
    this.#setTimeoutImpl = setTimeoutImpl;
    this.#clearTimeoutImpl = clearTimeoutImpl;
    this.#createRefreshId = createRefreshId;
    this.#onTerminalFailure = onTerminalFailure;
    this.#onDegradedOutcome = onDegradedOutcome;
    this.#onIndexPublished = onIndexPublished;
    this.#state = {
      status: "idle",
      refreshId: null,
      mode: null,
      startedAt: null,
      finishedAt: null,
      result: null,
      progress: null,
      quickResultAt: null,
      errorCode: null,
    };
  }

  subscribe(listener) {
    if (typeof listener !== "function") throw new TypeError("listener must be a function");
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  getProgressStatus() {
    const state = this.#state;
    const { quota, usage } = this.#subsystemStatuses();
    const progress = state.progress;
    const safeProgress = progress === null ? null : Object.fromEntries(
      ["kind", "status", "phase", "filesDiscovered", "filesSelected", "filesProcessed", "recordsWritten"]
        .filter((key) => Object.hasOwn(progress, key)).map((key) => [key, progress[key]]),
    );
    const safe = { refreshId: state.refreshId, status: state.status, mode: state.mode,
      reason: this.#reason, repair: this.#repair,
      quota: { status: quota.status }, usage: { status: usage.status },
      progress: safeProgress, pending: this.#pendingRequest === null ? null : { mode: this.#pendingRequest.mode,
        repair: this.#pendingRequest.repair },
      quickResultPublished: state.quickResultAt !== null, publication: this.#publication };
    return safe;
  }

  #notify() {
    if (this.#listeners.size === 0) return;
    const safe = this.getProgressStatus();
    for (const listener of this.#listeners) {
      try { Promise.resolve(listener(structuredClone(safe))).catch(() => {}); } catch { /* Observers cannot affect refresh. */ }
    }
  }

  #subsystemStatuses() {
    const capabilities = this.#state.mode === null ? null : refreshCapabilities(this.#state.mode);
    const usage = { ...this.#usage };
    if (capabilities?.usage && !["running", "cancelling"].includes(this.#state.status)) {
      usage.status = ["succeeded", "degraded"].includes(this.#state.status)
        ? (this.#state.result?.unifiedIndex?.status === "failed"
            || this.#state.result?.accounting?.status === "unavailable" ? "failed"
          : this.#state.result?.accounting?.refreshStatus === "deferred"
            || this.#state.result?.accountingRebuildDeferred ? "deferred"
          : this.#state.result?.accounting?.refreshStatus === "reused" ? "reused" : "succeeded")
        : this.#state.status === "cancelled" ? "cancelled" : "failed";
    }
    const quota = { ...this.#quota };
    if (quota.status === "running" && !["running", "cancelling"].includes(this.#state.status)) {
      quota.status = this.#state.status === "cancelled" ? "cancelled"
        : this.#state.status === "failed" ? "failed" : "skipped";
    }
    return { quota, usage };
  }

  getStatus() {
    const capabilities = this.#state.mode === null ? null : refreshCapabilities(this.#state.mode);
    const { quota, usage } = this.#subsystemStatuses();
    const errors = ["failed", "degraded"].includes(this.#state.status) ? [...new Set([
      this.#state.failureCode ?? this.#state.errorCode,
      quota.errorCode,
    ].map(normalizeLocalRefreshDiagnosticCode).filter(Boolean))] : [];
    return structuredClone({ ...this.#state, timing: this.#timing?.snapshot() ?? null, running: this.#inFlight !== null,
      ...(errors.length > 0 ? { errors } : {}),
      capabilities, reason: this.#reason, repair: this.#repair,
      quota: { ...quota, consecutiveFailures: this.#quotaFailures }, usage,
      pending: this.#pendingRequest === null ? null : { mode: this.#pendingRequest.mode,
        repair: this.#pendingRequest.repair,
        capabilities: refreshCapabilities(this.#pendingRequest.mode) } });
  }

  request({ mode = "detailed", reason = "manual", repair = null } = {}) {
    if (!LOCAL_REFRESH_MODES.has(mode) || !["manual", "automatic", "startup"].includes(reason)) {
      throw new TypeError("refresh request is invalid");
    }
    const normalizedRepair = normalizeAccountingRepair(repair);
    if (this.#inFlight === null) {
      const started = this.start({ mode, reason, repair: normalizedRepair });
      return { started, joined: false, pending: false, refresh: this.getStatus() };
    }
    const rank = { quick: 0, overview: 1, detailed: 2 };
    const repairRank = value => value === null ? 0
      : value.scope === "full" ? 3
        : value.scope === "range" ? 2 : 1;
    const needsFollowUp = rank[mode] > rank[this.#state.mode]
      || repairRank(normalizedRepair) > repairRank(this.#repair);
    if (needsFollowUp && this.#state.status === "running") {
      if (this.#pendingRequest === null
          || rank[mode] > rank[this.#pendingRequest.mode]
          || repairRank(normalizedRepair)
            > repairRank(this.#pendingRequest.repair)) {
        this.#pendingRequest = {
          mode,
          reason,
          repair: normalizedRepair,
        };
        this.#notify();
      }
    }
    return { started: false, joined: !needsFollowUp,
      pending: needsFollowUp && this.#pendingRequest !== null, refresh: this.getStatus() };
  }

  isRunning() {
    return this.#inFlight !== null;
  }
  whenSettled() { return this.#inFlight ?? Promise.resolve(); }

  cancel() {
    this.#pendingRequest = null;
    if (this.#inFlight === null
        || this.#abortController === null
        || this.#state.status !== "running"
        || this.#cancelRequested) return false;
    this.#cancelRequested = true;
    this.#state = {
      ...this.#state,
      status: "cancelling",
    };
    // An explicit cancel supersedes the ordinary or extended work deadline.
    // Bound settlement independently so an injected or defective runner that
    // ignores AbortSignal cannot hold the foreground refresh lock for the
    // remainder of a four-hour cold-accounting allowance.
    this.#publication = null;
    this.#notify();
    this.#beginCancellationSettlement?.();
    this.#abortController.abort();
    return true;
  }

  // Fire-and-forget: the diagnostics trail must never affect refresh state
  // handling, and a run that fails twice over (the timeout marks it failed,
  // then the settling promise rejects) still files exactly one entry.
  #notifyTerminalFailure() {
    if (this.#onTerminalFailure === null
        || this.#failureNotified
        || !["failed", "degraded"].includes(this.#state.status)) return;
    this.#failureNotified = true;
    const { errorCode, failedStep, failureCode } = this.#state;
    try {
      Promise.resolve(this.#onTerminalFailure({
        errorCode,
        ...(failedStep === undefined ? {} : { failedStep }),
        ...(failureCode === undefined ? {} : { failureCode }),
      })).catch(() => {});
    } catch {
      // A throwing sink is treated exactly like a rejecting one.
    }
  }

  // Fire-and-forget, mirroring #notifyTerminalFailure but for a SOFT degraded
  // outcome: a succeeded run whose accounting rebuild was deferred over budget.
  // Only the bounded { reason, retained } identity is passed; at most once per
  // run, and the sink's own failures never touch refresh state.
  #notifyDegradedOutcome(result) {
    if (this.#onDegradedOutcome === null || this.#degradedNotified) return;
    const deferred = result?.accountingRebuildDeferred;
    if (!deferred || typeof deferred !== "object" || Array.isArray(deferred)) {
      return;
    }
    this.#degradedNotified = true;
    try {
      Promise.resolve(this.#onDegradedOutcome({
        reason: normalizeLocalRefreshDiagnosticCode(deferred.reason),
        retained: deferred.retained === true,
      })).catch(() => {});
    } catch {
      // A throwing sink is treated exactly like a rejecting one.
    }
  }

  start({ mode = "detailed", reason = "manual", repair = null } = {}) {
    if (!["manual", "automatic", "startup"].includes(reason)) throw new TypeError("refresh reason is invalid");
    if (!LOCAL_REFRESH_MODES.has(mode)) {
      throw new TypeError("mode must be quick or detailed");
    }
    const normalizedRepair = normalizeAccountingRepair(repair);
    if (this.#inFlight !== null) return false;
    // Overview advances the same real index as a detailed refresh. Its index
    // phase must use the reviewed fresh/incremental budget, rather than an
    // unrelated one-minute cutoff before accounting can announce real work.
    // Progress never resets this total-from-start deadline.
    const selectedTimeoutMs = this.#timeoutMsForRun === null
      ? this.#timeoutMs
      : this.#timeoutMsForRun();
    if (!Number.isSafeInteger(selectedTimeoutMs)
        || selectedTimeoutMs < 1_000
        || selectedTimeoutMs > LOCAL_COMPANION_REFRESH_TIMEOUT_MAX_MS) {
      throw new TypeError(
        "timeoutMsForRun must return between 1,000 and 14,400,000",
      );
    }
    const startedAt = this.#clock();
    const runTiming = createLocalRefreshTimingRecorder({ clock: this.#monotonicClock });
    const timer = createLocalRefreshTimer({ onTiming: runTiming.record, clock: this.#monotonicClock });
    const refreshId = this.#createRefreshId();
    if (typeof refreshId !== "string"
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(refreshId)) {
      throw new TypeError("createRefreshId must return a UUID");
    }
    this.#timing = runTiming;
    this.#reason = reason;
    this.#repair = normalizedRepair;
    this.#quota = { status: "running", errorCode: null, publishedAt: null };
    this.#usage = { status: mode === "quick" ? "skipped" : "pending" };
    this.#cancelRequested = false;
    this.#failureNotified = false;
    this.#degradedNotified = false;
    this.#state = {
      status: "running",
      refreshId,
      mode,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
      result: null,
      progress: null,
      quickResultAt: null,
      errorCode: null,
    };
    let timedOut = false;
    let timeout;
    let cancellationSettlementTimeout;
    let accountingDeadlineApplied = false;
    // A successful quick-result reload already publishes the complete quick
    // snapshot for a quick-mode run. Remember that publication so terminal
    // settlement does not rebuild the same snapshot again; a failed or absent
    // progress reload deliberately leaves this false and gets a terminal retry.
    let quickResultReloadPublished = false;
    let quotaReadyReceived = false;
    const timeoutStartedAt = this.#monotonicClock();
    const controller = new AbortController();
    this.#abortController = controller;
    const expire = () => {
      if (this.#state.refreshId !== refreshId
          || this.#cancelRequested
          || !["running", "cancelling"].includes(this.#state.status)) return;
      timedOut = true;
      this.#pendingRequest = null;
      controller.abort();
      this.#state = {
        status: "failed",
        refreshId: this.#state.refreshId,
        mode,
        startedAt: this.#state.startedAt,
        finishedAt: new Date(this.#clock()).toISOString(),
        result: null,
        progress: terminalRefreshProgress(this.#state.progress),
        quickResultAt: this.#state.quickResultAt,
        errorCode: "refresh_timed_out",
      };
      // The timeout IS the terminal failure the user sees, and a hung runner
      // may never settle — file the trail entry now, not at settlement.
      this.#publication = null;
      this.#notify();
      this.#notifyTerminalFailure();
    };
    const armTimeoutFromStart = (budgetMs) => {
      this.#clearTimeoutImpl(timeout);
      const elapsedMs = Math.max(
        0,
        this.#monotonicClock() - timeoutStartedAt,
      );
      const remainingMs = Math.max(1, Math.ceil(budgetMs - elapsedMs));
      timeout = this.#setTimeoutImpl(expire, remainingMs);
      timeout.unref?.();
    };
    let resolveCancellationSettlement;
    const cancellationSettlement = new Promise((resolve) => {
      resolveCancellationSettlement = resolve;
    });
    this.#beginCancellationSettlement = () => {
      this.#clearTimeoutImpl(timeout);
      if (cancellationSettlementTimeout !== undefined) return;
      cancellationSettlementTimeout = this.#setTimeoutImpl(
        () => resolveCancellationSettlement(CANCEL_SETTLEMENT_EXPIRED),
        this.#cancelSettlementMs,
      );
      cancellationSettlementTimeout.unref?.();
    };
    const isCurrent = () => this.#state.refreshId === refreshId
      && this.#state.status === "running" && !this.#cancelRequested
      && !timedOut && !controller.signal.aborted;
    const publishQuota = async () => {
      if (!isCurrent()) return;
      try {
        const options = { purpose: "quick", returnOverview: false, signal: controller.signal,
          isCurrent };
        const hasQuotaPublisher = typeof this.#dataStore.publishQuota === "function";
        const published = await timer.measure("quota_publish", () => hasQuotaPublisher
          ? this.#dataStore.publishQuota(options)
          : this.#dataStore.reload(options));
        if (!isCurrent()) return;
        if (hasQuotaPublisher && published?.published !== true) {
          this.#quota = { status: "skipped", errorCode: null, publishedAt: null };
          return;
        }
        const publishedAt = new Date(this.#clock()).toISOString();
        this.#state = { ...this.#state, quickResultAt: publishedAt };
        this.#quota = { status: "published", errorCode: null, publishedAt };
        quickResultReloadPublished = true;
      } catch {
        if (isCurrent()) this.#quota = { ...this.#quota, status: "failed", errorCode: "quota_publication_failed" };
      }
    };
    const runnerWork = Promise.resolve()
      .then(() => timer.measure("refresh_runner", () => this.#runner({
        signal: controller.signal,
        mode,
        repair: normalizedRepair,
        onTiming: runTiming.record,
        onReuseDiagnostic: runTiming.recordReuse,
        onOriginDiagnostic: runTiming.recordOrigin,
        onQuotaReady: async (quota) => {
          if (!isCurrent() || quotaReadyReceived) return;
          quotaReadyReceived = true;
          this.#recordQuotaRead(quota);
          if (quota?.recordWritten === true && !quota.errorCode) await publishQuota();
          else this.#quota = { status: quota?.attempted === true ? "failed" : "skipped",
            errorCode: quota?.errorCode ? safeCollectorErrorCode(quota.errorCode) : null, publishedAt: null };
          if (isCurrent() && mode !== "quick") this.#usage = { status: "running" };
          this.#notify();
        },
        onProgress: async (progress) => {
          if (this.#state.refreshId !== refreshId
              || timedOut
              || !["running", "cancelling"].includes(this.#state.status)) return;
          const projected = publicRefreshProgress(progress);
          if (projected === null) return;
          if (!accountingDeadlineApplied
              && !this.#cancelRequested
              && this.#state.status === "running"
              && projected.kind === ACCOUNTING_PROGRESS_KIND
              && this.#accountingTimeoutMs > selectedTimeoutMs) {
            // The runner emits this exact marker only for an actual full
            // replay-safe rebuild. Extend once to the same four-hour total
            // bound used by a fresh index; repeated or malformed progress
            // cannot keep a run alive indefinitely.
            accountingDeadlineApplied = true;
            armTimeoutFromStart(this.#accountingTimeoutMs);
          }
          // Older injected runners only have the reviewed headline marker.
          // Production runners report durable quota success independently.
          if (!quotaReadyReceived && projected.phase === "quick_result") await publishQuota();
          if (!isCurrent()) return;
          if (mode !== "quick" && (quotaReadyReceived
              || projected.kind === UNIFIED_INDEX_PROGRESS_KIND
              || projected.kind === ACCOUNTING_PROGRESS_KIND
              || projected.phase === "quick_result")) this.#usage = { status: "running" };
          this.#state = { ...this.#state, progress: projected };
          this.#notify();
        },
      })));
    const work = Promise.race([runnerWork, cancellationSettlement])
      .then(async (result) => {
        if (this.#cancelRequested) {
          // The data store already owns the last verified snapshot. A cancel
          // becomes terminal as soon as worker shutdown is confirmed. If a
          // defective runner ignores abort, the short settlement watchdog
          // instead detaches it from the foreground generation; the runner's
          // AbortSignal still fences durable accounting publication.
          this.#state = {
            status: "cancelled",
            refreshId: this.#state.refreshId,
            mode,
            startedAt: this.#state.startedAt,
            finishedAt: new Date(this.#clock()).toISOString(),
            result: result === CANCEL_SETTLEMENT_EXPIRED
              ? null
              : publicRefreshResult(result, this.#clock()),
            progress: result === CANCEL_SETTLEMENT_EXPIRED
              ? terminalRefreshProgress(this.#state.progress)
              : publicIndexingResult(result?.indexing)
              ?? terminalRefreshProgress(this.#state.progress),
            quickResultAt: this.#state.quickResultAt,
            errorCode: "refresh_cancelled",
          };
          return;
        }
        if (timedOut) {
          // As with cancellation, retain the prior authoritative snapshot.
          // The worker promise settles only after cooperative exit or hard
          // termination, so no partial staged database is made readable here.
          this.#state = {
            status: "failed",
            refreshId: this.#state.refreshId,
            mode,
            startedAt: this.#state.startedAt,
            finishedAt: this.#state.finishedAt
              ?? new Date(this.#clock()).toISOString(),
            result: publicRefreshResult(result, this.#clock()),
            progress: publicIndexingResult(result?.indexing)
              ?? terminalRefreshProgress(this.#state.progress),
            quickResultAt: this.#state.quickResultAt,
            errorCode: "refresh_timed_out",
          };
          this.#notifyTerminalFailure();
          return;
        }
        // A failed read has no new evidence. Keep the last-good snapshot intact.
        const quotaReadFailed = quotaReadyReceived && this.#quota.status === "failed"
          && this.#quota.errorCode !== "quota_publication_failed";
        if (!(mode === "quick" && (quickResultReloadPublished || quotaReadFailed))) {
          this.#publication = "running";
          this.#notify();
          await timer.measure("snapshot_reload", () => this.#dataStore.reload({
            purpose: mode === "overview" ? "overview" : mode === "quick" ? "quick" : "full",
            isCurrent,
            workloadSourceFresh: result?.unifiedIndex?.status === "ingested",
            workloadErrors: [
              ...(result?.quotaRefresh?.errorCode ? [{code:"quota_read_failed",stage:"quota"}] : []),
              ...(result?.unifiedIndex?.status === "failed" ? [{code:"index_refresh_failed",stage:"index"}] : []),
            ],
            returnOverview: false,
            signal: controller.signal,
            onTiming: runTiming.record,
            monotonicClock: this.#monotonicClock,
            ...(mode === "detailed" || mode === "overview"
              ? { unifiedProjectionReuse: reusableUnifiedProjection(result) }
              : {}),
          }));
        }
        // A cancellation/deadline can arrive while reload yields. Do not turn
        // that terminal outcome into success or wake an uploader afterward.
        if (this.#cancelRequested || timedOut || controller.signal.aborted) {
          throw new Error("Refresh interrupted during snapshot reload");
        }
        this.#publication = null;
        const finalProgress = publicIndexingResult(result?.indexing);
        const degradation = unifiedIndexDegradation(result)
          ?? ((quotaReadyReceived && this.#quota.status === "failed") || result?.quotaRefresh?.errorCode
            ? { failedStep: "collector", failureCode: safeCollectorErrorCode(
              result?.quotaRefresh?.errorCode ?? this.#quota.errorCode,
            ) } : null);
        if (!quotaReadyReceived) this.#recordQuotaRead(result?.quotaRefresh);
        if (!quotaReadyReceived && result?.quotaRefresh?.errorCode) {
          this.#quota = { status: "failed", errorCode: safeCollectorErrorCode(result.quotaRefresh.errorCode), publishedAt: null };
        }
        this.#state = {
          status: degradation === null ? "succeeded" : "degraded",
          refreshId: this.#state.refreshId,
          mode,
          startedAt: this.#state.startedAt,
          finishedAt: new Date(this.#clock()).toISOString(),
          result: publicRefreshResult(result, this.#clock()),
          progress: finalProgress?.status === "bounded_pause"
              && this.#state.quickResultAt !== null
            ? { ...finalProgress, phase: "quick_result" }
            : finalProgress,
          quickResultAt: this.#state.quickResultAt,
          errorCode: degradation === null ? null : "refresh_degraded",
          ...(degradation ?? {}),
        };
        this.#notify();
        this.#notifyTerminalFailure();
        // A budget miss is a SOFT outcome: the run succeeded serving the
        // retained cache. File the degraded-event note (kept from the incident)
        // now that the terminal-failure path no longer sees it.
        this.#notifyDegradedOutcome(result);
        const publication = publicUnifiedIndexResult(result?.unifiedIndex);
        if (mode === "detailed" && this.#state.status === "succeeded"
            && !this.#cancelRequested && !timedOut && !controller.signal.aborted
            && publication.status === "ingested" && result?.unifiedIndex?.unchanged === false
            && publication.generation.status === "complete"
            && unifiedGenerationAuthoritative(publication)
            && this.#onIndexPublished !== null) {
          try {
            Promise.resolve(this.#onIndexPublished()).catch(() => {});
          } catch { /* Publication observers cannot change the refresh result. */ }
        }
      })
      .catch(async (error) => {
        if (this.#cancelRequested) {
          this.#state = {
            status: "cancelled",
            refreshId: this.#state.refreshId,
            mode,
            startedAt: this.#state.startedAt,
            finishedAt: new Date(this.#clock()).toISOString(),
            result: null,
            progress: terminalRefreshProgress(this.#state.progress),
            quickResultAt: this.#state.quickResultAt,
            errorCode: "refresh_cancelled",
          };
          return;
        }
        if (timedOut) return;
        if (error?.code === "collector_resource_limit_exceeded") {
          // The runner may have advanced the index before surfacing the
          // collector's fixed safety stop. Publish that content-free coverage
          // receipt while retaining the previous foreground result.
          try {
            await this.#dataStore.reload({
              purpose: "full",
              returnOverview: false,
              signal: controller.signal,
            });
          } catch {
            // Keep the prior good dashboard if the receipt reload is unavailable.
          }
        }
        this.#state = {
          status: "failed",
          refreshId: this.#state.refreshId,
          mode,
          startedAt: this.#state.startedAt,
          finishedAt: new Date(this.#clock()).toISOString(),
          result: null,
          progress: terminalRefreshProgress(this.#state.progress),
          quickResultAt: this.#state.quickResultAt,
          errorCode: isResourceLimitedRefreshError(error)
            ? "refresh_resource_limited"
            : "refresh_failed",
          // Content-free failure identity: a fixed step name and a bounded
          // machine code, never message text. Without these every failure
          // collapses into one undiagnosable "refresh_failed".
          ...(REFRESH_FAILURE_STEPS.has(error?.refreshStep)
            ? { failedStep: error.refreshStep }
            : {}),
          ...(normalizeLocalRefreshDiagnosticCode(error?.code) !== null
            ? { failureCode: normalizeLocalRefreshDiagnosticCode(error.code) }
            : {}),
        };
        this.#notifyTerminalFailure();
      })
      .finally(() => {
        this.#publication = null;
        this.#notify();
        runTiming.finish();
        this.#clearTimeoutImpl(timeout);
        this.#clearTimeoutImpl(cancellationSettlementTimeout);
        this.#abortController = null;
        this.#beginCancellationSettlement = null;
        this.#cancelRequested = false;
        this.#inFlight = null;
        const next = this.#pendingRequest;
        this.#pendingRequest = null;
        if (next !== null && !timedOut) {
          this.start(next);
          return this.#inFlight;
        }
      });
    armTimeoutFromStart(selectedTimeoutMs);
    this.#inFlight = work;
    this.#notify();
    return true;
  }
}
