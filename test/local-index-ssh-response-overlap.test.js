import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { localDigest } from "../src/local-index-identity.js";
import { createLocalIndexSshResponseOverlap } from "../src/local-index-ssh-response-overlap.js";

test("SSH response overlap uses the canonical local identity, quantities and committed cursor", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE source (id INTEGER PRIMARY KEY, scanned_bytes INTEGER);
      CREATE TABLE session (id INTEGER PRIMARY KEY, session_uuid TEXT);
      CREATE TABLE usage_event (event_key BLOB, source_id INTEGER, source_offset INTEGER,
        observed_at_ms INTEGER, tokens_in_uncached INTEGER, tokens_in_cache_read INTEGER,
        tokens_in_cache_write INTEGER, tokens_out_combined INTEGER, tokens_out_reasoning INTEGER, flags INTEGER,
        session_id INTEGER);
      INSERT INTO source VALUES (1, 500);
      INSERT INTO session VALUES (1,'synthetic-thread');`);
    const salt = Buffer.alloc(32, 7);
    const key = response => createHash("sha256").update("codex-response-usage/v1\0")
      .update(JSON.stringify(["synthetic-thread", response])).digest("hex");
    const first = key("synthetic-indexed-response");
    const provisional = key("synthetic-provisional-response");
    const legacy = key("synthetic-legacy");
    const insert = database.prepare("INSERT INTO usage_event VALUES (?, 1, ?, 1200, 150, 300, 50, 20, 5, ?, 1)");
    insert.run(localDigest(salt, "unified-index-response", first), 200, 16);
    insert.run(localDigest(salt, "unified-index-response", provisional), 700, 16);
    insert.run(localDigest(salt, "unified-index-response", legacy), 300, 0);
    const classify = createLocalIndexSshResponseOverlap(database, salt);
    const row = { responseKey: first, at: 1200, tokens: {
      input_tokens: 500, cached_input_tokens: 300, cache_write_input_tokens: 50,
      output_tokens: 20, reasoning_output_tokens: 5, total_tokens: 520,
    } };
    assert.deepEqual(classify([row, row, { ...row, at: 1300 }]),
      ["already_indexed", "duplicate_in_page", "response_conflict"]);
    assert.deepEqual(classify([{ ...row, at: 1300 }]), ["response_conflict"]);
    assert.deepEqual(classify([{ ...row, responseKey: provisional }, { ...row, responseKey: legacy }]),
      ["needs_thread_admission", "needs_thread_admission"]);
    const localThreadKey = createHash("sha256").update("codex-ssh-thread/v1\0").update("synthetic-thread").digest("hex");
    assert.deepEqual(classify([
      { ...row, threadKey: localThreadKey },
      { ...row, responseKey: legacy, threadKey: localThreadKey },
    ]), ["already_indexed", "thread_overlap_unresolved"]);
  } finally {
    database.close();
  }
});
