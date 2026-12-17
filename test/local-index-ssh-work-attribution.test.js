import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { mkdir, mkdtemp, writeFile } from "./helpers/windows-source-fixture.js";
import { refreshLocalIndex } from "../src/local-index-refresh.js";
import { createLocalIndexSshPoller } from "../src/local-index-ssh-rollouts.js";
import { createLocalIndexWriter, hasLocalIndexResponseWork, openLocalIndexStore, repairProvisional } from "../src/local-index-store.js";
import { readLocalIndexWorkUsage } from "../src/local-index-work-usage.js";

test("an exact late local copy attributes one retained SSH response to the same worktree", async t => {
  const root = await mkdtemp(join(tmpdir(), "ssh-work-context-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = join(root, "codex");
  const sessionDir = join(codexHome, "sessions");
  await mkdir(codexHome);
  await mkdir(sessionDir);
  const early = join(root, "early.sqlite");
  const late = join(root, "late.sqlite");
  const at = Date.parse("2026-11-21T03:45:00Z");
  const now = at + 86_400_000;
  const thread = "10000000-0000-4000-8000-000000000001";
  const responseId = "synthetic-response";
  const threadKey = createHash("sha256").update("codex-ssh-thread/v1\0").update(thread).digest("hex");
  const responseKey = createHash("sha256").update("codex-response-usage/v1\0")
    .update(JSON.stringify([thread, responseId])).digest("hex");
  const tokens = { input_tokens: 500, cached_input_tokens: 200, cache_write_input_tokens: null,
    output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 600 };
  const sourceKey = "a".repeat(64);
  const stat = { device: "1", inode: "2", ctime: "4", mtime: "1763700000000000000", size: 100 };
  const evidence = { model: "gpt-6.2-astra", tier: "default", effort: "high", billingSurface: "unknown", weeklyQuota: null };
  const carry = { ...evidence, threadKey, turnKey: "e".repeat(64), settingsModel: null, settingsTier: null };
  const reader = {
    discover: async () => ({ status: "discovered", sources: [{ key: sourceKey, stat }] }),
    read: async ({ offset }) => offset === undefined
      ? { status: "page", stat, offset: 100, bytesRead: 100, carry, anchor: "c".repeat(64), deferred: false,
        rows: [{ responseKey, threadKey, at, end: 100, tokens, evidence }] }
      : { status: "unchanged", bytesRead: 0 },
  };
  const sshPoll = createLocalIndexSshPoller([{ alias: "synthetic-alias", reader }], { now: () => now });
  const refresh = indexFile => refreshLocalIndex({ codexHome, indexFile, sshPoll, workerCount: 1 });
  const cwd = join(root, "synthetic-worktree");
  const localFile = join(sessionDir, "rollout-2026-11-21T03-43-00-" + thread + ".jsonl");
  const entries = [
    { timestamp: new Date(at - 2000).toISOString(), type: "session_meta", payload: { id: thread, model_provider: "openai", cwd } },
    { timestamp: new Date(at - 1000).toISOString(), type: "turn_context",
      payload: { turn_id: "synthetic-turn", model: evidence.model, service_tier: "standard", cwd } },
    { timestamp: new Date(at).toISOString(), type: "token_usage_record",
      payload: { thread_id: thread, turn_id: "synthetic-turn", response_id: responseId, usage: tokens, turn_token_usage: tokens } },
  ].map(record => JSON.stringify(record) + "\n");
  const inspect = async indexFile => {
    const database = openLocalIndexStore(indexFile, { readOnly: true });
    try {
      const work = await readLocalIndexWorkUsage({ database, indexFile, codexHome, nowMs: now,
        resolveProject: async path => path === cwd
          ? { worktree: "synthetic-tree", worktreeName: "Synthetic tree" } : null });
      const cells = Object.values(work.periods.all.snapshots).flatMap(snapshot => snapshot.cells);
      const usage = database.prepare("SELECT source_id, source_offset, account_scope_id, session_id FROM usage_event").all();
      return { cells, usage };
    } finally { database.close(); }
  };

  await refresh(late);
  const remote = await inspect(late);
  assert.equal(remote.usage.length, 1);
  assert.deepEqual(remote.cells[0].worktrees, ["unassigned"]);
  assert.deepEqual(remote.cells[0].projects, ["ssh-remote"]);

  await writeFile(localFile, entries.join(""));
  await refresh(late);
  await refresh(early);
  const repaired = await inspect(late);
  const local = await inspect(early);
  assert.deepEqual(repaired.usage, remote.usage, "the SSH fact keeps its physical origin and account");
  assert.equal(local.usage.length, 1);
  assert.deepEqual(local.cells.flatMap(cell => cell.worktrees), ["synthetic-tree"]);
  assert.deepEqual(repaired.cells.flatMap(cell => cell.worktrees), ["synthetic-tree"]);
  assert.equal(repaired.cells[0].events, 1);
  assert.deepEqual(repaired.cells.flatMap(cell => cell.projects), ["unassigned"]);
  assert.equal(repaired.cells[0].tokens, remote.cells[0].tokens);
  // The local copy also supplies model evidence missing in the remote fact.
  assert.equal(remote.cells[0].costUsdExact, null);
  assert.equal(repaired.cells[0].costUsdExact, local.cells[0].costUsdExact);
  assert.equal(repaired.cells[0].costUsdExact, "0.00648");
  assert.deepEqual(repaired.cells[0].threads, local.cells[0].threads);
  assert.equal((await refresh(late)).unchanged, true);

  // Forced source retreat models a failed or replayed local suffix. The remote
  // response remains available, but that uncommitted witness stops qualifying.
  const database = openLocalIndexStore(late);
  try {
    assert.equal(hasLocalIndexResponseWork(database), true);
    const writer = createLocalIndexWriter(database);
    writer.begin();
    const witness = database.prepare("SELECT source_id, source_offset FROM response_work_context").get();
    database.prepare("UPDATE source SET scanned_bytes=? WHERE id=?").run(witness.source_offset - 1, witness.source_id);
    writer.commit();
  } finally { database.close(); }
  const retreated = await inspect(late);
  assert.deepEqual(retreated.usage, remote.usage);
  assert.deepEqual(retreated.cells[0].worktrees, ["unassigned"]);
  assert.deepEqual(retreated.cells[0].projects, ["ssh-remote"]);
  const cleaned = openLocalIndexStore(late);
  try {
    repairProvisional(cleaned);
    assert.equal(cleaned.prepare("SELECT COUNT(*) AS n FROM response_work_context").get().n, 0);
    assert.equal(cleaned.prepare("SELECT COUNT(*) AS n FROM usage_event").get().n, 1);
  } finally { cleaned.close(); }
});
