import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createModelPerformanceContext } from "../src/application/model-performance.js";
import { loadWindowsLegacyStateReadBinding, openTimingStore } from "../src/platform/index.js";
import { parseTimingStoreTransitionArguments } from "../scripts/prepare-timing-store-transition.mjs";
import {
  classifyTimingStoreTransitionFailure, prepareTimingStoreTransition, TIMING_STORE_TRANSITION_RECEIPT,
} from "../scripts/lib/timing-store-transition.mjs";

const FILE = "timing-experiment.sqlite";
const key = Buffer.alloc(32, 0x41);
const time = Date.parse("2026-08-03T12:00:00Z");
const sha = content => createHash("sha256").update(content).digest("hex");
const refusal = reason => error => classifyTimingStoreTransitionFailure(error) === "TIMING_STORE_TRANSITION_" + reason;

// Literal v12/v13 writer DDL. This fixture does not depend on the migrator's
// schema admission code or the successor writer.
const turn = `(key BLOB PRIMARY KEY, source INTEGER NOT NULL, offset INTEGER NOT NULL,
  at INTEGER NOT NULL, model TEXT, effort TEXT, tokens INTEGER, reasoning INTEGER,
  duration INTEGER, ttft INTEGER, responses INTEGER NOT NULL, covered INTEGER NOT NULL,
  quality TEXT NOT NULL, sample_tokens INTEGER, sample_reasoning INTEGER,
  sample_duration INTEGER, sample_responses INTEGER NOT NULL,
  sample_total_responses INTEGER NOT NULL, sample_method TEXT,
  turn_duration INTEGER, speed_mode TEXT, speed_mode_source TEXT,
  api_service_tier TEXT) WITHOUT ROWID`;

async function fixture(t, { method = "primary", alter, inactiveJournal = true } = {}) {
  const native = loadWindowsLegacyStateReadBinding();
  const root = resolve(".release-build", "timing-transition-test-" + randomUUID());
  native.ensureDirectory(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "source");
  const destinationRoot = join(root, "destination");
  native.ensureDirectory(sourceRoot);
  native.ensureDirectory(destinationRoot);
  const source = join(sourceRoot, FILE);
  const destination = join(destinationRoot, FILE);
  native.createFile(source, Buffer.alloc(0));
  const database = new DatabaseSync(source);
  try {
    const version = method === "primary" ? 12 : 13;
    database.exec(`BEGIN IMMEDIATE;
        CREATE TABLE metadata (key BLOB NOT NULL CHECK(length(key)=32),
          identity_version TEXT NOT NULL CHECK(identity_version='usage-monitor-timing-identity-v1'));
        CREATE TABLE source (id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL,
          fingerprint TEXT NOT NULL, cursor INTEGER NOT NULL, snapshot TEXT NOT NULL,
          state TEXT NOT NULL CHECK(length(state)<=131072),
          revision INTEGER NOT NULL DEFAULT 0,
          telemetry_revision INTEGER NOT NULL DEFAULT 0,
          parser_version INTEGER NOT NULL DEFAULT 0,
          replay_parser_version INTEGER NOT NULL DEFAULT 0,
          rebuild_kind TEXT NOT NULL DEFAULT 'none' CHECK(rebuild_kind IN ('none','source','late')));
        CREATE TABLE turn ${turn};
        CREATE TABLE parser_replay_turn ${turn};
        CREATE INDEX turn_time ON turn(at);
        PRAGMA application_id=0x54425450; PRAGMA user_version=${version};`);
    database.prepare("INSERT INTO metadata VALUES (?,?)").run(key, "usage-monitor-timing-identity-v1");
    const sourceInsert = database.prepare("INSERT INTO source VALUES (?,?,?,?,?,?,?,?,?,?,?)");
    sourceInsert.run(1, Buffer.alloc(32, 1), "a".repeat(64), 500, '{ "exhausted": true }',
      '{ "diagnostics": {"completed":1} }', 12, 8, 23, 0, "none");
    sourceInsert.run(2, Buffer.alloc(32, 2), "b".repeat(64), 280, '{"exhausted":false}',
      '{ "diagnostics": {"completed":1} }', 9, 7, 22, 23, "late");
    const row = [
      Buffer.alloc(32, 3), 1, 120, time, "gpt-6.1-sol", "high", 200, 100, 550, 120, 1, 1,
      "complete", 200, 100, 550, 1, 1, method === "primary" ? "receipt" : "tool_free",
      1000, "standard", "unobserved", "unknown",
    ];
    const columns = row.map(() => "?").join(",");
    database.prepare("INSERT INTO turn VALUES (" + columns + ")").run(...row);
    row[0] = Buffer.alloc(32, 4);
    row[1] = 2;
    row[3] = time + 55;
    database.prepare("INSERT INTO parser_replay_turn VALUES (" + columns + ")").run(...row);
    database.exec("COMMIT");
    alter?.(database);
  } finally { database.close(); }
  if (inactiveJournal) native.createFile(source + "-journal", Buffer.alloc(64));
  const expectedSourceSha256 = sha(await readFile(source));
  return { native, source, destination, options: { sourceRoot, destinationRoot, method, expectedSourceSha256 } };
}

test("timing transition command admits only explicit checked inputs", async () => {
  const args = ["--source-root", "D:\\synthetic-source", "--destination-root", "D:\\synthetic-destination",
    "--method", "primary", "--expected-source-sha256", "1".repeat(64)];
  const options = parseTimingStoreTransitionArguments(args);
  assert.deepEqual(options, { sourceRoot: args[1], destinationRoot: args[3], method: "primary",
    expectedSourceSha256: args[7] });
  assert.throws(() => parseTimingStoreTransitionArguments(args.slice(2)), /ARGUMENTS/);
  assert.throws(() => parseTimingStoreTransitionArguments([...args.slice(0, 6), "--method", "supplement"]), /ARGUMENTS/);
  await assert.rejects(prepareTimingStoreTransition({ ...options, sourceRoot: "\\\\server\\private" }), refusal("ARGUMENTS"));
  await assert.rejects(prepareTimingStoreTransition({ ...options, destinationRoot: "d:/synthetic-source/copy" }),
    refusal("ROOT_COLLISION"));
  const cancel = AbortSignal.abort();
  await assert.rejects(prepareTimingStoreTransition({ ...options, signal: cancel }), refusal("CANCELLED"));
});

test("real protected v12/v13 fixtures preserve source, staged state and paired correlation", async t => {
  const primary = await fixture(t);
  const supplement = await fixture(t, { method: "supplement", inactiveJournal: false });
  for (const entry of [primary, supplement]) {
    const before = await readFile(entry.source);
    const journal = entry === primary ? await readFile(entry.source + "-journal") : null;
    const first = await prepareTimingStoreTransition(entry.options);
    assert.equal(first.status, "timing_store_copy_prepared");
    assert.deepEqual(first.rows, { metadata: 1, source: 2, turn: 1, parser_replay_turn: 1 });
    assert.deepEqual(await readFile(entry.source), before);
    if (journal) assert.deepEqual(await readFile(entry.source + "-journal"), journal);
    const receipt = join(entry.options.destinationRoot, TIMING_STORE_TRANSITION_RECEIPT);
    const receiptBytes = await readFile(receipt);
    assert.doesNotMatch(receiptBytes.toString(), /diagnostics|gpt-|[A-Z]:\\/u);
    assert.equal(entry.native.inspectPath(receipt).daclProtected, true);
    assert.equal(entry.native.inspectPath(entry.destination).daclProtected, true);
    const destinationBytes = await readFile(entry.destination);
    assert.deepEqual(await prepareTimingStoreTransition(entry.options), { ...first, status: "timing_store_copy_verified" });
    assert.deepEqual(await readFile(receipt), receiptBytes);
    assert.deepEqual(await readFile(entry.destination), destinationBytes);
  }
  const context = createModelPerformanceContext({ openStore: openTimingStore });
  const primaryStore = await context.open(primary.options.destinationRoot);
  try {
    assert.deepEqual(primaryStore.key, key);
    const supplementStore = await context.openSupplement(supplement.options.destinationRoot, primaryStore.key);
    try {
      assert.deepEqual(supplementStore.key, key);
      for (const store of [primaryStore, supplementStore]) {
        assert.equal(store.db.prepare("SELECT state FROM source WHERE id=2").get().state,
          '{ "diagnostics": {"completed":1} }');
        assert.equal(store.db.prepare("SELECT replay_parser_version FROM source WHERE id=2").get().replay_parser_version, 23);
        assert.equal(store.db.prepare("SELECT legacy_key FROM parser_replay_turn").get().legacy_key, null);
        assert.deepEqual({ ...store.db.prepare("SELECT source,at,observation_key,conflicting FROM turn_projection").get() },
          { source: 1, at: time, observation_key: null, conflicting: 0 });
      }
    } finally { supplementStore.close(); }
  } finally { primaryStore.close(); }
});

test("unsupported or corrupt predecessor evidence leaves the protected target empty", async t => {
  const invalid = await fixture(t, { alter(database) { database.exec("CREATE VIEW extra AS SELECT 1"); } });
  await assert.rejects(prepareTimingStoreTransition(invalid.options), refusal("SCHEMA_UNSUPPORTED"));
  assert.deepEqual(await readdir(invalid.options.destinationRoot), []);
  const malformed = await fixture(t, { alter(database) { database.exec("UPDATE source SET state='[]'"); } });
  await assert.rejects(prepareTimingStoreTransition(malformed.options), refusal("PAYLOAD_INVALID"));
  assert.deepEqual(await readdir(malformed.options.destinationRoot), []);
  const hot = await fixture(t, { inactiveJournal: false });
  hot.native.createFile(hot.source + "-journal", Buffer.alloc(512, 1));
  await assert.rejects(prepareTimingStoreTransition(hot.options), refusal("NOT_COLD"));
  assert.deepEqual(await readdir(hot.options.destinationRoot), []);
});

test("wrong hash, incomplete destination and altered receipt refuse without replacing files", async t => {
  const entry = await fixture(t);
  await assert.rejects(prepareTimingStoreTransition({ ...entry.options, expectedSourceSha256: "0".repeat(64) }),
    refusal("SOURCE_HASH_MISMATCH"));
  assert.deepEqual(await readdir(entry.options.destinationRoot), []);
  const incomplete = await fixture(t);
  const incompleteBytes = Buffer.from("synthetic-incomplete");
  incomplete.native.createFile(incomplete.destination, incompleteBytes);
  const createOnly = createModelPerformanceContext({
    openStore: (directory, options) => openTimingStore(directory, { ...options, requireNew: true }),
  });
  await assert.rejects(createOnly.open(incomplete.options.destinationRoot), { code: "already_exists" });
  await assert.rejects(prepareTimingStoreTransition(incomplete.options), refusal("DESTINATION_NOT_EMPTY"));
  assert.deepEqual(await readdir(incomplete.options.destinationRoot), [FILE]);
  assert.deepEqual(await readFile(incomplete.destination), incompleteBytes);

  await prepareTimingStoreTransition(entry.options);
  const receipt = join(entry.options.destinationRoot, TIMING_STORE_TRANSITION_RECEIPT);
  const original = JSON.parse(await readFile(receipt, "utf8"));
  await writeFile(receipt, JSON.stringify({ ...original, destinationSha256: "f".repeat(64) }) + "\n");
  const before = await readFile(entry.destination);
  await assert.rejects(prepareTimingStoreTransition(entry.options), refusal("RECEIPT_MISMATCH"));
  assert.deepEqual(await readFile(entry.destination), before);
});
