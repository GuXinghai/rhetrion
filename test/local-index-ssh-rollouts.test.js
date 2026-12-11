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
import { openLocalIndexCalibrationCorpus } from "../src/local-index-calibration.js";
import { buildWeeklyApiIntervals } from "../src/weekly-api-intervals.js";
import { codexPrimaryAllowanceBasis } from "../src/codex-primary-allowance-basis.js";
import { createSshQuotaAdmission, readSshQuotaBindings } from "../src/local-index-ssh-identity.js";
import { commitLocalCollectorState } from "../src/local-collector-state.js";
import { createLocalIndexWriter, openLocalIndexStore, readCommitSeq, readLocalIndexUserVersion,
  readPendingModelRecognitionSources } from "../src/local-index-store.js";
import { readLocalIndexUsage } from "../src/local-index-report.js";
import { readLocalIndexWorkload, readSshQuotaLocalHistory, readWorkloadQuotaEvidence } from "../src/local-index-workload.js";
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
  let moreAppended = false;
  let backfillReads = 0;
  const reader = {
    discover: async () => ({ status: "discovered", sources: [
      { key: unreadableKey, stat: { ...stat, mtime: "1763700000000000010" } },
      ...keys.map(key => ({ key, stat })),
    ] }),
    read: async ({ key, offset, workThrough }) => {
      if (key === unreadableKey) throw Object.assign(new TypeError('Future source state'),
        { code: 'codex_ssh_fact_version_unavailable' });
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
      if (moreAppended && key === keys[0] && offset === 130) return {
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
  const sshPoll = createLocalIndexSshPoller([{ alias: "synthetic-alias", reader }], { now: () => now });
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
    const localFirst = join(root, "local-first.sqlite");
    await refreshLocalIndex({ codexHome, indexFile: localFirst });
    const overlapPage = evidence => createLocalIndexSshPoller([{ alias: "synthetic-overlap", reader: {
      discover: async () => ({ status: "discovered", sources: [{ key: keys[0], stat }] }),
      read: async () => ({ status: "page", stat, offset: 100, bytesRead: 100,
        rows: [{ ...response, evidence }], carry, anchor: "c".repeat(64), deferred: false }),
    } }], { now: () => now });
    await refreshLocalIndex({ codexHome, indexFile: localFirst, sshPoll: overlapPage(evidence) });
    const known = file => {
      const db = openLocalIndexStore(file, { readOnly: true });
      try { return db.prepare(`SELECT m.model_id,t.codex_speed_mode,t.billing_surface
        FROM usage_event u JOIN model m ON m.id=u.model_id JOIN tier_semantics t ON t.id=u.tier_id
        WHERE t.codex_speed_mode='standard'`).all(); }
      finally { db.close(); }
    };
    assert.equal(known(localFirst).length, 1);
    assert.deepEqual(known(localFirst), known(indexFile));
    const conflict = await refreshLocalIndex({ codexHome, indexFile: localFirst,
      sshPoll: overlapPage({ ...evidence, model: "gpt-6.2-sol" }) });
    assert.equal(conflict.status, "refreshed");
    assert.equal(conflict.sshCoverage.status, "partial");
    assert.deepEqual(known(localFirst), known(indexFile), "conflicting model evidence cannot replace accepted evidence");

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
      moreAppended = true;
      const growth = await refreshLocalIndex({ codexHome, indexFile, sshPoll });
      assert.equal(growth.bytesScanned, 50);
      assert.equal(growth.usageEvents, 2);
      assert.equal(read().all.bySpeed.unknown.events, 3);
      assert.equal(read().all.bySpeed.standard.events, 1, "late local evidence enriches the exact remote response once");
      assert.equal(auditRollups(stored), 0);
      assert.equal(auditWorkRollups(stored), 0);
      assert.equal(auditWorkloadBuckets(stored), 0);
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

test("scoped SSH quota receipts survive page splits and revoke without losing retained usage", async t => {
  const root = await mkdtemp(join(tmpdir(), "ssh-quota-admission-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = join(root, "codex");
  await mkdir(codexHome);
  const indexFile = join(root, "index.sqlite"), stateFile = join(root, "collector.sqlite");
  const at = Date.parse("2026-11-21T03:45:00Z"), now = at + 180_000, resetAtMs = at + 86_400_000;
  const scopeId = "synthetic-quota-account", accountScopeToken = createHash("sha256").update(scopeId).digest("hex");
  const quotaRecord = (time, usedPercent) => ({ schemaVersion: "0.3", provider: "openai_codex", kind: "codex_quota_snapshot",
    eventKey: `synthetic-quota-${time}`, observedAt: new Date(time).toISOString(), source: "app_server_read",
    accountScope: { status: "available", version: "openai-account-v1", scopeId },
    windows: [{ planType: "pro", limitId: "codex", slot: "secondary", usedPercent, windowDurationMins: 10080,
      resetsAt: resetAtMs / 1000 }] });
  await commitLocalCollectorState({ stateFile, checkpoint: {}, records: [quotaRecord(at - 60_000, 10), quotaRecord(now, 11)],
    clock: () => now });
  const sessions = join(codexHome, "sessions");
  await mkdir(sessions);
  const localThread = "5e5e5e5e-1000-4000-8000-000000000001";
  const line = (time, type, payload) => JSON.stringify({ timestamp: new Date(time).toISOString(), type, payload }) + "\n";
  const rollQuota = (time, used) => line(time, "event_msg", { type: "token_count", rate_limits: {
    limit_id: "codex", plan_type: "pro", secondary: { used_percent: used, window_minutes: 10080, resets_at: resetAtMs / 1000 },
  } });
  await writeFile(join(sessions, `rollout-2026-11-21T03-43-00-${localThread}.jsonl`),
    line(at - 120_000, "session_meta", { id: localThread, model_provider: "openai" })
      + rollQuota(at - 60_000, 10) + rollQuota(now, 11));
  const key = "a".repeat(64), turnKey = "b".repeat(64), threadKey = "c".repeat(64);
  const evidence = { model: "gpt-6.2-astra", billingSurface: "chatgpt_subscription", tier: "default", effort: null, weeklyQuota: null };
  const carry = { ...evidence, turnKey, threadKey, settingsModel: null, settingsTier: null };
  const stat = { device: "1", inode: "2", mtime: "123", ctime: "123", size: 200 };
  const poller = (alias, responseKey, split, responseAt = at) => createLocalIndexSshPoller([{ alias, reader: {
    discover: async () => ({ status: "discovered", sources: [{ key, stat }] }),
    read: async ({ offset = 0 }) => {
      if (offset === 200) return { status: "unchanged" };
      const end = split && offset === 0 ? 100 : 200;
      return { status: "page", stat, offset: end, bytesRead: end - offset, anchor: "d".repeat(64), carry,
        rows: offset === 0 ? [{ responseKey, threadKey, turnKey, at: responseAt, end: 100, evidence,
          tokens: { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: null,
            output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 } }] : [],
        quota: end === 200 ? [{ plan: "pro", at: responseAt + 1000, turnKey, usedPercent: 11, resetAt: resetAtMs / 1000, end: 200 }] : [] };
    },
  } }], { now: () => now });
  const refresh = (sshPoll, sshQuotaBindings) => refreshLocalIndex({ codexHome, indexFile, sshPoll, sshQuotaBindings });
  const a = poller("host-a", "1".repeat(64), false, at - 21_600_000), b = poller("host-b", "2".repeat(64), true);
  await refresh(a);
  await refresh(b);
  const sources = () => {
    const db = openLocalIndexStore(indexFile, { readOnly: true });
    try { return db.prepare(`SELECT s.id,lower(hex(s.source_local)) AS sourceKey
      FROM source s JOIN ssh_source_origin o ON o.source_id=s.id ORDER BY s.id`).all(); }
    finally { db.close(); }
  };
  const [sourceA, sourceB] = sources();
  const binding = { alias: "host-b", sourceKey: sourceB.sourceKey, accountScopeToken, planType: "pro",
    resetAtMs, fromMs: at - 5000, throughMs: at + 5000 };
  const bindings = readSshQuotaBindings(JSON.stringify([binding]), ["host-b"]);
  const local = await readSshQuotaLocalHistory({ stateFile, bindings, nowMs: now });
  assert.equal(local.accountScopeToken, accountScopeToken);
  const qualify = (id, claims, scope = local) => {
    const db = openLocalIndexStore(indexFile, { readOnly: true });
    try { return createSshQuotaAdmission(db, { ...scope, bindings: claims })(id, 100, at); }
    finally { db.close(); }
  };
  assert.equal(qualify(sourceB.id, bindings), null, "the pending page has not supplied same-turn quota evidence");
  await refresh(b, bindings);
  const checked = openLocalIndexStore(indexFile, { readOnly: true });
  try {
    assert.equal(checked.prepare("SELECT used_percent FROM ssh_quota_receipt WHERE source_id=?").get(sourceB.id).used_percent, 11);
  } finally { checked.close(); }
  assert.deepEqual(qualify(sourceB.id, bindings), { planType: "pro", resetAtMs });
  assert.equal(qualify(sourceA.id, bindings), null);
  assert.equal(qualify(sourceA.id, [{ ...binding, sourceKey: sourceA.sourceKey }]), null, "an alias does not adopt older source keys");
  assert.equal(qualify(sourceB.id, bindings, { ...local, accountScopeToken: "f".repeat(64) }), null);
  const calibration = await openLocalIndexCalibrationCorpus({ indexFile, endMs: now, stateFile, sshQuotaBindings: bindings });
  assert.ok(calibration);
  try {
    const flags = [];
    await calibration.forEachRetainedUsage(row => { flags.push(row.weeklyApiOrigin.sshQuotaUnattributed); });
    assert.deepEqual(flags, [true, false]);
    const weekly = await buildWeeklyApiIntervals({ corpus: calibration, endMs: now,
      generation: calibration.commitSeq, fingerprint: `generation-v2-${"a".repeat(64)}` });
    assert.equal(weekly.rows.reduce((total, row) => total + row.usageEvents, 0), 1);
  } finally { calibration.dispose(); }
  const quotaEvidence = await readWorkloadQuotaEvidence({ stateFile, fromMs: at - 60_000, nowMs: now });
  const readWorkload = sshQuotaBindings => readLocalIndexWorkload({ indexFile, nowMs: now, quotaEvidence,
    liveSinceMs: at - 60_000, sourceFresh: true, accountScopeToken, sshQuotaBindings, timeZone: "UTC",
    quotaWindows: [{ limitId: "codex", durationMinutes: 10080, planType: "pro", usedPercent: 11,
      resetAt: new Date(resetAtMs).toISOString(), observedAt: new Date(now).toISOString() }],
    capacity: { status: "available", planScope: { planType: "pro" }, accountScopeToken,
      computedAt: new Date(at - 60_000).toISOString(), selectedScenario: "unresolved_as_standard",
      scenarios: { unresolved_as_standard: { medianCapacityUsd: 100, cohortId: "a".repeat(64),
        basisId: codexPrimaryAllowanceBasis("unresolved_as_standard").basisId } } },
  });
  assert.ok(readWorkload(bindings).comparison.expectedPp > 0);
  const revoked = await refresh(null, []);
  assert.equal(revoked.unchanged, false);
  assert.equal(qualify(sourceB.id, []), null);
  assert.equal(readWorkload([]).comparison.expectedPp, null);
  const db = openLocalIndexStore(indexFile, { readOnly: true });
  try {
    assert.equal(db.prepare(`SELECT count(*) AS n FROM usage_event u
      JOIN ssh_source_origin o ON o.source_id=u.source_id`).get().n, 2);
  }
  finally { db.close(); }
});

test("SSH replacement keeps committed responses and resumes from the replacement cursor after restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "ssh-index-replacement-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = join(root, "codex");
  await mkdir(codexHome);
  const indexFile = join(root, "index.sqlite");
  const now = Date.parse("2026-11-21T03:45:00Z");
  const key = "a".repeat(64);
  const threadKey = "b".repeat(64);
  const evidence = { model: "gpt-6.2-astra", tier: null, effort: "high", billingSurface: "unknown", weeklyQuota: null };
  const carry = { ...evidence, threadKey, turnKey: "c".repeat(64), settingsModel: null, settingsTier: null };
  const response = { responseKey: "d".repeat(64), threadKey, at: now - 1000, end: 100,
    tokens: { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: null,
      output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 }, evidence };
  const oldStat = { device: "1", inode: "2", ctime: "4", mtime: "1763700000000000000", size: 100 };
  const newStat = { ...oldStat, inode: "3", size: 180 };
  let clock = now;
  let discoveryFails = false;
  let replaced = false;
  let conflicting = false;
  const readOffsets = [];
  const reader = {
    discover: async () => discoveryFails ? { status: "transport_unavailable" }
      : { status: "discovered", sources: [{ key, stat: replaced ? newStat : oldStat }] },
    read: async ({ offset = 0, previous }) => {
      readOffsets.push([offset, previous?.inode ?? null]);
      if (!replaced) return { status: "page", stat: oldStat, offset: 100, bytesRead: 100, rows: [response],
        carry, anchor: "1".repeat(64), deferred: false };
      if (previous?.inode === "2") return { status: "replaced" };
      if (offset === 0) {
        const row = { ...response, end: 80 };
        if (conflicting) row.at--;
        return { status: "page", stat: newStat, offset: 80, bytesRead: 80, rows: [row],
          carry, anchor: "2".repeat(64), deferred: true };
      }
      if (offset === 80) {
        return { status: "page", stat: newStat, offset: 180, bytesRead: 100,
          rows: [{ ...response, responseKey: "e".repeat(64), end: 180 }], carry,
          anchor: "3".repeat(64), deferred: false };
      }
      return { status: "unchanged", bytesRead: 0 };
    },
  };
  const poller = () => createLocalIndexSshPoller([{ alias: "synthetic-replacement", reader }], { now: () => clock });
  const run = sshPoll => refreshLocalIndex({ codexHome, indexFile, sshPoll });
  assert.equal((await run(poller())).usageEvents, 1);
  replaced = true;
  conflicting = true;
  assert.equal((await run(poller())).sshCoverage.status, "partial");
  const legacy = openLocalIndexStore(indexFile, { readOnly: true });
  try { assert.equal(readLocalIndexUserVersion(legacy), 16); }
  finally { legacy.close(); }
  conflicting = false;
  assert.equal((await run(poller())).sshCoverage.status, "partial");
  const continued = await run(poller());
  assert.equal(continued.usageEvents, 1);
  assert.equal(continued.sshCoverage.status, "no_reported_gap");
  assert.deepEqual(readOffsets, [[0, null], [100, "2"], [0, null], [100, "2"], [0, null], [80, "3"]]);
  const stablePoller = poller();
  assert.equal((await run(stablePoller)).usageEvents, 0);
  clock += 60_000;
  discoveryFails = true;
  assert.equal((await run(stablePoller)).sshCoverage.status, "partial");
  const oldInventory = await run(stablePoller);
  assert.equal(oldInventory.status, "refreshed");
  assert.deepEqual(oldInventory.sshCoverage,
    { status: "partial", deferred: 1, lastSuccessfulDiscoveryAtMs: now });
  assert.deepEqual(readOffsets.at(-1), [180, "3"]);
  const database = openLocalIndexStore(indexFile, { readOnly: true });
  try {
    assert.equal(readLocalIndexUserVersion(database), 16);
    assert.equal(database.prepare("SELECT count(*) AS n FROM ssh_source_origin WHERE registration_key IS NOT NULL").get().n, 2);
    const rows = database.prepare(`SELECT s.presence,s.scanned_bytes,count(u.source_id) AS events
      FROM source s LEFT JOIN usage_event u ON u.source_id=s.id GROUP BY s.id ORDER BY s.id`).all();
    assert.deepEqual(rows.map(row => [row.presence, row.scanned_bytes, row.events]),
      [["absent", 100, 1], ["present", 180, 1]]);
  } finally {
    database.close();
  }
});
