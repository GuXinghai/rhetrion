import { mkdir, mkdtemp, writeFile } from "./helpers/windows-source-fixture.js";
import test from "node:test";
import assert from "node:assert/strict";
import { open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { populateCheckpointedCodexSources } from "../src/codex-export-checkpoint-scan.js";
import { exportCompatibilityTuple } from "../src/export-contract.js";
import { deriveParticipantId, deriveModelFingerprint } from "../src/export-identity.js";
import { createExportResourceGuard } from "../src/export-resource-policy.js";
import { createCodexExportSourcePlan } from "../src/export-source-plan.js";
import {
  localExportSourcePipeline,
  localExportWorkspace,
  localSafeRecords,
} from "../src/local-node-runtime.js";
import { stableJson } from "../src/storage.js";
import { extractRolloutUsage } from "../src/local-index-extract.js";

const { createLocalExportWorkspace } = localExportSourcePipeline.controller;
const { buildExportWorkspaceDescriptor, createExportWorkspace } =
  localExportWorkspace;
const { scanCodexSafeRecords, summarizeActivityMarkerPlan } = localSafeRecords;

const SECRET = Buffer.alloc(32, 81);
const START_AT = "2026-07-24T11:55:00.000Z";
const END_AT = "2026-07-24T12:10:00.000Z";
const PRIVATE_CHECKPOINT_CANARIES = Object.freeze([
  "PRIVATE_PARENT", "PRIVATE_CHILD", "PRIVATE_PARENT_TASK", "PRIVATE_TOOL_1", "PRIVATE_TOOL_2",
  "ordinary private-looking text without a scanner needle", "await tools.spawn_agent({})",
  "private-response-thread-canary", "private-response-turn-canary", "private-response-root-canary",
  "private-root-turn-canary", "private-response-canary",
]);

function usage({ input, cached = 0, cacheWrite = 0, output = 0, reasoning = 0, total }) {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: cacheWrite,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total ?? input + output,
  };
}

function tokenCount(timestamp, total, last, usedPercent, explicitModel = undefined) {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      ...(explicitModel === undefined ? {} : { model: explicitModel }),
      info: { total_token_usage: total, last_token_usage: last },
      rate_limits: {
        limit_id: "codex",
        plan_type: "pro",
        primary: { used_percent: usedPercent, window_minutes: 300, resets_at: 1784912400 },
        secondary: { used_percent: usedPercent / 2, window_minutes: 10080, resets_at: 1785430800 },
      },
    },
  });
}

async function fixture({ replayTool = false, responseRecords = false, responseOnly = false, compressed = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-equivalence-"));
  const home = join(root, "codex-home");
  const sessions = join(home, "sessions");
  await mkdir(sessions, { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });

  // Tier records are deliberately not in timestamp order. A preceding
  // future-dated standard setting blocks older tiers for the first usage;
  // the second usage can observe that standard setting.
  const parent = [
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.000Z", type: "session_meta", payload: { id: "PRIVATE_PARENT" } }),
    // Current Codex appends same-thread metadata updates (for example, git or
    // memory-mode changes) instead of rewriting the canonical head record.
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.001Z", type: "session_meta", payload: { id: "PRIVATE_PARENT", memory_mode: "enabled" } }),
    "",
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.010Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
    JSON.stringify({
      timestamp: "2026-07-24T12:00:00.020Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: null,
        rate_limits: {
          limit_id: "codex",
          limit_name: "Codex allowance",
          primary: null,
          secondary: null,
          credits: { has_credits: true, unlimited: false, balance: null },
          individual_limit: null,
          spend_control_reached: false,
          plan_type: "pro",
          rate_limit_reached_type: null,
        },
      },
    }),
    JSON.stringify({ timestamp: "2026-07-24T12:02:00.000Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "standard" } } }),
    JSON.stringify({ timestamp: "2026-07-24T12:01:00.000Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "priority" } } }),
    JSON.stringify({ timestamp: "2026-07-24T12:01:01.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "PRIVATE_PARENT_TASK" } }),
    JSON.stringify({ timestamp: "2026-07-24T12:01:10.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "PRIVATE_TOOL_1" } }),
    tokenCount("2026-07-24T12:01:30.000Z", usage({ input: 100, cached: 40, output: 20, reasoning: 8, total: 120 }), usage({ input: 100, cached: 40, output: 20, reasoning: 8, total: 120 }), 11.2),
    // A malformed non-accounting record remains a safe diagnostic. Malformed
    // accounting records are covered separately and poison the export.
    '{"timestamp":"2026-07-24T12:01:40.000Z","type":"response_item","payload":{"type":"function_call"',
    "ordinary private-looking text without a scanner needle",
    JSON.stringify({ timestamp: "2026-07-24T12:02:10.000Z", type: "response_item", payload: { type: "shell_call", call_id: "PRIVATE_TOOL_2" } }),
    tokenCount("2026-07-24T12:02:30.000Z", usage({ input: 160, cached: 60, output: 35, reasoning: 11, total: 195 }), usage({ input: 60, cached: 20, output: 15, reasoning: 3, total: 75 }), 14.6, 42),
    // Missing component fields exercise the component-presence contract.
    tokenCount("2026-07-24T12:03:00.000Z", { input_tokens: 190, total_tokens: 225 }, { input_tokens: 30, total_tokens: 30 }, 16.4),
    JSON.stringify({ timestamp: "2026-07-24T12:03:01.000Z", type: "event_msg", payload: { type: "task_complete", turn_id: "PRIVATE_PARENT_TASK" } }),
  ];
  const child = [
    JSON.stringify({ timestamp: "2026-07-24T12:03:10.000Z", type: "session_meta", payload: { id: "PRIVATE_CHILD", forked_from_id: "PRIVATE_PARENT" } }),
    JSON.stringify({ timestamp: "2026-07-24T12:03:10.010Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
    // Exact replay of the parent's final cumulative snapshot.
    tokenCount("2026-07-24T12:03:11.000Z", { input_tokens: 190, total_tokens: 225 }, { input_tokens: 30, total_tokens: 30 }, 16.4),
    ...(replayTool ? [
      JSON.stringify({ timestamp: "2026-07-24T12:02:10.000Z", type: "response_item", payload: { type: "shell_call", call_id: "PRIVATE_TOOL_2" } }),
    ] : []),
    JSON.stringify({ timestamp: "2026-07-24T12:03:20.000Z", type: "response_item", payload: { type: "custom_tool_call", name: "exec", input: "await tools.spawn_agent({})" } }),
    tokenCount("2026-07-24T12:04:00.000Z", { input_tokens: 240, total_tokens: 280 }, { input_tokens: 50, total_tokens: 55 }, 19.8),
  ];
  if (responseRecords) {
    const response = { thread_id: "private-response-thread-canary", turn_id: "private-response-turn-canary",
      session_id: "private-response-root-canary", root_turn_id: "private-root-turn-canary", response_id: "private-response-canary",
      usage: usage({ input: 1000 }), turn_token_usage: usage({ input: 2000 }), thread_token_usage: usage({ input: 3000 }) };
    for (const records of [parent, child]) {
      if (responseOnly) {
        for (let index = records.length - 1; index >= 0; index -= 1) {
          if (records[index].includes('"token_count"')) records.splice(index, 1);
        }
      }
      records.splice(2, 0, JSON.stringify({ timestamp: "2026-07-24T12:00:00.002Z", type: "token_usage_record", payload: response }));
      records.push(JSON.stringify({ timestamp: "2026-07-24T12:04:01.000Z", type: "compacted", payload: { latest_token_usage_record: response } }));
      records.push(JSON.stringify({ timestamp: "2026-07-24T12:04:02.000Z", type: "token_usage_record", payload: response }));
    }
  }
  const contents = (records) => compressed
    ? zlib.zstdCompressSync(Buffer.from(`${records.join("\n")}\n`))
    : `${records.join("\n")}\n`;
  const suffix = compressed ? ".jsonl.zst" : ".jsonl";
  await writeFile(join(sessions, `rollout-2026-07-24T12-00-00-parent${suffix}`), contents(parent));
  await writeFile(join(sessions, `rollout-2026-07-24T12-03-10-child${suffix}`), contents(child));
  return { root, home };
}

function canonicalEnvelopes(envelopes) {
  return envelopes
    .map((item) => ({ recordType: item.recordType, record: item.record }))
    .sort((left, right) => stableJson(left).localeCompare(stableJson(right)));
}

async function legacyResult(home) {
  const records = [];
  const result = await scanCodexSafeRecords({
    startAt: START_AT,
    endAt: END_AT,
    codexHome: home,
    secret: SECRET,
    onRecord(envelope) {
      records.push(envelope);
    },
  });
  return { records: canonicalEnvelopes(records), diagnostics: result.diagnostics.codes };
}

function workspaceEnvelopes(workspace) {
  const recordTypeForFamily = {
    usageEvents: "usageEvent",
    quotaSnapshots: "quotaSnapshot",
    activityMarkers: "activityMarker",
  };
  return canonicalEnvelopes([...workspace.iterateRecords()].map((item) => ({
    recordType: recordTypeForFamily[item.family],
    record: item.record,
  })));
}

async function checkpointRecordsFixture(records, { additionalRecords = [], ...options } = {}) {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-tier-"));
  const home = join(root, "codex");
  await mkdir(join(home, "sessions"), { recursive: true });
  await writeFile(join(home, "sessions", `rollout-2026-07-24T12-00-00-${records[0].payload.id}.jsonl`),
    records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  for (const [index, source] of additionalRecords.entries()) {
    await writeFile(join(home, "sessions", `rollout-2026-07-24T12-01-0${index}-${source[0].payload.id}_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index}.jsonl`),
      source.map((record) => JSON.stringify(record)).join("\n") + "\n");
  }
  try {
    return await checkpointResult({ root, home, label: "synthetic", maximumLinesPerBatch: 1, ...options });
  } finally {
    await rm(root, { recursive: true });
  }
}

test("checkpoint response tiers stay captured at the request across later settings and resume", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  for (const capturedTier of ["priority", undefined]) {
    const result = await checkpointRecordsFixture([
      { timestamp, type: "session_meta", payload: { id: "synthetic-tier-thread" } },
      { timestamp, type: "turn_context", payload: { turn_id: "synthetic-tier-turn", model: "gpt-5.6-sol",
        ...(capturedTier === undefined ? {} : { service_tier: capturedTier }) } },
      { timestamp, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "default" } } },
      { timestamp, type: "token_usage_record", payload: { thread_id: "synthetic-tier-thread", turn_id: "synthetic-tier-turn",
        response_id: "synthetic-tier-response", usage: usage({ input: 10 }), turn_token_usage: usage({ input: 10 }) } },
    ], { interruptAfterBatch: 6 });
    const events = result.records.filter((item) => item.recordType === "usageEvent");
    assert.equal(events.length, 1);
    assert.equal(events[0].record.speedMode, capturedTier === undefined ? "unknown" : "fast");
  }
});

test('legacy, response and compaction exports retain the exact private model fingerprint across resume', async () => {
  const privateSubject = 'synthetic internal model /private/model-canary';
  const later = 'synthetic later model /private/later-canary';
  const stamp = second => `2026-07-24T12:00:${String(second).padStart(2, '0')}.000Z`;
  for (const kind of ['legacy', 'response', 'compaction']) {
    // Compaction's reviewed bounded receipt accepts scalar model labels only.
    const subject = kind === 'compaction' ? 'synthetic-unreviewed-model' : privateSubject;
    const root = await mkdtemp(join(tmpdir(), 'safe-model-subject-'));
    const home = join(root, 'codex');
    await mkdir(join(home, 'sessions'), { recursive: true });
    const owner = 'synthetic-private-model-owner', turn = 'synthetic-private-model-turn';
    const context = second => ({ timestamp: stamp(second), type: 'turn_context', payload: { turn_id: turn, model: subject } });
    const receipt = { timestamp: stamp(3), type: 'token_usage_record', payload: {
      thread_id: owner, turn_id: turn, response_id: 'synthetic-private-model-response',
      usage: usage({ input: 100 }), turn_token_usage: usage({ input: 100 }) } };
    const records = [{ timestamp: stamp(0), type: 'session_meta', payload: { id: owner } },
      ...(kind === 'compaction' ? [receipt,
        { timestamp: stamp(4), type: 'compacted', payload: { compaction_response_id: receipt.payload.response_id,
          latest_token_usage_record: receipt.payload, resume_metadata: { previous_turn_settings: { model: subject } } } },
        context(5)] : [context(1),
        ...(kind === 'response' ? [{ timestamp: stamp(2), type: 'event_msg', payload: {
          type: 'thread_settings_applied', thread_settings: { model: later } } }, receipt]
          : [JSON.parse(tokenCount(stamp(3), usage({ input: 100 }), usage({ input: 100 }), 1))])]),
    ];
    await writeFile(join(home, 'sessions', 'rollout-2026-07-24T12-00-00-model.jsonl'), records.map(JSON.stringify).join('\n') + '\n');
    try {
      const legacy = await legacyResult(home);
      for (const interruptAfterBatch of [3, records.length + 3]) {
        const saved = await checkpointResult({ root, home, label: `${kind}-${interruptAfterBatch}`,
          maximumLinesPerBatch: 1, interruptAfterBatch, additionalPrivateCanaries: [subject, later] });
        assert.deepEqual(saved.records, legacy.records, kind);
        const events = saved.records.filter(row => row.recordType === 'usageEvent');
        assert.equal(events.length, 1, kind);
        assert.equal(events[0].record.modelId, 'unknown');
        assert.equal(events[0].record.modelFingerprint, deriveModelFingerprint(SECRET, subject), kind);
        assert.equal(stableJson(saved.records).includes(subject), false);
        assert.equal(stableJson(saved.records).includes(later), false);
        assert.deepEqual(saved.privateCanariesPresent, []);
      }
    } finally { await rm(root, { recursive: true }); }
  }
});

test('checkpoint explicit model clearing preserves subsequent legacy quantity across resume', async () => {
  const timestamp = '2026-07-24T12:00:01.000Z';
  const result = await checkpointRecordsFixture([
    { timestamp, type: 'session_meta', payload: { id: 'synthetic-cleared-model' } },
    { timestamp, type: 'turn_context', payload: { model: 'gpt-5.6-sol', effort: 'high' } },
    JSON.parse(tokenCount('2026-07-24T12:00:02.000Z', usage({ input: 100 }), usage({ input: 100 }), 1)),
    { timestamp: '2026-07-24T12:00:03.000Z', type: 'turn_context', payload: { model: null, effort: null } },
    JSON.parse(tokenCount('2026-07-24T12:00:04.000Z', usage({ input: 200 }), usage({ input: 100 }), 2)),
  ], { interruptAfterBatch: 4 });
  const events = result.records.filter(row => row.recordType === 'usageEvent');
  assert.equal(events.length, 2);
  assert.deepEqual(events.map(row => row.record.totalInputContextTokens), [100, 100]);
  assert.deepEqual(events.map(row => row.record.modelId), ['gpt-5.6-sol', 'unknown']);
});

test('fork context proof survives a null model and checkpoint resume without treating settings as context', async () => {
  const parent = 'synthetic-context-proof-parent', child = 'synthetic-context-proof-child';
  const stamp = second => `2026-07-24T12:00:${String(second).padStart(2, '0')}.000Z`;
  const records = [
    { timestamp: stamp(0), type: 'session_meta', payload: { id: child, forked_from_id: parent } },
    { timestamp: stamp(1), type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.6-sol' } } },
    JSON.parse(tokenCount(stamp(2), usage({ input: 200 }), usage({ input: 100 }), 2)),
    { timestamp: stamp(3), type: 'turn_context', payload: { model: null } },
    JSON.parse(tokenCount(stamp(4), usage({ input: 300 }), usage({ input: 100 }), 3)),
  ];
  const parentRecords = [
    { timestamp: stamp(0), type: 'session_meta', payload: { id: parent } },
    { timestamp: stamp(0), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    JSON.parse(tokenCount(stamp(0), usage({ input: 100 }), usage({ input: 100 }), 1)),
  ];
  const result = await checkpointRecordsFixture(records, { additionalRecords: [parentRecords], interruptAfterBatch: 7 });
  const events = result.records.filter(row => row.recordType === 'usageEvent');
  assert.equal(events.length, 2, 'parent usage and the proven child turn, never the settings-only prefix');
  assert.deepEqual(events.map(row => row.record.totalInputContextTokens), [100, 100]);
  assert(events.some(row => row.record.modelId === 'unknown'));
  const quota = result.records.filter(row => row.recordType === 'quotaSnapshot');
  assert.equal(quota.length, 4, 'independent quota from the null-model context is retained');
});

test('checkpoint context ownership and observation time survive resume without hiding exact quantities', async () => {
  const owner = 'synthetic-checkpoint-owner', foreign = 'synthetic-checkpoint-foreign';
  const stamp = second => `2026-07-24T12:00:${String(second).padStart(2, '0')}.000Z`;
  const result = await checkpointRecordsFixture([
    { timestamp: stamp(0), type: 'session_meta', payload: { id: owner } },
    { timestamp: stamp(0), type: 'turn_context', payload: { thread_id: foreign, model: 'gpt-5.6-terra' } },
    { timestamp: stamp(0), type: 'event_msg', payload: { type: 'task_started', thread_id: foreign, turn_id: 'synthetic-foreign-task' } },
    JSON.parse(tokenCount(stamp(1), usage({ input: 100 }), usage({ input: 100 }), 1)),
    { timestamp: stamp(50), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    JSON.parse(tokenCount(stamp(10), usage({ input: 200 }), usage({ input: 100 }), 2)),
  ], { interruptAfterBatch: 5 });
  const events = result.records.filter(row => row.recordType === 'usageEvent');
  assert.deepEqual(events.map(row => row.record.modelId), ['unknown', 'unknown']);
  assert.deepEqual(events.map(row => row.record.totalInputContextTokens), [100, 100]);
  assert.equal(result.openTasks, 0);
});

test('checkpoint declaration conflicts and older updates keep their time boundary across atomic resume', async () => {
  const stamp = second => `2026-07-24T12:00:${String(second).padStart(2, '0')}.000Z`;
  const context = (second, model, service_tier) => ({ timestamp: stamp(second), type: 'turn_context', payload: { model, service_tier } });
  const token = (second, input) => JSON.parse(tokenCount(stamp(second), usage({ input }), usage({ input: 100 }), input / 100));
  const records = [
    { timestamp: stamp(0), type: 'session_meta', payload: { id: 'synthetic-time-merge' } },
    context(10, 'gpt-5.6-sol', 'priority'), context(5, 'gpt-5.6-terra', 'default'), token(11, 100),
    context(10, 'gpt-5.6-terra', 'default'), token(12, 200),
    context(10, 'gpt-5.6-sol', 'priority'), token(13, 300),
    context(14, 'gpt-5.6-sol', 'priority'), token(15, 400),
  ];
  const complete = await checkpointRecordsFixture(records);
  for (const interruptAfterBatch of [5, 15, 17]) {
    const resumed = await checkpointRecordsFixture(records, { interruptAfterBatch });
    assert.deepEqual(resumed.records, complete.records);
  }
  const events = complete.records.filter(row => row.recordType === 'usageEvent')
    .sort((a, b) => a.record.eventTime.localeCompare(b.record.eventTime));
  assert.deepEqual(events.map(row => row.record.totalInputContextTokens), [100, 100, 100, 100]);
  assert.deepEqual(events.map(row => row.record.modelId), ['gpt-5.6-sol', 'unknown', 'unknown', 'gpt-5.6-sol']);
  assert.deepEqual(events.map(row => row.record.speedMode), ['fast', 'unknown', 'unknown', 'fast']);
});

test('foreign legacy counters and quota do not affect own or anonymous checkpoint baselines after resume', async () => {
  const owner = 'synthetic-checkpoint-counter-owner';
  const stamp = second => `2026-07-24T12:00:${String(second).padStart(2, '0')}.000Z`;
  const foreign = JSON.parse(tokenCount(stamp(3), usage({ input: 10000 }), usage({ input: 10000 }), 61));
  foreign.payload.thread_id = 'synthetic-checkpoint-parent';
  const conflicted = JSON.parse(tokenCount(stamp(4), usage({ input: 20000 }), usage({ input: 20000 }), 80));
  Object.assign(conflicted.payload, { thread_id: owner, thread_settings: { thread_id: 'synthetic-checkpoint-parent' } });
  const own = JSON.parse(tokenCount(stamp(5), usage({ input: 300 }), null, 3));
  own.payload.thread_id = owner;
  const records = [
    { timestamp: stamp(0), type: 'session_meta', payload: { id: owner } },
    { timestamp: stamp(1), type: 'turn_context', payload: { model: 'gpt-5.6-sol' } },
    JSON.parse(tokenCount(stamp(2), usage({ input: 100 }), usage({ input: 100 }), 1)),
    foreign, conflicted, own, JSON.parse(tokenCount(stamp(6), usage({ input: 400 }), null, 4)),
  ];
  const complete = await checkpointRecordsFixture(records);
  const resumed = await checkpointRecordsFixture(records, { interruptAfterBatch: 11 });
  assert.deepEqual(resumed.records, complete.records);
  const events = complete.records.filter(row => row.recordType === 'usageEvent')
    .sort((a, b) => a.record.eventTime.localeCompare(b.record.eventTime));
  assert.deepEqual(events.map(row => row.record.totalInputContextTokens), [100, 200, 100]);
  const quota = complete.records.filter(row => row.recordType === 'quotaSnapshot');
  assert.equal(quota.length, 6);
  assert(quota.every(row => row.record.usedPercent < 5));
});

test("checkpoint legacy tiers cannot read a later setting at the same or an earlier timestamp", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  for (const laterTimestamp of [timestamp, "2026-07-24T12:00:00.000Z"]) {
    const result = await checkpointRecordsFixture([
      { timestamp, type: "session_meta", payload: { id: "synthetic-tier-thread" } },
      { timestamp, type: "turn_context", payload: { model: "gpt-5.6-sol", service_tier: "priority" } },
      JSON.parse(tokenCount(timestamp, usage({ input: 10 }), usage({ input: 10 }), 1)),
      { timestamp: laterTimestamp, type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "default" } } },
    ]);
    const events = result.records.filter((item) => item.recordType === "usageEvent");
    assert.equal(events.length, 1);
    assert.equal(events[0].record.speedMode, "fast");
  }
});

test("checkpoint legacy tiers do not revive older settings after preceding future settings", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  const result = await checkpointRecordsFixture([
    { timestamp, type: "session_meta", payload: { id: "synthetic-future-tier-thread" } },
    { timestamp, type: "turn_context", payload: { model: "gpt-5.6-sol", service_tier: "priority" } },
    { timestamp: "2026-07-24T12:00:03.000Z", type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { service_tier: "default" } } },
    JSON.parse(tokenCount(timestamp, usage({ input: 10 }), usage({ input: 10 }), 1)),
  ]);
  const events = result.records.filter((item) => item.recordType === "usageEvent");
  assert.equal(events.length, 1);
  assert.equal(events[0].record.speedMode, "unknown");
});

test("checkpoint legacy total-only prefixes anchor later deltas without charging unknown history", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  const result = await checkpointRecordsFixture([
    { timestamp, type: "session_meta", payload: { id: "synthetic-total-prefix-thread" } },
    { timestamp, type: "turn_context", payload: { model: "gpt-5.6-sol", service_tier: "priority" } },
    JSON.parse(tokenCount(timestamp, usage({ input: 1000 }), null, 1)),
    JSON.parse(tokenCount("2026-07-24T12:00:02.000Z", usage({ input: 1020 }), null, 2)),
  ], { interruptAfterBatch: 8 });
  const events = result.records.filter((item) => item.recordType === "usageEvent");
  assert.equal(events.length, 1);
  assert.equal(events[0].record.totalInputContextTokens, 20);
  assert.ok(result.diagnostics.some((item) => item.code === "cumulative_prefix_unattributed" && item.count === 1));
});

test("checkpoint refuses a rising cumulative total with regressed components after resume", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  const anchor = usage({ input: 1_000, output: 9_000 });
  const result = await checkpointRecordsFixture([
    { timestamp, type: "session_meta", payload: { id: "synthetic-counter-stream" } },
    { timestamp, type: "turn_context", payload: { model: "gpt-5.6-sol" } },
    JSON.parse(tokenCount(timestamp, anchor, anchor, 1)),
    JSON.parse(tokenCount("2026-07-24T12:00:02.000Z", usage({ input: 0, output: 10_100 }),
      usage({ input: 90, output: 10 }), 2)),
    JSON.parse(tokenCount("2026-07-24T12:00:03.000Z", usage({ input: 100, output: 10_120, total: 10_210 }), null, 3)),
  ], { interruptAfterBatch: 8 });
  const events = result.records.filter((item) => item.recordType === "usageEvent");
  assert.deepEqual(events.map(({ record }) => record.totalInputContextTokens).sort((a, b) => a - b), [90, 1_000]);
  assert.ok(result.diagnostics.some((item) => item.code === "cumulative_prefix_unattributed" && item.count === 1));
});

test("checkpoint compaction recovery uses only independent agreeing prior tier evidence", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  const payload = { thread_id: "synthetic-compactor-thread", turn_id: "synthetic-compactor-turn",
    response_id: "synthetic-compactor-response", usage: usage({ input: 10 }), turn_token_usage: usage({ input: 10 }) };
  for (const priorTier of ["priority", undefined, "default"]) {
    const result = await checkpointRecordsFixture([
      { timestamp, type: "session_meta", payload: { id: payload.thread_id } },
      { timestamp, type: "event_msg", payload: { type: "task_started", turn_id: payload.turn_id } },
      { timestamp, type: "token_usage_record", payload },
      { timestamp, type: "compacted", payload: { compaction_response_id: payload.response_id,
        latest_token_usage_record: payload, resume_metadata: { previous_turn_settings: { model: "gpt-5.6-sol",
          ...(priorTier === undefined ? {} : { service_tier: priorTier }) } } } },
      { timestamp, type: "turn_context", payload: { turn_id: payload.turn_id, model: "gpt-5.6-sol", service_tier: "priority" } },
    ]);
    const events = result.records.filter((item) => item.recordType === "usageEvent");
    assert.equal(events.length, 1);
    assert.equal(events[0].record.modelId, "gpt-5.6-sol");
    assert.equal(events[0].record.speedMode, priorTier === "priority" ? "fast" : "unknown");
  }
});

test("checkpoint cross-source response proofs deduplicate exact copies and reject conflicts before date filtering", async () => {
  const timestamp = "2026-07-24T12:00:01.000Z";
  const records = [
    { timestamp, ordinal: 0, type: "session_meta", payload: { id: "11111111-1111-4111-8111-111111111111", history_mode: "paginated" } },
    { timestamp, type: "turn_context", payload: { turn_id: "synthetic-proof-turn", model: "gpt-5.6-sol", service_tier: "priority" } },
    { timestamp, type: "token_usage_record", payload: { thread_id: "11111111-1111-4111-8111-111111111111", turn_id: "synthetic-proof-turn",
      response_id: "synthetic-proof-response", usage: usage({ input: 10 }), turn_token_usage: usage({ input: 10 }) } },
  ];
  const exact = await checkpointRecordsFixture(records, { additionalRecords: [records], interruptAfterBatch: 8 });
  assert.equal(exact.records.filter((item) => item.recordType === "usageEvent").length, 1);
  const conflicting = structuredClone(records);
  conflicting[2].payload.usage = usage({ input: 11 });
  conflicting[2].payload.turn_token_usage = usage({ input: 11 });
  await assert.rejects(checkpointRecordsFixture(records, { additionalRecords: [conflicting] }),
    { code: "codex_response_usage_identity_conflict" });
  const outside = structuredClone(records);
  outside[2].timestamp = "2026-07-24T12:10:01.000Z";
  for (const [first, second] of [[records, outside], [outside, records]]) {
    await assert.rejects(checkpointRecordsFixture(first, { additionalRecords: [second] }),
      { code: "codex_response_usage_identity_conflict" });
  }
});

test("checkpoint and provider readers exclude foreign-thread response copies across replay and resume", async () => {
  const value = await fixture({ responseRecords: true });
  try {
    const legacy = await legacyResult(value.home);
    assert.equal(legacy.records.filter((item) => item.recordType === "usageEvent").length, 4);
    const checkpointed = await checkpointResult({ ...value, label: "response-records", maximumLinesPerBatch: 1, interruptAfterBatch: 9 });
    assert.deepEqual(checkpointed.records, legacy.records);
    assert.deepEqual(checkpointed.diagnostics, legacy.diagnostics);
    assert.deepEqual(checkpointed.privateCanariesPresent, []);
    assert.equal(JSON.stringify(checkpointed.records).includes("private-response"), false);
  } finally { await rm(value.root, { recursive: true }); }
});

test("foreign-thread-only sources do not become observed zero-token export records", async () => {
  const value = await fixture({ responseRecords: true, responseOnly: true });
  try {
    const legacy = await legacyResult(value.home);
    const checkpointed = await checkpointResult({ ...value, label: "response-only", maximumLinesPerBatch: 1 });
    assert.equal(legacy.records.filter((item) => item.recordType === "usageEvent").length, 0);
    assert.equal(checkpointed.records.filter((item) => item.recordType === "usageEvent").length, 0);
    assert.deepEqual(checkpointed.records, legacy.records);
    assert.deepEqual(checkpointed.privateCanariesPresent, []);
  } finally { await rm(value.root, { recursive: true }); }
});

test('owned response chains include missing ordinary and compaction usage across checkpoint interruption',async()=>{
  const root=await mkdtemp(join(tmpdir(),'response-checkpoint-owned-')),home=join(root,'codex');await mkdir(join(home,'sessions'),{recursive:true});
  const stamp=n=>`2026-07-24T12:00:${String(n).padStart(2,'0')}.000Z`;
  const vector=n=>usage({input:100*n,cached:80*n,output:20*n,reasoning:8*n});
  const response=(n,id,total)=>({timestamp:stamp(n),type:'token_usage_record',payload:{thread_id:'synthetic-owned',turn_id:'synthetic-turn',response_id:id,usage:vector(1),turn_token_usage:vector(total),thread_token_usage:vector(total)}});
  const cp=response(3,'synthetic-compaction',2);
  const records=[{timestamp:stamp(0),type:'session_meta',payload:{id:'synthetic-owned',forked_from_id:'synthetic-ancestor'}},
    {timestamp:stamp(0),type:'session_meta',payload:{id:'synthetic-ancestor',auth_mode:'apikey'}},
    {timestamp:stamp(0),type:'turn_context',payload:{turn_id:'synthetic-turn',model:'gpt-5.6-sol',service_tier:'default'}},
    JSON.parse(tokenCount(stamp(1),vector(1),vector(1),1)),response(2,'synthetic-first',1),cp,
    {timestamp:stamp(4),type:'compacted',payload:{compaction_response_id:cp.payload.response_id,latest_token_usage_record:cp.payload}},
    response(5,'synthetic-missing-ordinary',3),cp];
  await writeFile(join(home,'sessions','rollout-2026-07-24T11-59-00-ancestor.jsonl'),JSON.stringify(records[1])+'\n');
  await writeFile(join(home,'sessions','rollout-2026-07-24T12-00-00-owned.jsonl'),records.map(r=>JSON.stringify(r)).join('\n')+'\n');
  try{const normal=await legacyResult(home),saved=await checkpointResult({root,home,label:'owned',maximumLinesPerBatch:1,interruptAfterBatch:5});
    assert.deepEqual(saved.records,normal.records);const events=saved.records.filter(r=>r.recordType==='usageEvent');assert.equal(events.length,3);assert.equal(events.reduce((n,r)=>n+r.record.totalInputContextTokens,0),300);
  }finally{await rm(root,{recursive:true});}
});

test('orphan fork own receipts and unproved legacy history agree across scanner, index and resumed export', async () => {
  const thread = '11111111-1111-4111-8111-111111111111';
  const parent = '22222222-2222-4222-8222-222222222222';
  const stamp = n => `2026-07-24T12:00:${String(n).padStart(2, '0')}.000Z`;
  const vector = n => usage({ input: 100 * n, cached: 80 * n, output: 20 * n, reasoning: 8 * n });
  const response = (n, owner, turn, id) => ({ timestamp: stamp(n), type: 'token_usage_record',
    payload: { thread_id: owner, turn_id: turn, response_id: id,
      usage: vector(1), turn_token_usage: vector(1) } });
  for (const modern of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), 'orphan-response-parity-'));
    const home = join(root, 'codex');
    const file = join(home, 'sessions', `rollout-2026-07-24T12-00-00-${thread}.jsonl`);
    await mkdir(join(home, 'sessions'), { recursive: true });
    const records = [
      { timestamp: stamp(0), type: 'session_meta', payload: { id: thread, forked_from_id: parent } },
      { timestamp: stamp(0), type: 'session_meta', payload: { id: parent, auth_mode: 'apikey' } },
      { timestamp: stamp(1), type: 'turn_context', payload: { turn_id: 'synthetic-parent-turn', model: 'gpt-5.6-sol' } },
      ...(modern ? [response(2, parent, 'synthetic-parent-turn', 'synthetic-parent-response')] : []),
      JSON.parse(tokenCount(stamp(2), vector(1), vector(1), 12)),
      ...(modern ? [
        { timestamp: stamp(3), type: 'turn_context', payload: { turn_id: 'synthetic-own-turn', model: 'gpt-5.6-sol', service_tier: 'default' } },
        { timestamp: stamp(3), type: 'event_msg', payload: { type: 'task_started', turn_id: 'synthetic-own-turn' } },
        response(4, thread, 'synthetic-own-turn', 'synthetic-own-response'),
        JSON.parse(tokenCount(stamp(4), vector(2), vector(1), 13)),
      ] : []),
    ];
    await writeFile(file, records.map(row => JSON.stringify(row)).join('\n') + '\n');
    let handle;
    try {
      const scanned = await legacyResult(home);
      const saved = await checkpointResult({ root, home, label: modern ? 'modern' : 'legacy',
        maximumLinesPerBatch: 1, interruptAfterBatch: 4 });
      handle = await open(file, 'r');
      const indexed = [];
      await extractRolloutUsage(handle, { size: (await handle.stat()).size, isFork: true,
        onEvent: event => indexed.push(event) });
      for (const result of [scanned, saved]) {
        const events = result.records.filter(row => row.recordType === 'usageEvent');
        assert.equal(events.length, modern ? 1 : 0);
        if (modern) assert.equal(events[0].record.totalInputContextTokens, 100);
      }
      assert.equal(indexed.filter(event => event.components !== null).length, modern ? 1 : 0);
      if (modern) {
        assert.equal(saved.openTasks, 1);
        assert(saved.records.some(row => row.recordType === 'quotaSnapshot'));
        assert(indexed.some(event => event.quota.length > 0));
      }
    } finally {
      await handle?.close();
      await rm(root, { recursive: true });
    }
  }
});

test("compressed parent and child histories retain checkpoint batch/resume parity", {
  skip: typeof zlib.zstdCompressSync !== "function" && "Native Zstd requires Node 22.15 or newer",
}, async () => {
  const value = await fixture({ compressed: true, responseRecords: true });
  try {
    const legacy = await legacyResult(value.home);
    assert.equal(legacy.records.filter((item) => item.recordType === "usageEvent").length, 4);
    const checkpointed = await checkpointResult({ ...value, label: "compressed-resume", maximumLinesPerBatch: 1, interruptAfterBatch: 9 });
    assert.deepEqual(checkpointed.records, legacy.records);
    assert.deepEqual(checkpointed.diagnostics, legacy.diagnostics);
    assert.deepEqual(checkpointed.privateCanariesPresent, []);
  } finally { await rm(value.root, { recursive: true }); }
});

async function checkpointResult({ root, home, label, maximumLinesPerBatch, interruptAfterBatch = null, additionalPrivateCanaries = [] }) {
  const plan = await createCodexExportSourcePlan({ codexHome: home, startAt: START_AT, endAt: END_AT });
  const descriptor = buildExportWorkspaceDescriptor({
    participantId: deriveParticipantId(SECRET),
    createdAt: "2026-07-24T12:10:00.000Z",
    coveredAt: { startAt: START_AT, endAt: END_AT },
    compatibility: exportCompatibilityTuple(),
    sourcePlan: plan,
    activityPlan: summarizeActivityMarkerPlan(SECRET, [], { startAt: START_AT, endAt: END_AT }),
  });
  const workspace = await createExportWorkspace({
    directory: join(root, `workspace-${label}`),
    descriptor,
    sourcePlan: plan,
  });
  try {
    const run = async (failpoint = async () => {}) => populateCheckpointedCodexSources({
      workspace,
      sourcePlan: plan,
      secret: SECRET,
      resourceGuard: createExportResourceGuard({ scope: "export_set" }),
      maximumLinesPerBatch,
      failpoint,
    });
    if (interruptAfterBatch !== null) {
      let committedBatches = 0;
      await assert.rejects(run(async (stage) => {
        if (stage === "after_source_checkpoint_batch" && ++committedBatches === interruptAfterBatch) {
          throw new Error(`interrupted-after-checkpoint-${interruptAfterBatch}`);
        }
      }), new RegExp(`interrupted-after-checkpoint-${interruptAfterBatch}`));
    }
    await run();
    workspace.finalizeScan();
    const databaseBytes = await readFile(workspace.databaseFile);
    return {
      records: workspaceEnvelopes(workspace),
      openTasks:plan.sources.reduce((n,source)=>n+workspace.sourceOpenTaskKeys(source.sourceKey).length,0),
      diagnostics: workspace.scanDiagnostics().codes,
      privateCanariesPresent: [...PRIVATE_CHECKPOINT_CANARIES, ...additionalPrivateCanaries]
        .filter((canary) => databaseBytes.includes(Buffer.from(canary))),
    };
  } finally {
    workspace.close();
  }
}

test('checkpoint task cancellation shares lifecycle validation and survives resume across the terminal',async()=>{
  const stamp='2026-07-24T12:00:01Z';
  for(const [turnId,expected] of [['synthetic-task',0],['another-task',1],['synthetic\u0000task',1]]){
    const result=await checkpointRecordsFixture([
      {timestamp:stamp,type:'session_meta',payload:{id:'synthetic-cancel-thread'}},
      {timestamp:stamp,type:'turn_context',payload:{model:'gpt-5.6-sol'}},
      {timestamp:stamp,type:'event_msg',payload:{type:'task_started',turn_id:'synthetic-task'}},
      {timestamp:'2026-07-24T12:00:02Z',type:'event_msg',payload:{type:'turn_aborted',turn_id:turnId}},
    ],{interruptAfterBatch:3});
    assert.equal(result.openTasks,expected);
    assert.equal(result.diagnostics.some(x=>x.code==='malformed_task_events'),turnId.includes('\u0000'));
  }
});

test("checkpoint scanner has byte-for-byte logical parity with the legacy scanner across batches and resumes", async () => {
  const value = await fixture();
  try {
    const legacy = await legacyResult(value.home);
    const usageEvents = legacy.records.filter((item) => item.recordType === "usageEvent");
    const quotaSnapshots = legacy.records.filter((item) => item.recordType === "quotaSnapshot");
    assert.equal(usageEvents.length, 4, "parent deltas plus one non-replayed child delta");
    assert.equal(quotaSnapshots.length, 8, "two slots for each non-replayed token snapshot");
    assert.deepEqual(legacy.diagnostics, [
      { code: "fork_replay_events_skipped", count: 1 },
      { code: "last_only_events", count: 1 },
      { code: "malformed_lines", count: 1 },
    ]);
    assert.deepEqual(usageEvents.map((item) => item.record.speedMode).sort(), [
      "standard", "standard", "unknown", "unknown",
    ]);
    assert.equal(usageEvents.some((item) => item.record.toolClassCounts.localShell === 1), true);
    assert.equal(usageEvents.some((item) => item.record.toolClassCounts.hostedShell === 1), true);
    assert.equal(usageEvents.some((item) => item.record.toolClassCounts.subagent === 1), true);
    assert.equal(usageEvents.some((item) => item.record.modelRecognition === "missing"), true);
    // Batch size one is the most adversarial line-boundary path.  Separate
    // runs simulate process interruption after tier and record checkpoints.
    const uninterrupted = await checkpointResult({
      ...value,
      label: "uninterrupted",
      maximumLinesPerBatch: 1,
    });
    assert.deepEqual(uninterrupted.records, legacy.records);
    assert.deepEqual(uninterrupted.diagnostics, legacy.diagnostics);
    assert.deepEqual(uninterrupted.privateCanariesPresent, []);

    for (const interruptAfterBatch of [1, 3, 9, 17]) {
      const resumed = await checkpointResult({
        ...value,
        label: `resume-${interruptAfterBatch}`,
        maximumLinesPerBatch: 2,
        interruptAfterBatch,
      });
      assert.deepEqual(resumed.records, legacy.records, `records after checkpoint ${interruptAfterBatch}`);
      assert.deepEqual(resumed.diagnostics, legacy.diagnostics, `diagnostics after checkpoint ${interruptAfterBatch}`);
      assert.deepEqual(resumed.privateCanariesPresent, [], `privacy canaries after checkpoint ${interruptAfterBatch}`);
    }
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test("checkpoint lineage excludes copied parent tool calls from child usage", async () => {
  const value = await fixture({ replayTool: true });
  try {
    const result = await checkpointResult({
      ...value,
      label: "tool-replay",
      maximumLinesPerBatch: 2,
    });
    const usageEvents = result.records.filter((item) => item.recordType === "usageEvent");
    assert.equal(usageEvents.reduce((sum, item) => sum + item.record.toolClassCounts.hostedShell, 0), 1);
    assert.equal(result.diagnostics.some((item) => item.code === "replayed_tool_calls_skipped" && item.count === 1), true);
  } finally {
    await rm(value.root, { recursive: true, force: true });
  }
});

test("checkpoint counter re-anchors survive one-line batches", async () => {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-reanchor-"));
  const home = join(root, "codex-home");
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });
  const lines = [
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.000Z", type: "session_meta", payload: { id: "PRIVATE_REANCHOR" } }),
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.010Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
    tokenCount("2026-07-24T12:01:00.000Z", usage({ input: 100, total: 100 }), usage({ input: 100, total: 100 }), 1),
    tokenCount("2026-07-24T12:02:00.000Z", usage({ input: 1_000, total: 1_000 }), usage({ input: 100, total: 100 }), 2),
    tokenCount("2026-07-24T12:03:00.000Z", usage({ input: 50, total: 50 }), usage({ input: 50, total: 50 }), 3),
    tokenCount("2026-07-24T12:04:00.000Z", usage({ input: 100, total: 100 }), usage({ input: 50, total: 50 }), 4),
  ];
  await writeFile(
    join(home, "sessions", "rollout-2026-07-24T12-00-00-reanchor.jsonl"),
    `${lines.join("\n")}\n`,
  );
  try {
    const legacy = await legacyResult(home);
    const checkpoint = await checkpointResult({
      root,
      home,
      label: "reanchor",
      maximumLinesPerBatch: 1,
    });
    assert.equal(legacy.records.filter((item) => item.recordType === "usageEvent").length, 4);
    assert.deepEqual(checkpoint.records, legacy.records);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("checkpoint scanner streams oversized message text containing tool-like prose", async () => {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-oversized-prose-"));
  const home = join(root, "codex-home");
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });
  const lines = [
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.000Z", type: "session_meta", payload: { id: "PRIVATE_OVERSIZED" } }),
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.010Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
    JSON.stringify({
      timestamp: "2026-07-24T12:00:30.000Z",
      type: "event_msg",
      payload: {
        type: "other",
        unrelatedKind: "function_call",
        content: `${"x".repeat(2_000)} tool_call and literal \"type\":\"function_call\" prose`,
      },
    }),
    tokenCount(
      "2026-07-24T12:01:00.000Z",
      usage({ input: 10, output: 2, total: 12 }),
      usage({ input: 10, output: 2, total: 12 }),
      1,
    ),
  ];
  await writeFile(
    join(home, "sessions", "rollout-2026-07-24T12-00-00-oversized-prose.jsonl"),
    `${lines.join("\n")}\n`,
  );
  try {
    const result = await createLocalExportWorkspace({
      directory: join(root, "workspace"),
      startAt: START_AT,
      endAt: END_AT,
      createdAt: "2026-07-24T12:10:00.000Z",
      codexHome: home,
      secret: SECRET,
      resourceLimits: { maximumLineBytes: 1_000 },
    });
    assert.deepEqual(result.status.recordCounts, {
      usageEvents: 1,
      quotaSnapshots: 2,
      activityMarkers: 0,
    });
    // The initial tier pass also builds the response plan, so this fresh scan
    // reads the oversized line once in tier_scan and once in record_scan.
    assert.equal(result.resourceUsage.counters.oversizedIrrelevantLines, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dense token lines flush at the 1,000-record transaction boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "usage-monitor-checkpoint-dense-"));
  const home = join(root, "codex-home");
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(join(home, "archived_sessions"), { recursive: true });
  const lines = [
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.000Z", type: "session_meta", payload: { id: "PRIVATE_DENSE" } }),
    JSON.stringify({ timestamp: "2026-07-24T12:00:00.001Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } }),
  ];
  for (let index = 1; index <= 334; index += 1) {
    lines.push(tokenCount(
      `2026-07-24T12:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
      usage({ input: index, output: index, total: 2 * index }),
      usage({ input: 1, output: 1, total: 2 }),
      index / 10,
    ));
  }
  await writeFile(join(home, "sessions", "rollout-2026-07-24T12-00-00-dense.jsonl"), `${lines.join("\n")}\n`);
  try {
    const result = await createLocalExportWorkspace({
      directory: join(root, "workspace"),
      codexHome: home,
      secret: SECRET,
      startAt: START_AT,
      endAt: "2026-07-24T13:00:00.000Z",
      createdAt: "2026-07-24T13:00:00.000Z",
    });
    assert.deepEqual(result.status.recordCounts, {
      usageEvents: 334,
      quotaSnapshots: 668,
      activityMarkers: 0,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
