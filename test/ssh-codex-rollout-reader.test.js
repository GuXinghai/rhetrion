import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { createSshCodexRolloutReader } from "../src/platform/index.js";

const sourceKey = "a".repeat(64);
const responseKey = createHash("sha256")
  .update("codex-response-usage/v1\0")
  .update(JSON.stringify(["synthetic-thread", "synthetic-response"]))
  .digest("hex");
const after = { device: "4", inode: "72", size: 6200, ctime: "48", mtime: "48" };
const before = { ...after, size: 6000, ctime: "42", mtime: "42" };
const tokens = { input_tokens: 500, cached_input_tokens: 300, cache_write_input_tokens: null,
  output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 520 };
const evidence = { model: "gpt-6.2-astra", tier: "fast", effort: "high", billingSurface: "chatgpt_subscription", weeklyQuota: null };
const carry = { ...evidence, threadKey: "c".repeat(64), turnKey: "e".repeat(64), settingsModel: null, settingsTier: null, workForeign: false };

function harness(reply) {
  const calls = [];
  function spawnProcess(executable, args, options) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.kill = () => child.emit("close", 1);
    child.stdin = new Writable({
      write(chunk, _, done) {
        const request = JSON.parse(chunk.toString("utf8"));
        calls.push({ request, executable, args, options });
        done();
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify(reply(request)));
          child.emit("close", 0);
        });
      },
    });
    return child;
  }
  const reader = createSshCodexRolloutReader({
    executable: "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
    alias: "owner-configured", spawnProcess, reviewedModelIds: ["gpt-6.2-astra"],
  });
  return { reader, calls };
}

test("discovery and stat-only polling use the existing host key without transporting paths", async () => {
  const { reader, calls } = harness(request => request.kind === "discover"
    ? { status: "discovered", sources: [{ key: sourceKey, stat: before, partition: "active-20261121" }] }
    : { status: "unchanged", bytesRead: 0 });
  assert.deepEqual(await reader.discover(), { status: "discovered", sources: [{ key: sourceKey, stat: before }] });
  assert.deepEqual(await reader.read({ key: sourceKey, offset: before.size, previous: before, anchor: "b".repeat(64) }),
    { status: "unchanged", bytesRead: 0 });
  assert.deepEqual(calls[0].request, { kind: "discover" });
  assert.equal(calls[1].request.partition, "active-20261121");
  assert.ok(calls[0].args.includes("StrictHostKeyChecking=yes"));
  assert.ok(calls[0].args.includes("BatchMode=yes"));
  assert.equal(calls[0].args.at(-2), "owner-configured");
  assert.equal(calls[0].options.stdio[2], "ignore");
});

test("an append requests the committed byte and accepts only bounded response evidence", async () => {
  const row = { responseKey, threadKey: "c".repeat(64), turnKey: "e".repeat(64), at: 1780000000000, end: after.size, tokens, evidence };
  const page = { status: "page", stat: after, offset: after.size, anchor: "f".repeat(64),
    bytesRead: 200, verificationBytes: 10096, rows: [row], quota: [], deferred: false, carry, prefixDigest: "8".repeat(64), rejectedUsage: 0,
    work: [{ taskKey: "d".repeat(64), kind: "complete", at: row.at, end: 6100, durationMs: 1200 }] };
  const { reader, calls } = harness(() => page);
  assert.deepEqual(await reader.read({ key: sourceKey, offset: before.size, previous: before, anchor: "b".repeat(64) }), page);
  assert.equal(calls[0].request.offset, before.size);
  assert.equal(calls[0].request.anchor, "b".repeat(64));
  assert.throws(() => reader.read({ key: sourceKey, offset: 6001, previous: before, anchor: "b".repeat(64) }),
    /Invalid SSH rollout cursor/u);
  assert.throws(() => reader.read({ key: sourceKey, offset: 6000, previous: before }), /Invalid SSH rollout cursor/u);
});

test("quota trajectory receipts require an observed percentage and retain legacy byte cursors", async () => {
  const receipt = { plan: "pro", usedPercent: 0, resetAt: 1800000000, at: 1780000000000, end: after.size, turnKey: "e".repeat(64) };
  const page = { status: "page", stat: after, offset: after.size, anchor: "f".repeat(64),
    bytesRead: 200, verificationBytes: 10096, rows: [], quota: [receipt], deferred: false,
    carry, prefixDigest: "8".repeat(64), rejectedUsage: 0, work: [] };
  const { reader, calls } = harness(() => page);
  const cursor = { key: sourceKey, offset: before.size, previous: before, anchor: "b".repeat(64),
    carry: { ...carry, weeklyQuota: { plan: "pro", at: 1780000000000, resetAt: 1800000000 } } };
  for (const usedPercent of [0, 19.25, 100]) {
    receipt.usedPercent = usedPercent;
    assert.deepEqual(await reader.read(cursor), page);
    assert.equal(calls.at(-1).request.carry.weeklyQuota, null);
  }
  for (const usedPercent of [-1, 101, null, undefined, "25"]) {
    receipt.usedPercent = usedPercent;
    assert.deepEqual(await reader.read(cursor), { status: "invalid_projection" });
  }
});

test("work replay is limited to the committed prefix and admits no response receipts", async () => {
  const page = { status: "page", stat: after, offset: before.size, anchor: "f".repeat(64),
    bytesRead: before.size, verificationBytes: 10096, rows: [], quota: [], deferred: false, carry, prefixDigest: "8".repeat(64), rejectedUsage: 0,
    work: [{ taskKey: "d".repeat(64), kind: "start", at: 1, end: 400, durationMs: null }] };
  const { reader, calls } = harness(() => page);
  const cursor = { key: sourceKey, previous: before, workThrough: before.size, workAnchor: "f".repeat(64) };
  assert.deepEqual(await reader.read(cursor), page);
  assert.equal(calls[0].request.workThrough, before.size);
  page.work[0].durationMs = 1;
  assert.deepEqual(await reader.read(cursor),
    { status: "invalid_projection" });
});

test("timing transport returns only bounded parser inputs", async () => {
  const thread = "c".repeat(64), turn = "d".repeat(64), at = 1780000000000;
  const page = { status: "page", stat: after, offset: 6200, anchor: "f".repeat(64), bytesRead: 200,
    threadKey: thread, deferred: false, events: [
      [6050,at,"context",turn,"gpt-6.2-astra","high","absent"],
      [6100,at,"item",turn,thread,"Reasoning",at-20,at],
      [6200,at,"complete",turn,100,20,false],
    ] };
  const { reader, calls } = harness(() => page);
  const input = { key: sourceKey, offset: before.size, previous: before, anchor: "b".repeat(64) };
  const result = await reader.readTiming(input);
  assert.equal(calls[0].request.kind,"timing");
  assert.equal(result.events[0].record.payload.model,"gpt-6.2-astra");
  assert.equal(result.events[2].record.payload.time_to_first_token_ms,20);
  page.events[1].push("synthetic private content");
  assert.deepEqual(await reader.readTiming(input),{ status: "invalid_projection" });
});

test("bad projections fail closed and omit unexpected payload fields", async () => {
  const invalid = [
    { status: "unchanged", bytesRead: 1 },
    { status: "unchanged", bytesRead: 0 },
    { status: "page", stat: after, anchor: "f".repeat(64), offset: 6100, bytesRead: 100,
      verificationBytes: 4096, deferred: true, carry, rows: [
        { responseKey, threadKey: "c".repeat(64), at: 1780000000000, end: 6100,
          tokens: { ...tokens, output_tokens: -1 }, evidence },
      ], prefixDigest: "8".repeat(64), rejectedUsage: 0, work: [] },
    { status: "page", cwd: "synthetic private field", rows: [] },
  ];
  for (const reply of invalid) {
    const { reader } = harness(() => reply);
    assert.deepEqual(await reader.read({ key: sourceKey, offset: 6000, previous: after, anchor: "b".repeat(64) }),
      { status: "invalid_projection" });
  }
  const { reader } = harness(() => ({ status: "replaced" }));
  assert.deepEqual(await reader.read({ key: sourceKey, offset: 6000, previous: before, anchor: "b".repeat(64) }),
    { status: "replaced" });
});
