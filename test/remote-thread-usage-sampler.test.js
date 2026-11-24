import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createRemoteThreadUsageSampler } from "../src/application/remote-thread-usage-sampler.js";
import { createRemoteThreadUsageStore } from "../src/platform/remote-thread-usage-store.js";
import {
  diffCodexThreadUsage, isCodexThreadUsageProjection, isCodexThreadUsageSeriesKey,
} from "../src/providers/codex/account.js";

const START = Date.parse("2026-11-21T00:00:00Z");
const INTERVAL = 15 * 60_000;
const SERIES = "a".repeat(64);

function createStore(database, { initialize = false } = {}) {
  return createRemoteThreadUsageStore(database, { initialize, isSeriesKey: isCodexThreadUsageSeriesKey,
    validateUsage: isCodexThreadUsageProjection, diffUsage: diffCodexThreadUsage });
}

function usage(totalTokens) {
  return {
    status: "available",
    counters: { estimatedUsageCreditsMicros: 30, estimatedUsageUsdMicros: null, nativeUsageUsdMicros: null },
    groups: [{ model: "gpt-6.2-astra", speed: "fast", reasoningEffort: "high",
      counters: { estimatedUsageCreditsMicros: 30, netNewInputTokens: null, cachedInputTokens: null,
        inputTokens: null, outputTokens: null, totalTokens } }],
  };
}

function intervalCount(database) {
  return database.prepare("SELECT count(*) AS count FROM remote_usage_interval").get().count;
}

test("polling skips calls before the deadline and only changed usage advances the accounting revision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-usage-synthetic-"));
  const file = join(dir, "usage.db");
  let database = new DatabaseSync(file);
  let now = START;
  let reads = 0;
  let tokens = 100;
  let disconnected = false;
  function sampler(store) {
    return createRemoteThreadUsageSampler({ store, clock: () => now, readUsage: async (key) => {
      assert.equal(key, SERIES);
      reads++;
      if (disconnected) throw new Error("synthetic disconnect");
      return usage(tokens);
    } });
  }
  try {
    let store = createStore(database, { initialize: true });
    let poller = sampler(store);
    assert.deepEqual(await poller.poll(SERIES), { status: "baseline" });
    assert.deepEqual(await poller.poll(SERIES), { status: "not_due", nextPollAtMs: START + INTERVAL });
    assert.equal(reads, 1);

    now = START + INTERVAL;
    assert.deepEqual(await poller.poll(SERIES), { status: "unchanged" });
    assert.equal(store.readCheckpoint(SERIES).observedAtMs, now);
    assert.equal(store.readRevision(), 0);
    assert.equal(intervalCount(database), 0);

    now = START + 2 * INTERVAL;
    disconnected = true;
    assert.deepEqual(await poller.poll(SERIES), { status: "unavailable", reason: "request_unavailable" });
    assert.equal((await poller.poll(SERIES)).status, "not_due");
    assert.equal(reads, 3);
    assert.equal(store.readCheckpoint(SERIES).observedAtMs, START + INTERVAL);

    database.close();
    database = new DatabaseSync(file);
    store = createStore(database);
    poller = sampler(store);
    disconnected = false;
    now = START + 3 * INTERVAL;
    tokens = 150;
    const result = await poller.poll(SERIES);
    assert.equal(result.status, "changed");
    assert.equal(result.fromMs, START + INTERVAL);
    assert.equal(result.throughMs, now);
    assert.equal(result.groups[0].counters.totalTokens, 50);
    assert.equal(store.readRevision(), 1);
    assert.equal(intervalCount(database), 1);
    const keptInterval = store.readIntervals(SERIES, { afterMs: now - INTERVAL, throughMs: now });
    assert.equal(keptInterval.intervals.length, 1);
    assert.equal(keptInterval.intervals[0].fromMs, START + INTERVAL);
    assert.equal(keptInterval.intervals[0].groups[0].counters.totalTokens, 50);
    assert.equal(keptInterval.nextAfterMs, null);
    assert.deepEqual(store.readIntervals(SERIES, { afterMs: START, throughMs: now - 1 }),
      { intervals: [], nextAfterMs: null });
    assert.equal((await poller.poll(SERIES)).status, "not_due");
    assert.equal(reads, 4);
  } finally {
    if (database.isOpen) database.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("store rejects a stale worker and rolls back both facts and checkpoint on an interrupted commit", () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.throws(() => createStore(database), { code: "remote_usage_store_incompatible" });
    const store = createStore(database, { initialize: true });
    assert.throws(() => createStore(database, { initialize: true }), { code: "remote_usage_store_not_empty" });
    const first = { seriesKey: SERIES, observedAtMs: START, usage: usage(100) };
    const second = { seriesKey: SERIES, observedAtMs: START + INTERVAL, usage: usage(130) };
    assert.equal(store.commitSample(first, null).status, "baseline");
    assert.deepEqual(store.commitSample(second, null), { status: "concurrent_update" });
    assert.throws(() => store.commitSample({ ...second, usage: { ...second.usage, preview: "synthetic-field" } }, START),
      { code: "remote_usage_sample_invalid" });

    database.exec(`CREATE TEMP TRIGGER synthetic_abort BEFORE UPDATE ON remote_usage_revision
      BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
    assert.throws(() => store.commitSample(second, START), /synthetic failure/u);
    assert.equal(intervalCount(database), 0);
    assert.equal(store.readRevision(), 0);
    assert.deepEqual(store.readCheckpoint(SERIES), first);
    database.exec("DROP TRIGGER synthetic_abort");
    assert.equal(store.commitSample(second, START).status, "changed");
    assert.equal(store.commitSample(second, START).status, "concurrent_update");
    assert.equal(intervalCount(database), 1);
  } finally {
    database.close();
  }
});

test("polling keeps one read per series, bounds concurrent reads and skips commit after cancellation", async () => {
  const database = new DatabaseSync(":memory:");
  const controller = new AbortController();
  const store = createStore(database, { initialize: true });
  const other = "b".repeat(64);
  const pending = new Map();
  const poller = createRemoteThreadUsageSampler({ store, clock: () => START,
    readUsage: (key) => new Promise((resolve) => pending.set(key, resolve)) });
  try {
    const first = poller.poll(SERIES, { signal: controller.signal });
    const second = poller.poll(other);
    assert.deepEqual(await poller.poll(SERIES), { status: "busy" });
    assert.deepEqual(await poller.poll("c".repeat(64)), { status: "busy" });
    controller.abort();
    pending.get(SERIES)(usage(100));
    pending.get(other)(usage(150));
    await assert.rejects(first, { name: "AbortError" });
    assert.deepEqual(await second, { status: "baseline" });
    assert.equal(store.readCheckpoint(SERIES), null);
    assert.equal(store.readCheckpoint(other).usage.groups[0].counters.totalTokens, 150);
  } finally {
    database.close();
  }
});

test("interval reads are scoped and page by committed observation time", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const store = createStore(database, { initialize: true });
    const other = "b".repeat(64);
    store.commitSample({ seriesKey: other, observedAtMs: START, usage: usage(90) }, null);
    store.commitSample({ seriesKey: other, observedAtMs: START + 1, usage: usage(91) }, START);
    store.commitSample({ seriesKey: SERIES, observedAtMs: START, usage: usage(100) }, null);
    for (let offset = 1; offset <= 130; offset++) {
      store.commitSample({ seriesKey: SERIES, observedAtMs: START + offset, usage: usage(100 + offset) }, START + offset - 1);
    }
    const first = store.readIntervals(SERIES, { afterMs: START, throughMs: START + 130 });
    assert.equal(first.intervals.length, 128);
    assert.equal(first.nextAfterMs, START + 128);
    const second = store.readIntervals(SERIES, { afterMs: first.nextAfterMs, throughMs: START + 130 });
    assert.deepEqual(second.intervals.map((entry) => entry.throughMs), [START + 129, START + 130]);
    assert.equal(second.nextAfterMs, null);
  } finally {
    database.close();
  }
});
