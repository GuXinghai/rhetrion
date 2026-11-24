import assert from "node:assert/strict";
import test from "node:test";
import { CodexAppServerClient, diffCodexThreadUsage } from "../src/providers/codex/account.js";

const THREAD = "019fc8ab-1fb2-7000-8000-000000000123";
const SERIES = "a".repeat(64);
const QUARTER_HOUR = 15 * 60_000;
const START = Date.parse("2026-11-21T00:00:00Z");

function group(model = "gpt-6.2-astra", totalTokens = 100) {
  return { model, speed: "fast", reasoningEffort: "high", estimatedUsageCreditsMicros: 10, totalTokens };
}

function response(groups = [group()]) {
  return { threadUsage: { threadId: THREAD, estimatedUsageCreditsMicros: 30, groups } };
}

async function sample(payload, observedAtMs = START, seriesKey = SERIES) {
  const client = new CodexAppServerClient();
  client.request = async () => payload;
  return { seriesKey, observedAtMs, usage: await client.readThreadUsage(THREAD) };
}

test("thread usage is requested explicitly and projects only bounded accounting fields", async () => {
  const client = new CodexAppServerClient();
  const calls = [];
  client.request = async (...args) => {
    calls.push(args);
    return response([{ ...group(), preview: "synthetic-private-preview" }]);
  };
  assert.deepEqual(await client.readThreadUsage("invalid"), { status: "unavailable", reason: "invalid_thread_id" });
  const usage = await client.readThreadUsage(THREAD);
  await client.readAccountUsage();
  assert.deepEqual(calls, [["account/usage/read", { threadId: THREAD }], ["account/usage/read", {}]]);
  assert.deepEqual(usage, {
    status: "available",
    counters: { estimatedUsageCreditsMicros: 30, estimatedUsageUsdMicros: null, nativeUsageUsdMicros: null },
    groups: [{
      model: "gpt-6.2-astra", speed: "fast", reasoningEffort: "high",
      counters: { estimatedUsageCreditsMicros: 10, netNewInputTokens: null, cachedInputTokens: null,
        inputTokens: null, outputTokens: null, totalTokens: 100 },
    }],
  });
  client.request = async () => { throw Object.assign(new Error("synthetic-private-error"), { code: "request_failed", rpcCode: -32602 }); };
  assert.deepEqual(await client.readThreadUsage(THREAD), { status: "unavailable", reason: "unsupported" });
});

test("an identical or reordered snapshot emits no delta and only changed groups enter a new interval", async () => {
  const astra = group();
  const sol = group("gpt-6.2-sol");
  const first = await sample(response([astra, sol]));
  const unchanged = await sample(response([sol, astra]), START + QUARTER_HOUR);
  assert.deepEqual(diffCodexThreadUsage(null, first), { status: "baseline" });
  assert.deepEqual(diffCodexThreadUsage(first, first), { status: "duplicate" });
  assert.deepEqual(diffCodexThreadUsage(unchanged, first), { status: "out_of_order" });
  assert.deepEqual(diffCodexThreadUsage(first, unchanged), { status: "unchanged" });
  const newer = response([sol, { ...astra, estimatedUsageCreditsMicros: 13, totalTokens: 125 }]);
  newer.threadUsage.estimatedUsageCreditsMicros = 33;
  const changed = await sample(newer, START + 3 * QUARTER_HOUR);
  const delta = diffCodexThreadUsage(unchanged, changed);
  assert.deepEqual(delta, {
    status: "changed", fromMs: START + QUARTER_HOUR, throughMs: START + 3 * QUARTER_HOUR,
    counters: { estimatedUsageCreditsMicros: 3, estimatedUsageUsdMicros: null, nativeUsageUsdMicros: null },
    groups: [{
      model: "gpt-6.2-astra", speed: "fast", reasoningEffort: "high",
      counters: { estimatedUsageCreditsMicros: 3, netNewInputTokens: null, cachedInputTokens: null,
        inputTokens: null, outputTokens: null, totalTokens: 25 },
    }],
  });
  assert.deepEqual(diffCodexThreadUsage(changed, changed), { status: "duplicate" });
  assert.deepEqual(diffCodexThreadUsage(unchanged, { ...changed, observedAtMs: unchanged.observedAtMs }),
    { status: "discontinuous", reason: "conflicting_timestamp" });
});

test("unavailable or incompatible snapshots cannot create remote usage", async () => {
  const first = await sample(response());
  const at = START + QUARTER_HOUR;
  const missing = await sample({ summary: {}, threadUsage: null }, at);
  assert.deepEqual(missing.usage, { status: "unavailable", reason: "thread_usage_missing" });
  assert.deepEqual(diffCodexThreadUsage(first, missing), { status: "unavailable", reason: "sample_unavailable" });
  const wrongThread = response();
  wrongThread.threadUsage.threadId = "019fc8ab-1fb2-7000-8000-000000000124";
  assert.deepEqual((await sample(wrongThread, at)).usage, { status: "unavailable", reason: "thread_mismatch" });
  const unsafe = response();
  unsafe.threadUsage.estimatedUsageCreditsMicros = Number.MAX_SAFE_INTEGER + 1;
  assert.deepEqual((await sample(unsafe, at)).usage, { status: "unavailable", reason: "invalid_counters" });
  assert.deepEqual(diffCodexThreadUsage(first, await sample(response(), at, "b".repeat(64))),
    { status: "discontinuous", reason: "series_changed" });

  for (const groups of [[], [group(), group("gpt-6.2-sol")], [group(), group()],
    [group("unreviewed-synthetic-model")], Array.from({ length: 257 }, () => group())]) {
    assert.deepEqual(diffCodexThreadUsage(first, await sample(response(groups), at)),
      { status: "discontinuous", reason: "group_membership_unproven" });
  }
  for (const groups of [[group("gpt-6.2-astra", 99)], [{ ...group(), outputTokens: 12 }]]) {
    assert.deepEqual(diffCodexThreadUsage(first, await sample(response(groups), at)),
      { status: "discontinuous", reason: "counter_discontinuity" });
  }
});
