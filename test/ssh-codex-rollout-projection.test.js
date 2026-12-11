import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { decodeSshRolloutObservation } from "../src/platform/ssh-codex-rollout-projection.js";
import { createCodexSshObservationProjector } from "../src/providers/codex/logs.js";
import { findSshProjectionPython, runSshProjectionPython } from "./helpers/ssh-codex-projection-fixture.js";

const models = new Set(["gpt-6.2-astra"]);
const thread = "12345678-1234-1234-1234-123456789ABC", parent = "synthetic-parent";
const hash = (domain, value) => createHash("sha256").update(domain).update(value).digest("hex");
const threadKey = hash("codex-ssh-thread/v1\0", thread.toLowerCase());
const turnKey = hash("codex-ssh-turn/v1\0", "synthetic-turn");
const record = (type, payload) => JSON.stringify({ timestamp: "2026-12-08T00:00:00Z", type, payload });

test("structural decoder preserves missing, null and malformed evidence without admitting content", () => {
  const item = { end: 1, at: 0, kind: "turn_context", payload: { turn_id: turnKey, model: "unknown", service_tier: false } };
  const parsed = decodeSshRolloutObservation(item, models);
  assert.deepEqual(parsed.record.payload, item.payload);
  assert.equal(Object.hasOwn(parsed.record.payload, "effort"), false);
  item.payload.service_tier = null;
  assert.equal(decodeSshRolloutObservation(item, models).record.payload.service_tier, null);
  for (const [key, value] of [["cwd", "synthetic-private"], ["content", []], ["ssh_source_owner", true]]) {
    assert.equal(decodeSshRolloutObservation({ ...item, payload: { ...item.payload, [key]: value } }, models), null);
  }
  assert.equal(decodeSshRolloutObservation({ ...item, payload: { model: "unreviewed-text" } }, models), null);
  assert.deepEqual(decodeSshRolloutObservation({ end: 2, at: null, kind: "invalid", payload: false }, models),
    { end: 2, record: { timestamp: null, type: "invalid", payload: null } });
  const nested = { end: 3, at: 0, kind: "turn_context", payload: { thread_id: "a".repeat(64),
    thread_settings: { thread_id: "b".repeat(64) }, model: "gpt-6.2-astra" } };
  assert.deepEqual(decodeSshRolloutObservation(nested, models).record.payload, nested.payload);
  nested.payload.thread_settings.model = "synthetic-forbidden-nested-model";
  assert.equal(decodeSshRolloutObservation(nested, models), null);
});

test("canonical Python projection retains all owners and complete closed receipts without business state", t => {
  const python = findSshProjectionPython();
  if (!python) { t.skip("Python interpreter unavailable; actual pure Python projection remains unqualified"); return; }
  const usage = { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 1, total_tokens: 6 };
  const receipt = { thread_id: thread, turn_id: "synthetic-turn", response_id: "synthetic-response", usage, turn_token_usage: usage };
  const lines = [
    record("session_meta", { id: thread, forked_from_id: parent, model_provider: "openai", cwd: "synthetic-private" }),
    record("session_meta", { id: parent, model_provider: "synthetic-provider-text" }),
    record("event_msg", { type: "thread_settings_applied", thread_id: thread,
      thread_settings: { thread_id: thread, model: "gpt-6.2-astra", service_tier: null, content: "synthetic-private" } }),
    record("token_usage_record", receipt),
    record("token_usage_record", { ...receipt, thread_id: parent }),
    record("compacted", { compaction_response_id: "synthetic-response", latest_token_usage_record: receipt,
      resume_metadata: { previous_turn_settings: { model: "gpt-6.2-astra", service_tier: "fast", content: "synthetic-private" } } }),
    record("turn_context", { turn_id: "synthetic-turn", model: "unreviewed-private-model", service_tier: 17 }),
    "malformed synthetic JSON",
    record("session_meta", { id: thread, model_provider: "   " }),
    '{"timestamp":"2026-12-08T00:00:00Z","type":"event_msg","payload":{"type":"task_complete","duration_ms":2.0}}',
    record("turn_context", { turn_id: "synthetic-turn", thread_id: thread,
      thread_settings: { thread_id: parent, model: "synthetic-private" }, model: "gpt-6.2-astra" }),
  ];
  const output = runSshProjectionPython(python, { lines, models: [...models] });
  const decoded = output.map(item => decodeSshRolloutObservation(item, models));
  assert.equal(decoded.length, lines.length);
  assert.ok(decoded.every(Boolean));
  assert.equal(decoded[0].record.payload.id, threadKey);
  assert.equal(decoded[1].record.payload.model_provider, "other");
  assert.equal(decoded[2].record.payload.thread_settings.model, "gpt-6.2-astra");
  assert.equal(decoded[2].record.payload.thread_settings.service_tier, null);
  assert.equal(decoded[3].record.payload.turn_id, turnKey);
  const responseKey = hash("codex-response-usage/v1\0", JSON.stringify([thread, receipt.response_id]));
  assert.equal(decoded[3].responseKey, responseKey);
  assert.notEqual(decoded[4].responseKey, responseKey, "foreign receipts are retained for the common fact authority");
  assert.equal(decoded[5].checkpointResponseKey, responseKey);
  assert.deepEqual(decoded[5].record.payload.latest_token_usage_record.usage, usage);
  assert.equal(Object.hasOwn(decoded[3].record.payload.usage, "cache_write_input_tokens"), false);
  const projection = createCodexSshObservationProjector({ modelIds: [...models] })({
    observations: decoded, sourceBinding: { identityEncoding: 'ssh-projected-v1', threadKey },
    carry: { threadKey: null, turnKey: null, settingsModel: null, settingsTier: null,
      model: null, tier: null, effort: null, billingSurface: 'unknown', weeklyQuota: null, workForeign: false },
    request: {},
  });
  assert.equal(projection.rows.length, 1, 'actual Python output reaches the common projection without counting the copied owner');
  assert.equal(projection.rows[0].responseKey, responseKey);
  assert.equal(projection.rows[0].tokens.input_tokens, 4);
  assert.equal(projection.rows[0].evidence.model, null, 'settings alone are not a request context');
  assert.equal(decoded[6].record.payload.model, "unknown");
  assert.equal(decoded[6].record.payload.service_tier, false);
  assert.equal(decoded[7].record.type, "invalid");
  assert.equal(decoded[8].record.payload.model_provider, "", 'blank provider is not an API declaration');
  assert.equal(decoded[9].record.payload.duration_ms, 2, 'JSON integral numbers have the same semantics as the JavaScript decoder');
  assert.deepEqual(Object.keys(decoded[10].record.payload.thread_settings), ["thread_id"]);
  assert.notEqual(decoded[10].record.payload.thread_id, decoded[10].record.payload.thread_settings.thread_id);
  const serialized = JSON.stringify(output);
  for (const privateValue of [thread, parent, "synthetic-response", "synthetic-turn", "synthetic-private", "unreviewed-private-model"])
    assert.equal(serialized.includes(privateValue), false);
});
