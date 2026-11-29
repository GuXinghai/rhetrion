import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, readFileSync, writeFileSync, statSync, utimesSync } from "node:fs";
import { open } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { test } from "node:test";

import { refreshLocalIndex, validateLocalIndexWorkerCursor } from "../src/local-index-refresh.js";
import { LOCAL_INDEX_PARSER_VERSION, openLocalIndexStore } from "../src/local-index-store.js";
import { SEGMENT_BYTES } from "../src/local-index-source-digest.js";
import { LOCAL_UNIFIED_INDEX_PARSER_VERSION } from "../src/codex-usage-vocabulary.js";
import { appendSyntheticCodexEvents } from "../src/synthetic-codex-rollout-corpus.js";
import { createLocalIndexAccountingReuse } from "../src/local-index-accounting-reuse.js";
import { readLocalIndexGenerationDescriptor, readLocalIndexGenerationIdentity } from "../src/local-index-companion-source.js";
import {
  assertSameFacts,
  createWorkspace,
  v2Facts,
} from "./helpers/local-index-facts.js";

test("cancelling forced segment verification stops further reads and leaves verification unchanged", async t => {
  const workspace = createWorkspace({ files: 1, events: 96, forkFraction: 0, fillerBytesPerEvent: 16_000 });
  t.after(() => workspace.cleanup());
  const options = { codexHome: workspace.codexHome, indexFile: join(workspace.state, "index.sqlite"),
    secretFile: workspace.secretFile, workerCount: 1 };
  await refreshLocalIndex(options);
  const verificationStamp = () => {
    const database = openLocalIndexStore(options.indexFile, { readOnly: true });
    try {
      return database.prepare("SELECT verified_at_ms FROM source").get().verified_at_ms;
    } finally {
      database.close();
    }
  };
  const initialStamp = verificationStamp();
  const handle = await open(workspace.receipt.sources[0], "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const read = prototype.read;
  const controller = new AbortController();
  let subsequentReads = 0;
  t.mock.method(prototype, "read", async function (...args) {
    if (controller.signal.aborted) subsequentReads++;
    const result = await read.apply(this, args);
    if (args[2] === SEGMENT_BYTES) controller.abort();
    return result;
  });
  await assert.rejects(refreshLocalIndex({ ...options, signal: controller.signal, verify: { force: true } }),
    { code: "local_index_aborted" });
  assert.equal(subsequentReads, 0);
  assert.equal(verificationStamp(), initialStamp);
});

test("one indexing lane failing waits for its siblings before returning", async t => {
  const workspace = createWorkspace({ files: 2, events: 16, forkFraction: 0 });
  t.after(() => workspace.cleanup());
  const [large, broken] = [...workspace.receipt.sources].sort();
  const filler = JSON.stringify({ type: "event_msg", payload: { type: "synthetic_ignored",
    filler: "a".repeat(8192) } }) + "\n";
  appendFileSync(large, filler.repeat(1000));
  appendFileSync(broken, JSON.stringify({ timestamp: "2026-08-31T00:00:00.000Z",
    type: "token_usage_record", payload: {} }) + "\n");
  const on = Worker.prototype.on;
  const workers = new Set();
  t.mock.method(Worker.prototype, "on", function (event, listener) {
    if (event === "message") workers.add(this);
    return on.call(this, event, listener);
  });
  try {
    await assert.rejects(refreshLocalIndex({ codexHome: workspace.codexHome,
      indexFile: join(workspace.state, "index.sqlite"), secretFile: workspace.secretFile, workerCount: 2 }),
    { code: "codex_response_usage_identity_invalid" });
    assert.equal(workers.size, 2);
    assert.ok([...workers].every(worker => worker.threadId === -1));
  } finally {
    await Promise.all([...workers].map(worker => worker.terminate()));
  }
});

test("cancelled cold ingestion leaves pre-registered sources pending until retry", async t => {
  const workspace = createWorkspace({ files: 2, events: 16, forkFraction: 0 });
  t.after(() => workspace.cleanup());
  const indexFile = join(workspace.state, "index.sqlite");
  const options = { codexHome: workspace.codexHome, indexFile, secretFile: workspace.secretFile, workerCount: 1 };
  const controller = new AbortController();
  await assert.rejects(refreshLocalIndex({ ...options, signal: controller.signal, onProgress: () => controller.abort() }),
    { code: "local_index_aborted" });
  const partial = readLocalIndexGenerationDescriptor({ indexFile });
  assert.equal(partial.status, "partial");
  assert.equal(partial.blockReason, "local_index_source_scan_pending");
  assert.equal(partial.discoveredSourceCount, 2);
  assert.equal(partial.indexedSourceCount, 1);
  assert.equal(partial.usageProvenanceComplete, false);
  await refreshLocalIndex(options);
  const complete = readLocalIndexGenerationDescriptor({ indexFile });
  assert.equal(complete.status, "complete");
  assert.equal(complete.indexedSourceCount, 2);
  assert.equal(complete.usageProvenanceComplete, true);
  assert.ok(complete.usageEvents > partial.usageEvents);
});

test("timestamp-only changes preserve quota facts and accounting proof after full byte verification", async t => {
  const w = createWorkspace({ files: 1, events: 48, forkFraction: 0, fillerBytesPerEvent: 16_000 });
  t.after(() => w.cleanup());
  const indexFile = join(w.state, "index.sqlite");
  const spans = [];
  const refresh = () => refreshLocalIndex({ codexHome: w.codexHome, indexFile,
    secretFile: w.secretFile, workerCount: 1, onTiming: value => spans.push(value) });
  await refresh();
  for (const stage of ["index_discovery", "index_file_ids", "index_classify", "index_plan", "index_extract", "index_commit"]) {
    assert.ok(spans.some(row => row.stage === stage && row.outcome === "completed"));
  }
  assert.ok(spans.every(row => Object.keys(row).sort().join() === "outcome,stage,wallMs"));
  const before = v2Facts(indexFile);
  assert.ok(before.occurrences.length > 0);
  const reuse = createLocalIndexAccountingReuse({ indexFile, codexHome: w.codexHome,
    stateFile: join(w.state, "collector.sqlite"), readOrigins: async (_home, ids) => ({
      complete: true, relations: new Map(ids.map(id => [id, { originKnown: false, autoReview: false }])),
    }) });
  const proof = () => reuse.readProof({ generation: readLocalIndexGenerationIdentity({ indexFile }) });
  const originalProof = await proof();
  const db = openLocalIndexStore(indexFile, { readOnly: true });
  let path;
  try { path = db.prepare("SELECT path FROM source LIMIT 1").get().path; }
  finally { db.close(); }
  const touch = () => { const st = statSync(path); utimesSync(path, st.atime, new Date(st.mtimeMs + 5_000)); };
  touch();
  const result = await refresh();
  assert.equal(result.sourcesSemanticNoop, 1);
  assert.equal(result.sourcesRescanned, 0);
  assert.equal(result.usageEventsRemoved, 0);
  assert.equal(result.usageEvents, 0);
  assert.equal(result.bytesScanned, 0);
  assertSameFacts(v2Facts(indexFile), before, "timestamp-only preservation");
  assert.equal((await proof()).key, originalProof.key);
  assert.equal((await refresh()).writeTransactions, 0, "new file metadata is retained");

  // An interior edit outside head/boundary/tail must be caught by full segments.
  const original = readFileSync(path, "utf8");
  const marker = '"filler":"';
  const interior = original.indexOf(marker, 256 * 1024) + marker.length + 100;
  assert.ok(interior > 256 * 1024 && interior < 2 * 256 * 1024);
  const edited = original.slice(0, interior)
    + (original[interior] === "a" ? "b" : "a") + original.slice(interior + 1);
  writeFileSync(path, edited);
  touch();
  assert.equal((await refresh()).sourcesRescanned, 1);

  // Same-sized real changes must still replay and invalidate the proof.
  const text = readFileSync(path, "utf8");
  const changed = text.replace(/"input_tokens":(\d+)/, (_match, value) =>
    '"input_tokens":' + (value[0] === "1" ? "2" : "1") + value.slice(1));
  assert.notEqual(changed, text);
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(text));
  writeFileSync(path, changed);
  touch();
  assert.equal((await refresh()).sourcesRescanned, 1);
  assert.notEqual((await proof()).key, originalProof.key);
});

test("missing segment evidence prevents the timestamp-only preservation path", async t => {
  const w = createWorkspace({ files: 1, events: 48, forkFraction: 0, fillerBytesPerEvent: 16_000 });
  t.after(() => w.cleanup());
  const indexFile = join(w.state, "index.sqlite");
  const refresh = () => refreshLocalIndex({ codexHome: w.codexHome, indexFile,
    secretFile: w.secretFile, workerCount: 1 });
  await refresh();
  const db = new DatabaseSync(indexFile);
  let path;
  try {
    path = db.prepare("SELECT path FROM source LIMIT 1").get().path;
    assert.ok(db.prepare("DELETE FROM source_segment WHERE segment=0").run().changes > 0);
  } finally { db.close(); }
  const st = statSync(path);
  utimesSync(path, st.atime, new Date(st.mtimeMs + 5_000));
  const result = await refresh();
  assert.equal(result.sourcesSemanticNoop, 0);
  assert.equal(result.sourcesRescanned, 1);
});

test("parallel worker cursor closes tier provenance and rejects unknown or missing provenance", () => {
  const cursor = {
    nextOffset: 32,
    finalModel: null,
    finalEffort: null,
    finalTierRaw: "priority",
    finalTierObservedAtMs: 1_790_000_000_000,
    finalTierSource: "turn_override",
    finalTotals: null,
    finalCwd: null,
    finalCompactionPending: null,
    finalTurnContextPending: false,
    turnContextSeen: true,
    snapshotsPersisted: false,
    windows: { head: null, boundary: null, tail: null },
    segments: null,
  };
  assert.equal(validateLocalIndexWorkerCursor(cursor), cursor);
  assert.throws(() => validateLocalIndexWorkerCursor({ ...cursor, finalTierSource: "unknown" }), {
    code: "local_index_worker_message_invalid",
  });
  assert.throws(() => validateLocalIndexWorkerCursor({
    ...cursor,
    finalTierRaw: null,
    finalTierObservedAtMs: null,
    finalTierSource: null,
    privateExtra: "synthetic",
  }), { code: "local_index_worker_message_invalid" });
  assert.throws(() => validateLocalIndexWorkerCursor({
    ...cursor,
    finalTierSource: null,
  }), { code: "local_index_worker_message_invalid" });
});

test("a cold build in lanes equals the sequential cold build", async () => {
  const workspace = createWorkspace();
  try {
    const sequentialFile = join(workspace.state, "v2-sequential.sqlite");
    const sequential = await refreshLocalIndex({
      codexHome: workspace.codexHome,
      indexFile: sequentialFile,
      secretFile: workspace.secretFile,
      workerCount: 1,
    });
    assert.equal(sequential.mode, "sequential");
    const expected = v2Facts(sequentialFile);
    assert.ok(expected.tools.length > 0 && expected.occurrences.length > 0);
    assert.ok(expected.snapshots.length > 0, "the corpus must exercise fork replay");
    assert.ok(sequential.usageEvents > 1_000);

    const file = join(workspace.state, "v2-lanes.sqlite");
    const result = await refreshLocalIndex({
      codexHome: workspace.codexHome,
      indexFile: file,
      secretFile: workspace.secretFile,
      workerCount: 3,
    });
    assert.equal(result.mode, "lanes");
    assert.equal(result.sourcesNew, sequential.sourcesNew, "lanes: sources");
    const actual = v2Facts(file);
    assert.equal(actual.provisional, 0);
    assertSameFacts(actual, expected, "lanes");
  } finally {
    workspace.cleanup();
  }
});

test("a second refresh with nothing changed opens no write transaction", async () => {
  const workspace = createWorkspace({ files: 20, events: 400 });
  try {
    const file = join(workspace.state, "v2.sqlite");
    const options = {
      codexHome: workspace.codexHome, indexFile: file, secretFile: workspace.secretFile,
      workerCount: 1,
    };
    const first = await refreshLocalIndex(options);
    assert.ok(first.writeTransactions > 0);
    const second = await refreshLocalIndex(options);
    assert.equal(second.writeTransactions, 0);
    assert.equal(second.unchanged, true);
    assert.equal(second.sourcesSkipped, first.sourcesNew);
  } finally {
    workspace.cleanup();
  }
});

test("appends resume and the result equals a cold build of the grown corpus", async () => {
  const workspace = createWorkspace({ files: 30, events: 900 });
  try {
    const live = join(workspace.state, "live.sqlite");
    const options = {
      codexHome: workspace.codexHome, secretFile: workspace.secretFile, workerCount: 1,
    };
    await refreshLocalIndex({ ...options, indexFile: live });
    const sources = workspace.receipt.sources.slice(-6);
    appendSyntheticCodexEvents(sources, {
      seed: 99, events: 5, fillerBytesPerEvent: 160, atMs: Date.parse("2026-09-02T00:00:00Z"),
    });
    const refreshed = await refreshLocalIndex({ ...options, indexFile: live });
    assert.ok(refreshed.sourcesResumed > 0);
    assert.equal(refreshed.sourcesRescanned, 0);
    assert.ok(refreshed.usageEvents > 0);

    const cold = join(workspace.state, "cold.sqlite");
    await refreshLocalIndex({ ...options, indexFile: cold });
    assertSameFacts(v2Facts(live), v2Facts(cold), "resume vs cold");
  } finally {
    workspace.cleanup();
  }
});

test("the store parser version names the extractor revision it was built with", () => {
  assert.ok(
    LOCAL_INDEX_PARSER_VERSION.endsWith(`+${LOCAL_UNIFIED_INDEX_PARSER_VERSION}`),
    "bump the store parser version with the extractor so every source is reparsed",
  );
});

test("the parser version is part of the catalog", async () => {
  const workspace = createWorkspace({ files: 5, events: 60 });
  try {
    const file = join(workspace.state, "v2.sqlite");
    await refreshLocalIndex({
      codexHome: workspace.codexHome, indexFile: file, secretFile: workspace.secretFile,
      workerCount: 1,
    });
    const db = openLocalIndexStore(file, { readOnly: true });
    try {
      const versions = db.prepare("SELECT DISTINCT parser_version AS v FROM source").all();
      assert.deepEqual(versions.map((row) => row.v), [LOCAL_INDEX_PARSER_VERSION]);
    } finally {
      db.close();
    }
  } finally {
    workspace.cleanup();
  }
});

test("an unchanged corpus is discovered from the catalog without header reads", async () => {
  const workspace = createWorkspace({ files: 24, events: 500 });
  try {
    const file = join(workspace.state, "v2.sqlite");
    const options = {
      codexHome: workspace.codexHome, indexFile: file, secretFile: workspace.secretFile,
      workerCount: 1,
    };
    await refreshLocalIndex(options);
    const { localCodexLogScanner } = await import("../src/local-codex-runtime.js");
    let hits = 0;
    let misses = 0;
    const second = await refreshLocalIndex({
      ...options,
      discover: (discovery) => localCodexLogScanner.discoverCodexRolloutInfos({
        ...discovery,
        inspectionCache: (walked) => {
          const known = discovery.inspectionCache(walked);
          if (known === null) misses += 1; else hits += 1;
          return known;
        },
      }),
    });
    assert.equal(misses, 0);
    assert.equal(hits, workspace.receipt.files);
    assert.equal(second.writeTransactions, 0);

    // One appended source is the only one re-inspected.
    appendSyntheticCodexEvents(workspace.receipt.sources.slice(0, 1), {
      seed: 5, events: 2, fillerBytesPerEvent: 100, atMs: Date.parse("2026-09-04T00:00:00Z"),
    });
    hits = 0;
    misses = 0;
    await refreshLocalIndex({
      ...options,
      discover: (discovery) => localCodexLogScanner.discoverCodexRolloutInfos({
        ...discovery,
        inspectionCache: (walked) => {
          const known = discovery.inspectionCache(walked);
          if (known === null) misses += 1; else hits += 1;
          return known;
        },
      }),
    });
    assert.equal(misses, 1);
    assert.equal(hits, workspace.receipt.files - 1);
  } finally {
    workspace.cleanup();
  }
});

test("the rescan path proves a quota observation unused through an index, and an older store gains it", async () => {
  const workspace = createWorkspace({ files: 8, events: 200, days: 4, seed: 51 });
  try {
    const file = join(workspace.state, "v2.sqlite");
    const options = {
      codexHome: workspace.codexHome, indexFile: file, secretFile: workspace.secretFile, workerCount: 1,
    };
    await refreshLocalIndex(options);
    const plan = (database) => database.prepare(`
      EXPLAIN QUERY PLAN
      DELETE FROM quota_observation WHERE id = 1
        AND NOT EXISTS (SELECT 1 FROM usage_event WHERE quota_observation_id = 1)`)
      .all().map((row) => row.detail).join("\n");
    const inspect = (work) => {
      const database = new DatabaseSync(file);
      try { return work(database); } finally { database.close(); }
    };
    const planned = inspect(plan);
    assert.match(planned, /usage_event_quota/u);
    assert.doesNotMatch(planned, /SCAN usage_event(?! USING)/u, "no full scan of the events");

    // A store built before the index existed must gain it before any rewrite.
    inspect((database) => database.exec("DROP INDEX usage_event_quota"));
    assert.doesNotMatch(inspect(plan), /usage_event_quota/u);
    await refreshLocalIndex(options);
    assert.match(inspect(plan), /usage_event_quota/u);
  } finally {
    workspace.cleanup();
  }
});
