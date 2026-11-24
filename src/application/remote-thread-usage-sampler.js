import { isCodexThreadUsageProjection, isCodexThreadUsageSeriesKey } from "../providers/codex/account.js";

const SAMPLE_INTERVAL_MS = 15 * 60_000;
const RETRY_INTERVAL_MS = 60_000;
const MAX_CONCURRENT_READS = 2;
const MAX_RETRY_ENTRIES = 128;

/** Sample one configured, scope-bound series using the supplied provider and store ports. */
export function createRemoteThreadUsageSampler({ store, readUsage, clock = Date.now }) {
  const inFlight = new Set();
  const retryAfter = new Map();

  function deferRetry(seriesKey, nowMs) {
    for (const [key, deadline] of retryAfter) {
      if (deadline <= nowMs) retryAfter.delete(key);
    }
    if (retryAfter.size < MAX_RETRY_ENTRIES) retryAfter.set(seriesKey, nowMs + RETRY_INTERVAL_MS);
  }

  function now() {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - SAMPLE_INTERVAL_MS) {
      throw new TypeError("remote_usage_clock_invalid");
    }
    return value;
  }

  return Object.freeze({
    async poll(seriesKey, { signal } = {}) {
      if (!isCodexThreadUsageSeriesKey(seriesKey)) throw new TypeError("remote_usage_series_invalid");
      signal?.throwIfAborted();
      if (inFlight.has(seriesKey) || inFlight.size >= MAX_CONCURRENT_READS) return { status: "busy" };
      const startedAtMs = now();
      const retryAtMs = retryAfter.get(seriesKey) ?? 0;
      if (startedAtMs < retryAtMs) return { status: "not_due", nextPollAtMs: retryAtMs };
      inFlight.add(seriesKey);
      try {
        const previous = store.readCheckpoint(seriesKey);
        const nextPollAtMs = (previous?.observedAtMs ?? -SAMPLE_INTERVAL_MS) + SAMPLE_INTERVAL_MS;
        if (startedAtMs < nextPollAtMs) return { status: "not_due", nextPollAtMs };

        let usage;
        try {
          usage = await readUsage(seriesKey, { signal });
        } catch {
          signal?.throwIfAborted();
          deferRetry(seriesKey, now());
          return { status: "unavailable", reason: "request_unavailable" };
        }
        signal?.throwIfAborted();
        const observedAtMs = now();
        if (!isCodexThreadUsageProjection(usage)) {
          deferRetry(seriesKey, observedAtMs);
          return { status: "unavailable", reason: "sample_unavailable" };
        }
        const result = store.commitSample({ seriesKey, observedAtMs, usage }, previous?.observedAtMs ?? null);
        if (result.status === "discontinuous" || result.status === "out_of_order") {
          deferRetry(seriesKey, observedAtMs);
        } else {
          retryAfter.delete(seriesKey);
        }
        return result;
      } finally {
        inFlight.delete(seriesKey);
      }
    },
  });
}
