import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createSshQuotaAdmission } from "../src/local-index-ssh-identity.js";

const MINUTE = 60_000;
const RESET = 5 * 86_400_000;
const history = [10, 11, 12, 12, 13].map((usedPercent, i) => ({
  atMs: i * MINUTE, usedPercent, resetAtMs: RESET, accountKey: "account:1",
  scopeToken: "account", planType: "pro", limitId: "codex",
}));

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE source(id INTEGER PRIMARY KEY, source_local BLOB, scanned_bytes INTEGER, presence TEXT);
    CREATE TABLE source_diagnostic(source_id INTEGER,count INTEGER,code TEXT);
    CREATE TABLE ssh_source_origin(source_id INTEGER,registration_key BLOB);
    CREATE TABLE usage_event(source_id INTEGER,source_offset INTEGER,observed_at_ms INTEGER);
    CREATE TABLE ssh_response_turn(source_id INTEGER,source_offset INTEGER,turn_key INTEGER);
    CREATE TABLE ssh_quota_receipt(source_id INTEGER,source_offset INTEGER,turn_key INTEGER,observed_at_ms INTEGER,
      plan_type TEXT,reset_at_ms INTEGER,used_percent REAL);
    INSERT INTO source VALUES (1,x'01',200,'present'),(2,x'02',200,'present'),(3,x'03',200,'present');
    INSERT INTO ssh_source_origin VALUES (1,x'11'),(2,x'11'),(3,x'22');
  `);
  const q = db.prepare("INSERT INTO ssh_quota_receipt VALUES(?,?,?,?,?,?,?)");
  const event = (source, turn, second, used, drift = 0) => {
    db.prepare("INSERT INTO usage_event VALUES(?,?,?)").run(source, turn, second * 1000);
    db.prepare("INSERT INTO ssh_response_turn VALUES(?,?,?)").run(source, turn, turn);
    q.run(source, turn + 100, turn, second * 1000, "pro", RESET + drift, used);
  };
  const qualify = (rows = history) => createSshQuotaAdmission(db, { history: rows, accountScopeToken: "account" });
  return { db, event, qualify, q };
}

test("two independent matching rises admit a same-host short session with coherent reset jitter", t => {
  const { event, q, qualify } = fixture(t);
  event(1, 1, 15, 10);
  event(1, 2, 65, 11);
  event(2, 3, 72, 11, 60_000);
  q.run(2, 104, 3, 73_000, "pro", RESET + 59_000, 11);
  event(3, 4, 80, 11);
  event(1, 5, 123, 12);
  const admit = qualify();
  assert.equal(admit.hasCandidates, true);
  assert.deepEqual(admit(2, 3, 72_000), { planType: "pro", resetAtMs: RESET, method: "trajectory" });
  assert.equal(admit(3, 4, 80_000), null);
  assert.equal(admit(2, 99, 72_000), null);
  q.run(2, 105, 3, 74_000, "pro", RESET + 60_001, 11);
  assert.equal(qualify()(2, 3, 72_000), null);
});

test("one rise, a repeated plateau or matching readings separated from an account switch cannot establish scope", t => {
  const { event, qualify } = fixture(t);
  event(1, 1, 15, 10);
  event(1, 2, 64, 11);
  event(1, 3, 67, 11);
  assert.equal(qualify()(1, 2, 64_000), null);
  event(1, 4, 124, 12);
  const switched = history.map((row, i) => i >= 2 ? { ...row, accountKey: "account:2" } : row);
  assert.equal(qualify(switched)(1, 2, 64_000), null);
});

test("different hosts, a different reset and a response outside the matched turn cannot supply the second rise", t => {
  const { event, qualify, db } = fixture(t);
  event(1, 1, 15, 10);
  event(1, 2, 64, 11);
  event(3, 3, 123, 12);
  event(1, 4, 130, 12, 60_001);
  assert.equal(qualify()(1, 1, 15_000), null);
  db.exec("DELETE FROM ssh_quota_receipt WHERE source_id=1 AND turn_key=4");
  event(1, 5, 132, 12);
  db.exec("UPDATE ssh_response_turn SET turn_key=99 WHERE source_id=1 AND source_offset=5");
  assert.equal(qualify()(1, 1, 15_000), null);
});

test("a short source must itself corroborate the local percentage before borrowing host evidence", t => {
  const { event, qualify } = fixture(t);
  event(1, 1, 15, 10);
  event(1, 2, 64, 11);
  event(1, 3, 123, 12);
  event(2, 4, 130, 11);
  const admit = qualify();
  assert.ok(admit(1, 3, 123_000));
  assert.equal(admit(2, 4, 130_000), null);
});

test("two copies of a rebound and two steps spanning an intervening reset are insufficient", t => {
  const { event, qualify } = fixture(t);
  event(1, 1, 15, 10);
  event(1, 2, 65, 11);
  event(1, 3, 125, 10);
  event(1, 4, 185, 11);
  const rebound = history.map((row, i) => ({ ...row, usedPercent: [10, 11, 10, 11, 11][i] }));
  assert.equal(qualify(rebound)(1, 4, 185_000), null);
  const changed = [
    ...rebound.slice(0, 2),
    { ...rebound[1], atMs: 70_000 },
    { ...rebound[1], atMs: 80_000, resetAtMs: RESET + 86_400_000 },
    { ...rebound[1], atMs: 90_000 },
    ...rebound.slice(2).map(row => ({ ...row, usedPercent: 12 })),
  ];
  event(1, 5, 121, 12);
  assert.equal(qualify(changed)(1, 2, 65_000), null);
});
