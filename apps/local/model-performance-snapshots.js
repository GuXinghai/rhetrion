import { CODEX_PERFORMANCE_MODEL_IDS } from '@app-usagemonitor/codex-catalog';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { createValidatedSnapshotStore } from '../../src/platform/index.js';

export const MODEL_PERFORMANCE_PERIODS = Object.freeze(['1', '7', '30', 'all']);
export const MODEL_PERFORMANCE_DIAGNOSTIC_HEADER = 'X-Usage-Monitor-Performance-Diagnostics';
export const MODEL_PERFORMANCE_SOURCE_DIAGNOSTIC_HEADER = 'X-Usage-Monitor-Performance-Source-Diagnostics';
export const MODEL_PERFORMANCE_SOURCE_DIAGNOSTICS = Object.freeze([
  'recovery_source_missing', 'recovery_source_read_failed', 'recovery_source_not_discovered',
  'source_identity_changed', 'source_truncated_during_read', 'source_grew_during_read',
  'source_metadata_changed_during_read', 'source_changed_unknown',
]);
export function readModelPerformanceSourceDiagnostics(value) {
  if (!Array.isArray(value) || value.length > MODEL_PERFORMANCE_SOURCE_DIAGNOSTICS.length
      || value.some(row => !row || Object.keys(row).sort().join() !== 'code,count'
        || !MODEL_PERFORMANCE_SOURCE_DIAGNOSTICS.includes(row.code)
        || !Number.isSafeInteger(row.count) || row.count < 1 || row.count > 1_000_000_000)
      || new Set(value.map(row => row.code)).size !== value.length) return null;
  return value.map(row => ({ code: row.code, count: row.count }));
}
export function modelPerformanceSourceDiagnosticHeader(value) {
  const rows = readModelPerformanceSourceDiagnostics(value);
  if (!rows?.length) return null;
  const header = JSON.stringify(rows);
  return Buffer.byteLength(header) <= 1024 ? header : null;
}
export const MODEL_PERFORMANCE_DIAGNOSTICS = Object.freeze([
  'timing_worker_failed', 'timing_scan_failed', 'timing_store_failed',
  'timing_projection_failed', 'timing_snapshot_read_failed',
  'timing_snapshot_invalid', 'timing_snapshot_write_failed',
  'timing_snapshot_scope_mismatch',
  'timing_history_unavailable', 'timing_source_recovery_failed',
  'timing_source_decode_failed', 'timing_source_read_failed', 'timing_source_limit', 'timing_source_unsupported',
  'timing_window_limit',
]);
export const MODEL_PERFORMANCE_SPEED_MODES = Object.freeze(['standard', 'fast', 'ultrafast']);
// Retain at most one roster's worth of exact windows across concurrent readers.
export const MODEL_PERFORMANCE_MAX_WINDOWS = MODEL_PERFORMANCE_PERIODS.length * MODEL_PERFORMANCE_SPEED_MODES.length;
export const modelPerformanceSnapshotKey = (period, speedMode) => `${period}:${speedMode}`;
const DAY = 86_400_000;
const count = value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const exact = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// Closed content-free display data only. Validate worker messages as well as
// disk receipts so future or malformed projections cannot become saved state.
export function isModelPerformanceSnapshot(value) {
  if (!exact(value, ['schemaVersion', 'method', 'status', 'collecting', 'stale', 'updatedAt',
    'period', 'speedMode', 'excludedUnknownTurns', 'interval', 'start', 'end', 'historyProgress', 'models'])
      || value.schemaVersion !== 8 || value.method !== 6 || value.status !== 'ready'
      || typeof value.collecting !== 'boolean' || typeof value.stale !== 'boolean'
      || !MODEL_PERFORMANCE_SPEED_MODES.includes(value.speedMode) || !count(value.excludedUnknownTurns)
      || !MODEL_PERFORMANCE_PERIODS.includes(value.period) || !['day', 'week'].includes(value.interval)
      || !timestamp(value.end) || !(value.start === null || timestamp(value.start) && value.start <= value.end)
      || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
      || new Date(value.updatedAt).toISOString() !== value.updatedAt
      || Date.parse(value.updatedAt) < value.end
      || !(value.historyProgress === null || exact(value.historyProgress, ['checked', 'total'])
        && count(value.historyProgress.checked) && count(value.historyProgress.total)
        && value.historyProgress.checked <= value.historyProgress.total)
      || !Array.isArray(value.models) || value.models.length > CODEX_PERFORMANCE_MODEL_IDS.length) return false;
  const step = value.interval === 'week' ? 7 * DAY : DAY;
  const validPoints = (points, maximum) => {
    if (!Array.isArray(points) || points.length > 2048) return false;
    let previous = -1, total = 0;
    for (const point of points) {
      if (!exact(point, ['at', 'n', 'mean', 'p10', 'p25', 'median', 'p75', 'p90']) || !timestamp(point.at)
          || point.at <= previous || point.at > value.end || (value.start !== null && point.at < value.start - step)
          || !count(point.n) || point.n < 1 || !Number.isFinite(point.median) || point.median < 0
          || point.median > 1e9 || !Number.isFinite(point.mean) || point.mean < 0 || point.mean > 1e9) return false;
      if (point.n < 5 ? [point.p10, point.p25, point.p75, point.p90].some(n => n !== null)
        : ![point.p10, point.p25, point.p75, point.p90].every(Number.isFinite)
          || point.p10 < 0 || point.p10 > point.p25 || point.p25 > point.median
          || point.p75 < point.median || point.p90 < point.p75 || point.p90 > 1e9) return false;
      previous = point.at;
      total += point.n;
    }
    return total === maximum;
  };
  const seen = new Set();
  for (const model of value.models) {
    if (!exact(model, ['id', 'turns', 'speedTurns', 'ttftTurns', 'timedResponses', 'observedResponses', 'speed', 'ttft',
      'toolFreeTurns', 'toolFree'])
        || !CODEX_PERFORMANCE_MODEL_IDS.includes(model.id) || seen.has(model.id)
        || ![model.turns, model.speedTurns, model.ttftTurns, model.observedResponses, model.timedResponses, model.toolFreeTurns].every(count)
        || model.speedTurns > model.turns || model.ttftTurns > model.turns
        || model.speedTurns + model.toolFreeTurns > model.turns
        || model.observedResponses > model.turns * 512 || model.timedResponses > model.observedResponses
        || model.timedResponses < model.speedTurns || model.timedResponses > model.speedTurns * 512
        || !Array.isArray(model.speed) || model.speed.length > 1 || !validPoints(model.ttft, model.ttftTurns)
        || !validPoints(model.toolFree, model.toolFreeTurns)) return false;
    seen.add(model.id);
    for (const series of model.speed) {
      if (!exact(series, ['method', 'points']) || series.method !== 'speed'
          || !validPoints(series.points, model.speedTurns)) return false;
    }
    if (model.speed.length === 0 && model.speedTurns !== 0) return false;
  }
  return true;
}

export const isCompleteModelPerformanceSnapshot = value => isModelPerformanceSnapshot(value)
  && !value.collecting && !value.stale && (value.historyProgress === null
    || value.historyProgress.checked === value.historyProgress.total);

// A finished scan may retain unavailable historical evidence. Persist its
// explicit stale flag; it is never a complete/fresh measurement receipt.
export const isSettledModelPerformanceSnapshot = value => isModelPerformanceSnapshot(value)
  && !value.collecting && (value.historyProgress === null
    || value.historyProgress.checked === value.historyProgress.total);

// Pinned results carry the exact requested end in their key. Their collection
// timestamp may be later, but a stored rolling window must keep its bounds.
export function readModelPerformanceSnapshotEntry(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { requestKey, ...snapshot } = value;
  if (!isModelPerformanceSnapshot(snapshot)) return null;
  if (Object.hasOwn(value, 'requestKey')) {
    if (requestKey !== `${modelPerformanceSnapshotKey(snapshot.period, snapshot.speedMode)}:${snapshot.end}`
        || (snapshot.period !== 'all' && snapshot.start !== Math.max(0, snapshot.end - Number(snapshot.period) * DAY))) return null;
    return { key: requestKey, snapshot };
  }
  return Date.parse(snapshot.updatedAt) === snapshot.end ? { key: modelPerformanceSnapshotKey(snapshot.period, snapshot.speedMode), snapshot } : null;
}

export function modelPerformanceSourceScope(codexHome) {
  return typeof codexHome === 'string' && codexHome.length > 0
    ? createHash('sha256').update(`model-performance-v1\0${resolve(codexHome)}`).digest('hex') : null;
}

export function createModelPerformanceSnapshotStore({ directory, codexHome, now = () => Date.now(), onDiagnostic = () => {} }) {
  // Relative paths are used by in-memory clients/tests and must never create a
  // cache in the working directory. The production composition supplies both.
  if (typeof directory !== 'string' || !isAbsolute(directory)
      || typeof codexHome !== 'string' || !isAbsolute(codexHome)) return null;
  const source = modelPerformanceSourceScope(codexHome);
  let scopeMismatch = false;
  // Rebuild from retained timing evidence. Older writers keep their own files.
  const store = createValidatedSnapshotStore({
    snapshotFile: join(directory, `model-performance-snapshot-v8-${source}.json`),
    schemaVersion: 'local-model-performance-snapshot-v8',
    maximumBytes: 4 * 1024 * 1024,
    now,
    onReadDiagnostic: code => {
      onDiagnostic(scopeMismatch && code === 'snapshot_invalid'
        ? 'timing_snapshot_scope_mismatch' : `timing_${code}`);
    },
    validate: value => {
      scopeMismatch = exact(value, ['source', 'values']) && value.source !== source;
      if (!exact(value, ['source', 'values']) || value.source !== source
          || !Array.isArray(value.values) || value.values.length < 1
          || value.values.length > MODEL_PERFORMANCE_PERIODS.length * MODEL_PERFORMANCE_SPEED_MODES.length + MODEL_PERFORMANCE_MAX_WINDOWS) return false;
      const entries = value.values.map(readModelPerformanceSnapshotEntry);
      return entries.every(entry => entry && isSettledModelPerformanceSnapshot(entry.snapshot))
        && new Set(entries.map(entry => entry.key)).size === entries.length
        && entries.filter(entry => entry.key !== modelPerformanceSnapshotKey(entry.snapshot.period, entry.snapshot.speedMode)).length <= MODEL_PERFORMANCE_MAX_WINDOWS;
    },
  });
  return {
    async read() {
      scopeMismatch = false;
      const receipt = await store.read();
      return receipt ? { values: receipt.snapshot.values, savedAt: receipt.savedAt } : null;
    },
    write(values) { return store.write({ source, values }); },
  };
}
