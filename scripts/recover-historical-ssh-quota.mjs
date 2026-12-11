import { backup } from "node:sqlite";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { createWindowsFilesystemAdapter } from "../src/platform/index.js";
import { pathToFileURL } from "node:url";
import { REVIEWED_CODEX_MODEL_IDS } from "@app-usagemonitor/codex-catalog";
import { readLocalSshConfiguration } from "../src/local-index-backend.js";
import { localDigest, readExistingDeviceSalt } from "../src/local-index-identity.js";
import { sshRegistrationKey } from "../src/local-index-ssh-identity.js";
import { canonicalComponents } from "../src/local-index-extract.js";
import { createLocalIndexWriter, ensureLocalIndexSshQuotaPercent, localIndexSshSourceExpression,
  openLocalIndexStore, readCommitSeq, setLocalIndexSshOrigin } from "../src/local-index-store.js";
import { defaultLocalUsageExplainerPaths } from "../src/local-usage-explainer.js";
import { createSshCodexRolloutReader } from "../src/platform/index.js";
import { codexSshRolloutReaderOptions } from '../src/application/index.js';

function requireEvidence(test, code) {
  if (!test) throw Object.assign(new Error(code), { code });
}
const same = (a, b) => Buffer.from(a).equals(Buffer.from(b));

/** Reads original committed byte prefixes. Every retained response must match
 * the source, offset, timestamp, receipt identity and recorded token quantities. */
async function projectSources(db, salt, configuration, from, through) {
  const generation = readCommitSeq(db);
  const sources = db.prepare(`SELECT DISTINCT s.id,s.source_local,s.lineage_json,s.scanned_bytes,s.size_bytes,
      s.file_id FROM source s JOIN usage_event u ON u.source_id=s.id
    WHERE ${localIndexSshSourceExpression(db)} AND s.quarantine_code IS NULL
      AND u.source_offset<=s.scanned_bytes AND u.observed_at_ms BETWEEN ? AND ?`).all(from, through);
  requireEvidence(sources.length > 0 && sources.length <= 256, "recovery_source_count");
  const targets = new Map(sources.map(s => [Buffer.from(s.source_local).toString("hex"), s]));
  const collected = [];
  const events = db.prepare(`SELECT u.*,m.model_id AS model FROM usage_event u
    JOIN model m ON m.id=u.model_id WHERE source_id=? AND source_offset<=? ORDER BY source_offset`);
  for (const alias of configuration.aliases) {
    const reader = createSshCodexRolloutReader(codexSshRolloutReaderOptions({ alias, executable: configuration.executable,
      reviewedModelIds: REVIEWED_CODEX_MODEL_IDS, timeoutMs: 60_000 }));
    const inventory = await reader.discover({ historical: true });
    requireEvidence(inventory.status === "discovered", "recovery_discovery_failed");
    for (const candidate of inventory.sources) {
      const key = localDigest(salt, "unified-index-ssh-source", alias + "\0" + candidate.key).toString("hex");
      const source = targets.get(key);
      if (!source) continue;
      const cursor = JSON.parse(source.lineage_json);
      const historical = { threadKey: cursor.carry.threadKey, committed: source.scanned_bytes, committedAnchor: cursor.anchor };
      const retained = new Map(events.all(source.id, source.scanned_bytes).map(e => [e.source_offset, e]));
      const matched = [], quota = [];
      let position = { offset: 0 };
      while (position.offset < source.scanned_bytes) {
        const page = await reader.read({ key: candidate.key, historical, ...position });
        requireEvidence(page.status === "page" && page.rejectedUsage === 0 && !page.deferred
          && page.offset > position.offset && page.offset <= source.scanned_bytes, "recovery_incomplete_prefix");
        for (const row of page.rows) {
          const event = retained.get(row.end);
          if (!event) continue;
          const c = canonicalComponents({ ...row.tokens, cache_write_input_tokens: row.tokens.cache_write_input_tokens ?? 0 });
          requireEvidence(row.threadKey === historical.threadKey && row.evidence.billingSurface !== "openai_api"
            && event.observed_at_ms === row.at && same(event.event_key, localDigest(salt, "unified-index-response", row.responseKey))
            && event.tokens_in_uncached === c.inputUncachedTokens && event.tokens_in_cache_read === c.inputCacheReadTokens
            && event.tokens_in_cache_write === c.inputCacheWriteTokens && event.tokens_out_combined === row.tokens.output_tokens
            && event.tokens_out_reasoning === c.outputReasoningTokens && event.tokens_out_text === c.outputTextTokens
            && Boolean(event.flags & 4) === (row.tokens.cache_write_input_tokens === null)
            && (row.evidence.model === null || event.model === "unknown" || event.model === row.evidence.model), "recovery_response_mismatch");
          matched.push({ event, model: row.evidence.model, turn: row.turnKey });
          retained.delete(row.end);
        }
        quota.push(...page.quota);
        position = { offset: page.offset, anchor: page.anchor, prefixDigest: page.prefixDigest,
          previous: page.stat, carry: page.carry };
      }
      requireEvidence(retained.size === 0 && cursor.anchor === position.anchor
        && (!cursor.prefixDigest || cursor.prefixDigest === position.prefixDigest), "recovery_identity_mismatch");
      collected.push({ source, registration: sshRegistrationKey(alias), matched, quota });
      targets.delete(key);
    }
  }
  requireEvidence(!targets.size && readCommitSeq(db) === generation, "recovery_history_changed_or_missing");
  return { generation, collected };
}

export function publishHistoricalReceipts(db, salt, { generation, collected }) {
  const writer = createLocalIndexWriter(db, { deviceSalt: salt });
  writer.begin();
  try {
    requireEvidence(readCommitSeq(db) === generation, "recovery_generation_changed");
    let changedSources = 0;
    for (const { source, registration, matched, quota } of collected) {
      const originTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ssh_source_origin'").get();
      const oldOrigin = originTable && db.prepare("SELECT registration_key FROM ssh_source_origin WHERE source_id=?").get(source.id);
      setLocalIndexSshOrigin(db, source.id, registration);
      ensureLocalIndexSshQuotaPercent(db);
      const origin = db.prepare("SELECT registration_key FROM ssh_source_origin WHERE source_id=?").get(source.id);
      requireEvidence(origin && same(origin.registration_key, registration), "recovery_registration_conflict");
      const existingTurn = db.prepare("SELECT turn_key FROM ssh_response_turn WHERE source_id=? AND source_offset=?");
      const turnInsert = db.prepare("INSERT INTO ssh_response_turn VALUES(?,?,?)");
      const receipt = db.prepare("SELECT * FROM ssh_quota_receipt WHERE source_id=? AND source_offset=?");
      const put = db.prepare(`INSERT INTO ssh_quota_receipt(source_id,source_offset,turn_key,observed_at_ms,plan_type,reset_at_ms,used_percent)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(source_id,source_offset) DO UPDATE SET used_percent=excluded.used_percent WHERE used_percent IS NULL`);
      const previousQuota = db.prepare("SELECT count(*) n,min(observed_at_ms) lo,max(observed_at_ms) hi FROM ssh_quota_receipt WHERE source_id=?").get(source.id);
      let changed = oldOrigin?.registration_key ? 0 : 1;
      const correction = db.prepare("UPDATE usage_event SET model_id=? WHERE source_id=? AND source_offset=? AND model_id=?");
      for (const { event, model, turn } of matched) {
        if (model && model !== "unknown" && event.model === "unknown") {
          changed += Number(correction.run(writer.internModel(model, "recognized"), source.id, event.source_offset, event.model_id).changes);
        }
        if (turn === null) continue;
        const key = localDigest(salt, "ssh-quota-turn-v1", turn);
        const prior = existingTurn.get(source.id, event.source_offset);
        if (prior) requireEvidence(same(prior.turn_key,key), "recovery_turn_conflict");
        else changed += Number(turnInsert.run(source.id,event.source_offset,key).changes);
      }
      for (const row of quota) {
        const key = localDigest(salt, "ssh-quota-turn-v1", row.turnKey);
        const old = receipt.get(source.id,row.end);
        if (old) requireEvidence(same(old.turn_key,key) && old.observed_at_ms===row.at && old.plan_type===row.plan
          && old.reset_at_ms===row.resetAt*1000 && (old.used_percent===null || old.used_percent===row.usedPercent), "recovery_quota_conflict");
        changed += Number(put.run(source.id,row.end,key,row.at,row.plan,row.resetAt*1000,row.usedPercent).changes);
      }
      if (changed) {
        changedSources++;
        const quotaCount = db.prepare("SELECT count(*) n,min(observed_at_ms) lo,max(observed_at_ms) hi FROM ssh_quota_receipt WHERE source_id=?").get(source.id);
        const factCounts = [];
        if (matched.length) {
          const lower = matched.reduce((at, row) => Math.min(at, row.event.observed_at_ms), Infinity);
          const upper = matched.reduce((at, row) => Math.max(at, row.event.observed_at_ms), -Infinity);
          factCounts.push({ factKind: "usage", oldCount: matched.length, newCount: matched.length,
            oldMinAtMs: lower, oldMaxAtMs: upper, newMinAtMs: lower, newMaxAtMs: upper });
        }
        if (quotaCount.n) {
          factCounts.push({ factKind: "quota", oldCount: previousQuota.n, newCount: quotaCount.n,
            oldMinAtMs: previousQuota.lo, oldMaxAtMs: previousQuota.hi, newMinAtMs: quotaCount.lo, newMaxAtMs: quotaCount.hi });
        }
        writer.recordSourceChange({ sourceId: source.id, mode: "fact_correction", confidence: "exact",
          oldFileId: source.file_id, newFileId: source.file_id,
          oldScannedBytes: source.scanned_bytes, newScannedBytes: source.scanned_bytes,
          oldSizeBytes: source.size_bytes, newSizeBytes: source.size_bytes,
          oldEventCount: matched.length, newEventCount: matched.length, factCounts });
      }
    }
    if (changedSources) db.prepare("UPDATE store_state SET calculation_revision=calculation_revision+1 WHERE id=1").run();
    const publication=writer.commit({bumpSeq:changedSources>0,sourcesChanged:changedSources});
    return {changedSources,publication};
  } catch (error) { writer.rollback(); throw error; }
}

async function copyIndex(db, destination) {
  const adapter = createWindowsFilesystemAdapter();
  adapter.ensureDirectory(dirname(destination));
  adapter.createFile(destination, Buffer.alloc(0)); // O_EXCL, private DACL
  await backup(db, destination);
  const copy = openLocalIndexStore(destination, { readOnly: true });
  try {
    requireEvidence(readCommitSeq(copy) === readCommitSeq(db)
      && copy.prepare("PRAGMA quick_check").get().quick_check === "ok", "recovery_backup_invalid");
  } finally { copy.close(); }
}

async function main(args) {
  const [mode, fromText, throughText] = args;
  const from = Date.parse(fromText);
  const through = Date.parse(throughText);
  const hasZone = value => typeof value === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(value);
  requireEvidence(args.length === 3 && ["--inspect", "--apply", "--rehearse"].includes(mode)
    && hasZone(fromText) && hasZone(throughText) && Number.isSafeInteger(from)
    && Number.isSafeInteger(through) && from < through, "recovery_arguments_invalid");
  const config = readLocalSshConfiguration(process.env);
  requireEvidence(config.status === "configured", "recovery_hosts_unconfigured");
  const paths = defaultLocalUsageExplainerPaths();
  const salt = await readExistingDeviceSalt(paths.secretFile);
  const db = openLocalIndexStore(paths.indexFile, { readOnly: true });
  let batch;
  let target = paths.indexFile;
  try {
    batch = await projectSources(db, salt, config, from, through);
    if (mode !== "--inspect") {
      const directory = join(dirname(paths.indexFile), "ssh-quota-recovery-" + randomUUID());
      const copy = join(directory, mode === "--rehearse" ? "rehearsal.sqlite" : "before-recovery.sqlite");
      await copyIndex(db, copy);
      if (mode === "--rehearse") target = copy;
    }
  } finally { db.close(); }
  const result = { sources: batch.collected.length,
    responses: batch.collected.reduce((n, s) => n + s.matched.length, 0),
    receipts: batch.collected.reduce((n, s) => n + s.quota.length, 0),
    modelsRecovered: batch.collected.reduce((n, s) => n + s.matched.filter(
      r => r.event.model === "unknown" && r.model && r.model !== "unknown").length, 0) };
  if (mode !== "--inspect") {
    const store = openLocalIndexStore(target);
    try {
      Object.assign(result, publishHistoricalReceipts(store, salt, batch));
      requireEvidence(store.prepare("PRAGMA quick_check").get().quick_check === "ok", "recovery_integrity_failed");
    } finally { store.close(); }
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result)), error => {
    console.error(/^recovery_[a-z_]+$/.test(error.code) ? error.code : "recovery_unavailable");
    process.exitCode = 1;
  });
}
