import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { mkdtemp, mkdir, writeFile } from "./helpers/windows-source-fixture.js";
import { refreshLocalIndex } from "../src/local-index-refresh.js";
import { createLocalIndexSshPoller } from "../src/local-index-ssh-rollouts.js";
import { createLocalIndexAccountingScan } from "../src/local-index-accounting-cache.js";
import { createLocalIndexWriter, openLocalIndexStore, readCommitSeq, readPendingModelRecognitionSources } from "../src/local-index-store.js";
import { readLocalIndexUsage } from "../src/local-index-report.js";
import { readLocalIndexWorkload } from "../src/local-index-workload.js";
import { auditRollups } from "../src/local-index-rollup.js";
import { auditWorkRollups } from "../src/local-index-work-rollup.js";
import { auditWorkloadBuckets } from "../src/local-index-workload-bucket.js";

test("SSH responses are shared by usage and workload, and replay leaves the generation unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "ssh-local-index-"));
  const codexHome = join(root, "codex");
  const indexFile = join(root, "index.sqlite");
  const now = Date.parse("2026-11-21T03:45:00Z");
  const keys = ["a".repeat(64), "b".repeat(64)];
  const unreadableKey = "9".repeat(64);
  const stat = { device: "1", inode: "2", ctime: "4", mtime: "1763700000000000000", size: 100 };
  const threadId = "10000000-0000-4000-8000-000000000001";
  const threadKey = createHash("sha256").update("codex-ssh-thread/v1\0").update(threadId).digest("hex");
  const evidence = { model: "gpt-6.2-astra", tier: "default", effort: "high", billingSurface: "unknown", weeklyQuota: null };
  const carry = { ...evidence, threadKey, turnKey: "e".repeat(64), settingsModel: null, settingsTier: null };
  const responseId = "synthetic-response";
  const response = { responseKey: createHash("sha256").update("codex-response-usage/v1\0")
    .update(JSON.stringify([threadId, responseId])).digest("hex"), threadKey,
    at: now - 120_000, end: 100, tokens: { input_tokens: 500, cached_input_tokens: 200,
      cache_write_input_tokens: null, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 }, evidence };
  let appended = false;
  let sharedAppend = false;
  let backfillReads = 0;
  const reader = {
    discover: async () => ({ status: "discovered", sources: [
      { key: unreadableKey, stat: { ...stat, mtime: "1763700000000000010" } },
      ...keys.map(key => ({ key, stat })),
    ] }),
    read: async ({ key, offset, workThrough }) => {
      if (key === unreadableKey) return { status: "unavailable" };
      if (workThrough !== null) {
        assert.equal(workThrough, 100);
        assert.equal(offset, undefined);
        backfillReads++;
        return { status: "page", stat, offset: 100, bytesRead: 100, rows: [], carry,
          anchor: "c".repeat(64), deferred: false, work: [
            { taskKey: "d".repeat(64), at: now - 300_000, end: 40, kind: "start", durationMs: null },
            { taskKey: "d".repeat(64), at: now - 60_000, end: 90, kind: "complete", durationMs: 240_000 },
          ] };
      }
      if (offset === undefined) return { status: "page", stat, offset: 100, bytesRead: 100,
        rows: [response], carry, anchor: "c".repeat(64), deferred: false };
      if (appended && key === keys[0] && offset === 100) return {
        status: "page", stat: { ...stat, size: 130 }, offset: 130, bytesRead: 30,
        rows: [{ ...response, responseKey: "f".repeat(64), end: 130 }], carry, anchor: "c".repeat(64), deferred: false,
      };
      if (sharedAppend && key === keys[0] && offset === 130) return {
        status: "page", stat: { ...stat, size: 180 }, offset: 180, bytesRead: 50, carry,
        anchor: "c".repeat(64), deferred: false,
        rows: [
          { ...response, responseKey: "1".repeat(64), end: 150 },
          { ...response, responseKey: "2".repeat(64), end: 160, evidence: { ...evidence, tier: null } },
          { ...response, responseKey: "3".repeat(64), end: 180, evidence: { ...evidence, billingSurface: "openai_api" } },
        ],
      };
      return { status: "unchanged", bytesRead: 0 };
    },
  };
  const sshPoll = createLocalIndexSshPoller([{ alias: "synthetic-alias", reader }], {
    now: () => now,
    quotaProof: { fromMs: now - 150_000, throughMs: now - 30_000, resetAt: now / 1000 + 3600, plan: "pro" },
  });
  function read() {
    const database = openLocalIndexStore(indexFile, { readOnly: true });
    try {
      return { generation: readCommitSeq(database),
        facts: database.prepare("SELECT COUNT(*) AS n FROM usage_event").get().n,
        workFacts: database.prepare("SELECT COUNT(*) AS n FROM work_lifecycle_fact").get().n,
        attributed: database.prepare("SELECT COUNT(*) AS n FROM usage_event u JOIN account_scope a ON a.id=u.account_scope_id WHERE a.reason='ssh_weekly_match'").get().n,
        all: readLocalIndexUsage(database, { nowMs: now }).usage.find(item => item.id === "all") };
    } finally {
      database.close();
    }
  }
  try {
    await mkdir(codexHome);
    assert.equal((await refreshLocalIndex({ codexHome, indexFile, sshPoll })).usageEvents, 1);
    const first = read();
    assert.equal(first.facts, 1);
    assert.equal(first.attributed, 0, "proof without matching local observations cannot assign quota");
    const firstLoad = readLocalIndexWorkload({ indexFile, nowMs: now, sourceFresh: true });
    assert.equal(firstLoad.sourceGeneration, first.generation);
    assert.ok(firstLoad.current.usdPerHour > 0);
    const stable = await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(stable.unchanged, true);
    assert.equal(stable.bytesScanned, 0);
    assert.deepEqual(read(), first);
    const legacy = openLocalIndexStore(indexFile);
    try {
      legacy.prepare("UPDATE source SET lineage_json=json_remove(lineage_json,'$.workVersion') WHERE id=(SELECT source_id FROM usage_event LIMIT 1)").run();
    } finally { legacy.close(); }
    const replay = await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(replay.bytesScanned, 100);
    assert.equal(replay.usageEvents, 0);
    assert.equal(replay.unchanged, false, "work-only changes must invalidate the workload projection");
    assert.equal(backfillReads, 1);
    const backfilled = read();
    assert.equal(backfilled.workFacts, 2);
    assert.equal(backfilled.facts, 1);
    assert.ok(backfilled.generation > first.generation);
    assert.equal(readLocalIndexWorkload({ indexFile, nowMs: now, sourceFresh: true }).coverage.workMs, 240_000);
    const afterReplay = await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(afterReplay.unchanged, true);
    assert.equal(afterReplay.bytesScanned, 0);
    assert.equal(backfillReads, 1);
    appended = true;
    const growth = await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(growth.bytesScanned, 30);
    assert.equal(growth.usageEvents, 1);
    assert.equal(read().facts, 2);
    assert.notDeepEqual(read().all, first.all);
    assert.equal(readLocalIndexWorkload({ indexFile, nowMs: now, sourceFresh: true }).current.usdPerHour,
      2 * firstLoad.current.usdPerHour);
    const records = [
      { timestamp: new Date(response.at - 2000).toISOString(), type: "session_meta", payload: { id: threadId, model_provider: "openai" } },
      { timestamp: new Date(response.at - 1000).toISOString(), type: "turn_context",
        payload: { turn_id: "synthetic-turn", model: "gpt-6.2-astra", service_tier: "standard" } },
      { timestamp: new Date(response.at).toISOString(), type: "token_usage_record",
        payload: { thread_id: threadId, turn_id: "synthetic-turn", response_id: responseId,
          usage: response.tokens, turn_token_usage: response.tokens } },
    ];
    const sessionDir = join(codexHome, "sessions");
    await mkdir(sessionDir);
    const localFile=join(sessionDir, "rollout-2026-11-21T03-43-00-" + threadId + ".jsonl");
    const line = record => JSON.stringify(record) + "\n";
    await writeFile(localFile, records.map(line).join(""));
    await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(read().facts, 2, "the same physical response in a later local rollout counts once");

    const legacyLine = line({ timestamp: new Date(response.at + 1500).toISOString(), type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: response.tokens, last_token_usage: response.tokens } } });
    const legacyContext = line({ timestamp: new Date(response.at + 1000).toISOString(), type: "turn_context",
      payload: { turn_id: "synthetic-legacy-turn", model: "gpt-6.2-astra" } });
    const priorLocal = records.map(line).join("") + legacyContext + legacyLine;
    await writeFile(localFile, priorLocal);
    await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    const hasHeldOverlap = () => readLocalIndexWorkload({ indexFile, nowMs: now }).errors
      .some(error => error.code === "workload_history_incomplete");
    assert.equal(hasHeldOverlap(), true, "ambiguous historical usage must remain visible as a coverage gap");
    await writeFile(localFile, priorLocal + line({ timestamp: new Date(response.at + 2000).toISOString(),
      type: "event_msg", payload: { type: "task_complete", turn_id: "synthetic-legacy-turn", duration_ms: 1000 } }));
    await refreshLocalIndex({ codexHome, indexFile, sshPoll });
    assert.equal(hasHeldOverlap(), true, "a later work-only suffix must not erase the earlier hold");

    const stored = openLocalIndexStore(indexFile);
    try {
      const writer = createLocalIndexWriter(stored);
      const seenAt = value => new Date(value).toISOString();
      const declaredSpeedBaselines = [{ mode: "fast", firstSeenAt: seenAt(now - 15 * 60_000), lastSeenAt: seenAt(now - 1) }];
      const without = readLocalIndexUsage(stored, { nowMs: now }).usage;
      assert.deepEqual(readLocalIndexUsage(stored, { nowMs: now, declaredSpeedBaselines }).usage, without,
        "local mode must not change unknown SSH speed in an otherwise whole bucket");
      const scan = createLocalIndexAccountingScan({ indexFile });
      for (const delivery of ["onUsage", "onUsageGroup"]) {
        const admitted = [];
        await scan({ startAt: seenAt(now - 30 * 60_000), endAt: seenAt(now), declaredSpeedBaselines,
          [delivery]: value => { admitted.push(value); } });
        assert.equal(admitted.length, 2);
        assert.ok(admitted.every(value => value.skipLocalSpeedDeclaration === true));
      }
      const sharedPoller = createLocalIndexSshPoller([{ alias: "synthetic-alias", reader }],
        { now: () => now, sharedSubscription: true });
      const correction = await refreshLocalIndex({ codexHome, indexFile, sshPoll: sharedPoller });
      assert.equal(correction.unchanged, false);
      assert.equal(correction.usageEvents, 0);
      assert.equal(correction.bytesScanned, 0);
      const priced = read().all;
      assert.equal(priced.events, 2);
      assert.equal(priced.bySpeed.standard.events, 2);
      assert.equal(priced.speedApiPriceEquivalentUsdExact, priced.apiPriceEquivalentUsdExact);
      assert.equal(auditRollups(stored), 0);
      assert.equal(auditWorkRollups(stored), 0);
      assert.equal(auditWorkloadBuckets(stored), 0);
      const stableCorrection = await refreshLocalIndex({ codexHome, indexFile, sshPoll: sharedPoller });
      assert.equal(stableCorrection.unchanged, true);
      assert.deepEqual(read().all, priced);
      sharedAppend = true;
      const sharedGrowth = await refreshLocalIndex({ codexHome, indexFile, sshPoll: sharedPoller });
      assert.equal(sharedGrowth.bytesScanned, 50);
      assert.equal(sharedGrowth.usageEvents, 2);
      assert.equal(read().all.bySpeed.standard.events, 3);
      assert.equal(read().all.bySpeed.unknown.events, 1);
      writer.begin();
      const unknown = writer.internModel("unknown", "missing");
      stored.prepare("UPDATE usage_event SET model_id = ?").run(unknown);
      writer.commit();
      assert.deepEqual([...readPendingModelRecognitionSources(stored)], [],
        "the local file reparser must not queue SSH-only sources it cannot read");
    } finally { stored.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
