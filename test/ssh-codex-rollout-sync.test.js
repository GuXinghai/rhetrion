import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { syncSshCodexRollout } from "../src/application/ssh-codex-rollout-sync.js";
import { createSshCodexRolloutStaging } from "../src/platform/ssh-codex-rollout-staging.js";

const hostKey = "a".repeat(64);
const firstSource = "b".repeat(64);
const secondSource = "c".repeat(64);
const evidence = { model: "gpt-6.2-astra", tier: "fast", effort: "high", billingSurface: "chatgpt_subscription", weeklyQuota: null };
const carry = { ...evidence, threadKey: "e".repeat(64), turnKey: "0".repeat(64), settingsModel: null, settingsTier: null };
const first = { responseKey: "d".repeat(64), threadKey: "e".repeat(64), at: 1200,
  end: 100, tokens: { input_tokens: 100, cached_input_tokens: 50, cache_write_input_tokens: null,
    output_tokens: 10, reasoning_output_tokens: 5, total_tokens: 110 }, evidence };
const second = { ...first, responseKey: "f".repeat(64), end: 130 };
function page(offset, bytesRead, rows) {
  return { status: "page", offset, bytesRead, verificationBytes: offset - bytesRead, rows,
    stat: { device: "4", inode: "4", size: offset, ctime: String(offset), mtime: String(offset) },
    deferred: false, anchor: "1".repeat(64), carry };
}

test("durable SSH staging resumes at the last byte and unchanged polls perform no writes", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const firstOpen = createSshCodexRolloutStaging(database, { initialize: true });
    const noCursor = { read: async ({ offset }) => {
      assert.equal(offset, undefined);
      return page(100, 100, [first]);
    } };
    assert.deepEqual(await syncSshCodexRollout({ hostKey, sourceKey: firstSource, reader: noCursor, staging: firstOpen }),
      { status: "complete", bytesRead: 100, verificationBytes: 0, inserted: 1 });

    const reopened = createSshCodexRolloutStaging(database);
    const unchanged = { read: async ({ offset }) => {
      assert.equal(offset, 100);
      return { status: "unchanged", bytesRead: 0 };
    } };
    const changesBefore = database.prepare("SELECT total_changes() AS n").get().n;
    assert.deepEqual(await syncSshCodexRollout({ hostKey, sourceKey: firstSource, reader: unchanged, staging: reopened }),
      { status: "unchanged", bytesRead: 0, verificationBytes: 0, inserted: 0 });
    assert.equal(database.prepare("SELECT total_changes() AS n").get().n, changesBefore);

    const append = { read: async ({ offset, previous, carry: priorCarry }) => {
      assert.equal(offset, 100);
      assert.equal(previous.size, 100);
      assert.deepEqual(priorCarry, carry);
      return page(130, 30, [second]);
    } };
    assert.deepEqual(await syncSshCodexRollout({ hostKey, sourceKey: firstSource, reader: append, staging: reopened }),
      { status: "complete", bytesRead: 30, verificationBytes: 100, inserted: 1 });
    assert.equal(reopened.checkpoint(hostKey, firstSource).offset, 130);
    assert.deepEqual(reopened.commit(hostKey, firstSource, 1, page(130, 30, [second])),
      { status: "stale", inserted: 0 });
  } finally {
    database.close();
  }
});

test("the same response across hosts and physical files stages once and conflicts roll back", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const staging = createSshCodexRolloutStaging(database, { initialize: true });
    const otherHost = "2".repeat(64);
    assert.equal(staging.commit(hostKey, firstSource, 0, page(100, 100, [first])).inserted, 1);
    assert.equal(staging.commit(otherHost, secondSource, 0, page(100, 100, [first])).inserted, 0);
    const wouldInsert = { ...second, end: 110 };
    const conflict = { ...first, at: 1201, end: 130 };
    assert.throws(() => staging.commit(otherHost, secondSource, 1, page(130, 30, [wouldInsert, conflict])),
      { code: "ssh_rollout_stage_response_conflict" });
    assert.equal(staging.checkpoint(otherHost, secondSource).offset, 100);
    assert.equal(database.prepare("SELECT count(*) AS n FROM response").get().n, 1);
  } finally {
    database.close();
  }
});

test("replayed exact responses can supply missing attribution without altering quantities", () => {
  const database = new DatabaseSync(":memory:");
  try {
    const staging = createSshCodexRolloutStaging(database, { initialize: true });
    const unknown = { ...first, evidence: { ...evidence, model: null, billingSurface: "unknown" } };
    assert.equal(staging.commit(hostKey, firstSource, 0, page(100, 100, [unknown])).inserted, 1);
    assert.equal(staging.commit(hostKey, secondSource, 0, page(100, 100, [first])).inserted, 0);
    assert.deepEqual(JSON.parse(database.prepare("SELECT evidence FROM response").get().evidence), evidence);
    const conflicting = { ...first, evidence: { ...evidence, model: "gpt-6.2-sol" } };
    assert.throws(() => staging.commit(hostKey, secondSource, 1, page(120, 20, [conflicting])),
      { code: "ssh_rollout_stage_evidence_conflict" });
    assert.equal(staging.checkpoint(hostKey, secondSource).offset, 100);
  } finally {
    database.close();
  }
});
