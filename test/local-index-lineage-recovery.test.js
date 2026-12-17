import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFile, link, mkdir, readFile, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWorkspace } from "./helpers/local-index-facts.js";
import { refreshLocalIndex } from "../src/local-index-refresh.js";
import { createLocalIndexWriter, openLocalIndexStore } from "../src/local-index-store.js";
import { createCodexLogSources } from "../src/providers/codex/log-sources.js";
import { createLocalCodexLogPorts } from "../src/platform/index.js";
import { readLocalIndexWorkload } from "../src/local-index-workload.js";
import { withStableRolloutSource } from "../src/rollout-source-snapshot.js";

const at = Date.parse("2026-09-01T00:00:00Z");
const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
const line = value => JSON.stringify(value) + "\n";
const meta = (id, ordinal, extra = {}) => ({ ordinal, timestamp: new Date(at).toISOString(), type: "session_meta",
  payload: { id, source: "cli", thread_source: "user", history_mode: "paginated", ...extra } });
const usage = (ordinal, input) => ({ ordinal, timestamp: new Date(at + ordinal * 1000).toISOString(),
  type: "event_msg", payload: { type: "token_count", info: { model: "gpt-5", total_token_usage: {
    input_tokens: input, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: input + 1,
  }, last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1, reasoning_output_tokens: 0, total_tokens: input + 1 } } } });

async function fixture(t) {
  const w = createWorkspace({ files: 1, events: 1, forkFraction: 0 });
  t.after(() => w.cleanup());
  const home = join(w.root, "recovery-codex"), directory = join(home, "sessions");
  await mkdir(directory, { recursive: true });
  const parent = join(directory, `rollout-2026-09-01T00-00-00-${ids[0]}.jsonl`);
  const child = join(directory, `rollout-2026-09-01T00-00-01-${ids[1]}.jsonl`);
  const prefix = line(meta(ids[0], 0)) + line(usage(1, 10));
  await writeFile(parent, prefix);
  await writeFile(child, line(meta(ids[1], 2, { forked_from_id: ids[0], history_base: {
    thread_id: ids[0], end_ordinal_exclusive: 2, end_byte_offset: Buffer.byteLength(prefix),
  } })) + line(usage(3, 20)));
  const indexFile = join(w.state, "recovery.sqlite");
  const options = { codexHome: home, indexFile, secretFile: w.secretFile, workerCount: 1, now: () => at + 60000 };
  const facts = () => {
    const db = openLocalIndexStore(indexFile, { readOnly: true });
    try { return {
      usage: db.prepare("SELECT hex(event_key) AS key, observed_at_ms,total_input_context,tokens_in_uncached FROM usage_event ORDER BY event_key").all(),
      gaps: db.prepare("SELECT reason,repair_status FROM integrity_gap ORDER BY gap_id").all().map(row => ({ ...row })),
      quarantined: db.prepare("SELECT COUNT(*) AS n FROM source WHERE quarantine_code IS NOT NULL").get().n,
    }; } finally { db.close(); }
  };
  await refreshLocalIndex(options);
  return { ...w, home, parent, child, indexFile, options, facts };
}

function legacyQuarantine(f, { admitted = false, mismatchedIdentity = false, sessionId = ids[1], quarantineSize = null } = {}) {
  const db = openLocalIndexStore(f.indexFile), writer = createLocalIndexWriter(db);
  try {
    const row = db.prepare("SELECT s.* FROM source s JOIN session t ON t.id=s.session_id WHERE t.session_uuid=?").get(sessionId);
    const rejectedSize = quarantineSize ?? row.size_bytes;
    writer.begin();
    const count = db.prepare("SELECT COUNT(*) AS n FROM usage_event WHERE source_id=?").get(row.id).n;
    if (!admitted) {
      writer.deleteSourceFacts(row.id);
      db.prepare("UPDATE source SET scanned_bytes=0,size_bytes=?,quarantine_code='codex_rollout_lineage_invalid',lineage_json=NULL WHERE id=?").run(rejectedSize,row.id);
    }
    writer.recordSourceChange({ sourceId: Number(row.id), mode: "quarantine_gap", reason: "codex_rollout_lineage_invalid",
      oldFileId: mismatchedIdentity ? "1:999" : row.file_id, newFileId: row.file_id,
      oldScannedBytes: row.size_bytes, newScannedBytes: 0, oldSizeBytes: row.size_bytes, newSizeBytes: rejectedSize,
      oldEventCount: count, newEventCount: 0, confidence: "bounded", factCounts: [], partitions: [], createdAtMs: at,
      gaps: [{ byteStart: 0, byteEnd: rejectedSize, eventLowerMs: at + 3000, eventUpperMs: at + 3000,
        reason: "codex_rollout_lineage_invalid", confidence: "bounded", createdAtMs: at }] });
    writer.commit();
  } finally { db.close(); }
}

test("a legal parent append during discovery retries without removing child facts or creating gaps", async t => {
  const f = await fixture(t), expected = f.facts(), ports = createLocalCodexLogPorts();
  let inject = true, attempts = 0;
  const scanner = createCodexLogSources({ ...ports, filesystem: { ...ports.filesystem,
    async openReadOnlyNoFollow(path) {
      if (inject && path === f.parent) { inject = false; await appendFile(path, line({ ordinal: 2, type: "synthetic_noop" })); }
      return ports.filesystem.openReadOnlyNoFollow(path);
    },
  } });
  const diagnostics = [];
  await refreshLocalIndex({ ...f.options, onReuseDiagnostic: value => diagnostics.push(value),
    discover: args => { attempts++; return scanner.discoverCodexRolloutInfos(args); } });
  assert.equal(attempts, 2);
  assert.ok(diagnostics.some(value => value.phase === "index" && value.code === "lineage_parent_changed"));
  assert.deepEqual(f.facts(), expected);
});

test("discovery retries are bounded and cancellation preserves the prior facts", async t => {
  const f = await fixture(t), expected = f.facts(); let attempts = 0;
  const alreadyAborted = new AbortController(); alreadyAborted.abort();
  await assert.rejects(refreshLocalIndex({ ...f.options, signal: alreadyAborted.signal }), { code: "codex_log_scan_aborted" });
  assert.deepEqual(f.facts(), expected);
  await assert.rejects(refreshLocalIndex({ ...f.options, discover: async () => {
    attempts++; throw Object.assign(new Error("synthetic change"), { code: "codex_log_source_changed" });
  } }), { code: "codex_rollout_source_changed" });
  assert.equal(attempts, 3); assert.deepEqual(f.facts(), expected);
  const controller = new AbortController();
  await assert.rejects(refreshLocalIndex({ ...f.options, signal: controller.signal, discover: async () => {
    controller.abort(); throw Object.assign(new Error("synthetic change"), { code: "codex_log_source_changed" });
  } }), { name: "AbortError" });
  assert.deepEqual(f.facts(), expected);
});

test("a stable hardlinked parent preserves its dependency history and unrelated usage without gaps", async t => {
  const f = await fixture(t), original = f.facts().usage;
  const independentId = "33333333-3333-4333-8333-333333333333";
  await writeFile(join(f.home, "sessions", `rollout-2026-09-01T00-00-02-${independentId}.jsonl`),
    line(meta(independentId, 0)) + line(usage(1, 40)));
  const peer = join(f.root, "synthetic-preserved-peer");
  await link(f.parent, peer);
  const ports = createLocalCodexLogPorts(); let parentOpens = 0, discoveries = 0;
  const scanner = createCodexLogSources({ ...ports, filesystem: { ...ports.filesystem,
    async openReadOnlyNoFollow(path) {
      if (path === f.parent) parentOpens++;
      return ports.filesystem.openReadOnlyNoFollow(path);
    },
  } });
  const diagnostics = [];
  const options = { ...f.options, onReuseDiagnostic: value => diagnostics.push(value),
    discover: args => { discoveries++; return scanner.discoverCodexRolloutInfos(args); } };
  const refreshed = await refreshLocalIndex(options);
  assert.equal(discoveries, 1);
  assert.ok(parentOpens > 0);
  assert.equal(refreshed.skippedSourceCount, 0);
  assert.ok(!diagnostics.some(value => value.code === "codex_rollout_source_hardlinked"));
  const accepted = f.facts();
  assert.equal(accepted.quarantined, 0);
  assert.deepEqual(accepted.usage.map(row => Number(row.tokens_in_uncached)).sort((a,b) => a-b),
    [...original.map(row => Number(row.tokens_in_uncached)), 40].sort((a,b) => a-b));
  assert.deepEqual(accepted.gaps, []);
  await refreshLocalIndex(options);
  assert.deepEqual(f.facts(), accepted);
  await unlink(peer);
  await refreshLocalIndex(options);
  const repaired = f.facts();
  assert.equal(repaired.quarantined, 0);
  assert.deepEqual(repaired.usage.map(row => Number(row.tokens_in_uncached)).sort((a,b) => a-b),
    [...original.map(row => Number(row.tokens_in_uncached)), 40].sort((a,b) => a-b));
  assert.deepEqual(repaired.gaps, []);
  await refreshLocalIndex(options);
  assert.deepEqual(f.facts(), repaired);
});

test("a noncanonical hardlinked rollout is identified by its checked session metadata", async t => {
  const f = await fixture(t), original = f.facts().usage;
  const legacy = join(f.home, "sessions", "synthetic-legacy.jsonl");
  await writeFile(legacy, line(meta("33333333-3333-4333-8333-333333333333", 0)) + line(usage(1, 40)));
  await link(legacy, join(f.root, "synthetic-legacy-peer"));
  let discoveries = 0;
  const scanner = createCodexLogSources(createLocalCodexLogPorts());
  const result = await refreshLocalIndex({ ...f.options,
    discover: args => { discoveries++; return scanner.discoverCodexRolloutInfos(args); },
  });
  assert.equal(discoveries, 1);
  assert.equal(result.skippedSourceCount, 0);
  assert.deepEqual(f.facts().usage.map(row => Number(row.tokens_in_uncached)).sort((a,b) => a-b),
    [...original.map(row => Number(row.tokens_in_uncached)), 40].sort((a,b) => a-b));
  const accepted = f.facts();
  await refreshLocalIndex(f.options);
  assert.deepEqual(f.facts(), accepted);
});

test("checked replay of an aliased source restores real event times and repairs an undated quarantine", async t => {
  const f = await fixture(t);
  const prefix = line(meta(ids[0], 0)) + line({ ordinal: 1, timestamp: new Date(at).toISOString(),
    type: "turn_context", payload: { model: "gpt-5.1-codex-max" } }) + line(usage(2, 10));
  await writeFile(f.parent, prefix);
  await writeFile(f.child, line(meta(ids[1], 3, { forked_from_id: ids[0], history_base: {
    thread_id: ids[0], end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(prefix),
  } })) + line(usage(4, 20)));
  await refreshLocalIndex(f.options);
  const expected = f.facts().usage;
  const read = () => readLocalIndexWorkload({ indexFile: f.indexFile, nowMs: at + 60000,
    sourceFresh: true, liveSinceMs: at, timeZone: "UTC", declaredSpeedBaselines: [{
      mode: "standard", firstSeenAt: new Date(at).toISOString(), lastSeenAt: new Date(at + 60000).toISOString(),
    }] });
  const baseline = read();
  assert.equal(baseline.current.state, "available");
  await link(f.parent, join(f.root, "synthetic-history-peer"));
  for (const sessionId of ids) legacyQuarantine(f, { sessionId });
  const db = openLocalIndexStore(f.indexFile);
  try { db.exec("UPDATE integrity_gap SET event_lower_ms=NULL,event_upper_ms=NULL"); }
  finally { db.close(); }
  assert.equal(read().current.state, "unknown");
  await refreshLocalIndex(f.options);
  assert.deepEqual(f.facts().usage, expected);
  assert.ok(f.facts().gaps.every(gap => gap.repair_status === "repaired"));
  assert.deepEqual(read().current, baseline.current);
  assert.ok(!read().errors.some(error => error.code === "integrity_gap"));
  const repaired = f.facts();
  await refreshLocalIndex(f.options);
  assert.deepEqual(f.facts(), repaired);
});

test("an alias edit or a link-count change during a held rollout read invalidates the result", async t => {
  const f = await fixture(t), expected = f.facts();
  const peer = join(f.root, "synthetic-mutation-peer");
  await link(f.parent, peer);
  const original = await readFile(peer);
  const metadata = await stat(f.parent);
  const info = { ...metadata, path: f.parent };
  await assert.rejects(withStableRolloutSource(info, async () => {
    await writeFile(peer, Buffer.from(original.toString().replace('"input_tokens":10', '"input_tokens":90')));
    await utimes(peer, new Date(at), new Date(at + 120000));
  }), { code: "codex_rollout_source_changed" });
  await writeFile(peer, original);
  const restored = { ...await stat(f.parent), path: f.parent };
  await assert.rejects(withStableRolloutSource(restored, async () => {
    await link(f.parent, join(f.root, "synthetic-new-peer"));
  }), { code: "codex_rollout_source_changed" });
  assert.deepEqual(f.facts(), expected);
});

test("complete replay repairs a quarantine recorded after growth beyond the previous checkpoint", async t => {
  const f = await fixture(t), expected = f.facts().usage;
  await appendFile(f.parent, line({ ordinal: 2, timestamp: new Date(at + 4000).toISOString(), type: "synthetic_noop" }));
  await link(f.parent, join(f.root, "synthetic-grown-peer"));
  legacyQuarantine(f, { sessionId: ids[0], quarantineSize: (await stat(f.parent)).size });
  const db = openLocalIndexStore(f.indexFile);
  try { db.exec("UPDATE integrity_gap SET event_lower_ms=NULL,event_upper_ms=NULL"); }
  finally { db.close(); }
  await refreshLocalIndex(f.options);
  assert.deepEqual(f.facts().usage, expected);
  assert.equal(f.facts().quarantined, 0);
  assert.ok(f.facts().gaps.every(gap => gap.repair_status === "repaired"));
});

for (const admitted of [false, true]) test(`verified replay repairs a legacy gap with admitted=${admitted} and remains replay-safe`, async t => {
  const f = await fixture(t), expected = f.facts().usage;
  legacyQuarantine(f, { admitted });
  const first = await refreshLocalIndex(f.options);
  assert.deepEqual(f.facts().usage, expected);
  assert.equal(f.facts().quarantined, 0);
  assert.deepEqual(f.facts().gaps, [{ reason: "codex_rollout_lineage_invalid", repair_status: "repaired" }]);
  const again = await refreshLocalIndex(f.options);
  assert.equal(again.bytesScanned, 0); assert.equal(again.usageEvents, 0);
  assert.ok(first.bytesScanned > 0); assert.deepEqual(f.facts().usage, expected);
});

test("a newer physical identity cannot repair an old gap", async t => {
  const f = await fixture(t); legacyQuarantine(f, { mismatchedIdentity: true });
  await refreshLocalIndex(f.options);
  assert.equal(f.facts().quarantined, 0);
  assert.equal(f.facts().gaps[0].repair_status, "open");
});

test("a cancelled replay rolls back fact restoration and gap closure together", async t => {
  const f = await fixture(t); legacyQuarantine(f); const expected = f.facts();
  const controller = new AbortController();
  await assert.rejects(refreshLocalIndex({ ...f.options, signal: controller.signal, onTiming: ({ stage }) => {
    if (stage === "index_extract") controller.abort();
  } }), { code: "local_index_aborted" });
  assert.deepEqual(f.facts(), expected);
  await refreshLocalIndex(f.options); assert.equal(f.facts().gaps[0].repair_status, "repaired");
});

test("a partial tail preserves the gap until a complete replay succeeds", async t => {
  const f = await fixture(t); legacyQuarantine(f);
  await appendFile(f.child, '{"type":"synthetic_noop"');
  await refreshLocalIndex(f.options);
  assert.equal(f.facts().gaps[0].repair_status, "open");
  await appendFile(f.child, '}\n');
  await refreshLocalIndex(f.options);
  assert.equal(f.facts().gaps[0].repair_status, "repaired");
});

test("a stable invalid parent cutoff remains quarantined with an open gap", async t => {
  const f = await fixture(t); legacyQuarantine(f);
  await writeFile(f.parent, line(meta(ids[0], 0)));
  const diagnostics = [];
  await refreshLocalIndex({ ...f.options, onReuseDiagnostic: value => diagnostics.push(value) });
  assert.ok(diagnostics.some(value => value.phase === "index" && value.code === "lineage_cutoff_out_of_bounds"));
  assert.equal(f.facts().quarantined, 1);
  assert.equal(f.facts().gaps[0].repair_status, "open");
});

for (const damage of ["missing_provenance", "unknown_extent", "unrecorded_extent", "different_timestamp", "later_replacement"]) {
  test(`verified replay preserves gaps with ${damage}`, async t => {
    const f = await fixture(t); legacyQuarantine(f);
    const db = openLocalIndexStore(f.indexFile);
    try {
      if (damage === "missing_provenance") db.exec("DELETE FROM source_change WHERE mode='quarantine_gap'");
      if (damage === "unknown_extent") db.exec("UPDATE integrity_gap SET byte_end=NULL");
      if (damage === "unrecorded_extent") db.exec("UPDATE integrity_gap SET byte_end=1");
      if (damage === "different_timestamp") db.exec("UPDATE integrity_gap SET created_at_ms=created_at_ms+1");
      if (damage === "later_replacement") db.exec(`INSERT INTO source_change(commit_seq,source_id,mode,reason,
        old_file_id,new_file_id,old_scanned_bytes,new_scanned_bytes,old_size_bytes,new_size_bytes,
        old_event_count,new_event_count,confidence,created_at_ms)
        SELECT commit_seq,source_id,'source_replace','identity_changed',new_file_id,'1:999',0,0,
          old_size_bytes,new_size_bytes,0,0,'bounded',created_at_ms-1 FROM source_change WHERE mode='quarantine_gap'`);
    } finally { db.close(); }
    await refreshLocalIndex(f.options);
    assert.equal(f.facts().quarantined, 0);
    assert.equal(f.facts().gaps[0].repair_status, "open");
  });
}

test("worker lanes restore quarantined components and publish coverage recovery", async t => {
  const f = await fixture(t), expected = f.facts().usage;
  for (const sessionId of ids) legacyQuarantine(f, { sessionId });
  const before = openLocalIndexStore(f.indexFile, { readOnly: true });
  const previousChange = before.prepare("SELECT MAX(change_id) AS id FROM source_change").get().id;
  before.close();
  const result = await refreshLocalIndex({ ...f.options, workerCount: 2 });
  assert.equal(result.mode, "lanes");
  assert.deepEqual(f.facts().usage, expected);
  assert.equal(f.facts().quarantined, 0);
  assert.ok(f.facts().gaps.every(gap => gap.repair_status === "repaired"));
  const db = openLocalIndexStore(f.indexFile, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM impact_partition WHERE partition_kind='coverage' AND change_id>?").get(previousChange).n, 2);
  } finally { db.close(); }
  assert.equal((await refreshLocalIndex(f.options)).bytesScanned, 0);
});
