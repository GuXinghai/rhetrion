import { canonicalComponents } from "./local-index-extract.js";
import { recognizedExportModelId } from "./export/index.js";
import { localDigest } from "./local-index-identity.js";
import { SSH_ROLLOUT_SOURCE_PREFIX } from "./local-index-ssh-identity.js";
import { createLocalIndexSshResponseOverlap } from "./local-index-ssh-response-overlap.js";
import { ROLLUP_TIER_UPDATE_SCHEMA } from "./local-index-rollup.js";
import { reasoningEffortOrdinal } from "./local-index-store.js";
import { normalizeProviderTier } from "./providers/codex/logs.js";

const WORK_VERSION = 1;
const MAX_TIER_CORRECTIONS = 8192;

function subscriptionSurface(billingSurface, sharedSubscription) {
  return sharedSubscription && billingSurface === "unknown" ? "chatgpt_subscription" : billingSurface;
}

function correctSubscriptionTiers({ database, writer, sourceIds, signal, now }) {
  if (sourceIds.length === 0) return false;
  const rows = database.prepare(`SELECT u.source_id,u.source_offset,u.observed_at_ms,
    t.provider_tier_raw,t.tier_source
    FROM usage_event u JOIN tier_semantics t ON t.id=u.tier_id JOIN source s ON s.id=u.source_id
    WHERE u.source_id IN (SELECT value FROM json_each(?)) AND u.source_offset<=s.scanned_bytes
      AND t.billing_surface='unknown'
    ORDER BY u.source_id,u.source_offset LIMIT ?`).all(JSON.stringify(sourceIds), MAX_TIER_CORRECTIONS + 1);
  if (rows.length === 0) return false;
  writer.begin();
  try {
    database.exec(ROLLUP_TIER_UPDATE_SCHEMA);
    const update = database.prepare("UPDATE usage_event SET tier_id=? WHERE source_id=? AND source_offset=?");
    const sourceInfo = database.prepare(`SELECT s.scanned_bytes,s.size_bytes,
      (SELECT COUNT(*) FROM usage_event u WHERE u.source_id=s.id AND u.source_offset<=s.scanned_bytes) AS events
      FROM source s WHERE s.id=?`);
    const ranges = new Map();
    for (const row of rows.slice(0, MAX_TIER_CORRECTIONS)) {
      signal?.throwIfAborted();
      const tierId = writer.internTier(normalizeProviderTier(row.provider_tier_raw, {
        billingSurface: "chatgpt_subscription", tierSource: row.tier_source,
      }));
      update.run(tierId, row.source_id, row.source_offset);
      const range = ranges.get(row.source_id) ?? { count: 0, from: row.observed_at_ms, to: row.observed_at_ms };
      range.count++;
      range.from = Math.min(range.from, row.observed_at_ms);
      range.to = Math.max(range.to, row.observed_at_ms);
      ranges.set(row.source_id, range);
    }
    for (const [sourceId, { count, from, to }] of ranges) {
      const source = sourceInfo.get(sourceId);
      writer.recordSourceChange({ sourceId, mode: "fact_correction", confidence: "exact",
        oldScannedBytes: source.scanned_bytes, newScannedBytes: source.scanned_bytes,
        oldSizeBytes: source.size_bytes, newSizeBytes: source.size_bytes,
        oldEventCount: source.events, newEventCount: source.events, createdAtMs: now,
        factCounts: [{ factKind: "usage", oldCount: count, newCount: count,
          oldMinAtMs: from, oldMaxAtMs: to, newMinAtMs: from, newMaxAtMs: to }],
        partitions: [{ partitionKind: "usage_time_range", partitionKey: `usage_time_range:${sourceId}`,
          lowerMs: from, upperMs: to, basisKind: "fact_delta" }],
      });
    }
    writer.commit({ sourcesChanged: ranges.size });
    return rows.length > MAX_TIER_CORRECTIONS;
  } catch (error) {
    writer.rollback();
    throw error;
  }
}

function selectRolloutBatch(target) {
  const [newest, ...backlog] = target.inventory;
  if (!newest) return [];
  const candidates = [newest];
  for (let i = 0; i < Math.min(3, backlog.length); i++) {
    candidates.push(backlog[target.index]);
    target.index = (target.index + 1) % backlog.length;
  }
  return candidates;
}

export function createLocalIndexSshPoller(targets, { now = Date.now, quotaProof = null, sharedSubscription = false } = {}) {
  const configured = targets.map(target => ({ ...target, inventory: [], discoveredAt: -Infinity, index: 0,
    inventoryKeys: new Set(), pendingTierCorrection: false }));
  return async ({ database, writer, deviceSalt, signal, canWrite }) => {
    const totals = { inserted: 0, bytes: 0, deferred: 0 };
    const find = database.prepare("SELECT id, session_id, surface_id, path, mtime_ms, scanned_bytes, size_bytes, lineage_json FROM source WHERE source_local=?");
    const count = database.prepare("SELECT count(*) AS n FROM usage_event WHERE source_id=?");
    const classify = createLocalIndexSshResponseOverlap(database, deviceSalt);
    const matchingQuota = quotaProof && database.prepare(`
      SELECT COUNT(DISTINCT q.observed_at_ms) AS n
      FROM quota_occurrence q JOIN source f ON f.id=q.source_id
      WHERE q.provider='openai_codex' AND q.limit_id='codex' AND q.duration_mins=10080
        AND q.admission='admitted' AND q.source_offset<=f.scanned_bytes
        AND q.plan_type=? AND q.resets_at_ms=? AND q.observed_at_ms IN (?, ?)`)
      .get(quotaProof.plan, quotaProof.resetAt * 1000, quotaProof.fromMs, quotaProof.throughMs).n === 2;
    for (const target of configured) {
      signal?.throwIfAborted();
      if (now() - target.discoveredAt >= 60_000) {
        const result = await target.reader.discover({ signal });
        target.discoveredAt = now();
        if (result.status !== "discovered") { totals.deferred++; continue; }
        target.inventory = result.sources.toSorted((a, b) => a.stat.mtime.localeCompare(b.stat.mtime) * -1);
        if (sharedSubscription) {
          const keys = new Set(result.sources.map(source => source.key));
          target.pendingTierCorrection ||= !keys.isSubsetOf(target.inventoryKeys);
          target.inventoryKeys = keys;
        }
        target.index %= Math.max(1, target.inventory.length - 1);
      }
      const sourceKey = candidate => localDigest(deviceSalt, "unified-index-ssh-source", target.alias + "\0" + candidate.key);
      if (target.pendingTierCorrection && canWrite()) {
        const sourceIds = target.inventory.flatMap(candidate => {
          const source = find.get(sourceKey(candidate));
          return source === undefined ? [] : [source.id];
        });
        target.pendingTierCorrection = correctSubscriptionTiers({ database, writer, sourceIds, signal, now: now() });
      }
      for (const candidate of selectRolloutBatch(target)) {
        signal?.throwIfAborted();
        if (!canWrite()) return totals;
        const key = sourceKey(candidate);
        const prior = find.get(key);
        const cursor = prior ? JSON.parse(prior.lineage_json) : {};
        const workThrough = prior?.scanned_bytes > 0 && cursor.workVersion !== WORK_VERSION ? prior.scanned_bytes : null;
        const position = workThrough === null ? cursor : cursor.workBackfill ?? { previous: cursor.previous };
        const page = await target.reader.read({ key: candidate.key, ...position, workThrough,
          workAnchor: workThrough === null ? null : cursor.anchor, signal });
        signal?.throwIfAborted();
        if (page.status === "unchanged") continue;
        if (page.status !== "page") {
          totals.deferred++;
          if (page.status === "transport_unavailable") break;
          continue;
        }
        totals.bytes += page.bytesRead;
        const inserted = publish({ writer, deviceSalt, classify, find, count, key, prior, page, cursor, workThrough,
          quotaProof: matchingQuota ? quotaProof : null, sharedSubscription, now: now() });
        if (inserted === null) totals.deferred++;
        else totals.inserted += inserted;
      }
    }
    return totals;
  };
}

function positionOf(page) {
  return { offset: page.offset, previous: page.stat, anchor: page.anchor, carry: page.carry, deferred: page.deferred };
}

function publish({ writer, deviceSalt, classify, find, count, key, prior, page, cursor, workThrough, quotaProof, sharedSubscription, now }) {
  writer.begin();
  try {
    const receiptRows = page.rows.filter(row => row.evidence.billingSurface !== "openai_api");
    const statuses = classify(receiptRows);
    if ((find.get(key)?.lineage_json ?? null) !== (prior?.lineage_json ?? null)
        || statuses.includes("response_conflict") || statuses.includes("thread_overlap_unresolved")) {
      writer.rollback();
      return null;
    }
    const backfill = workThrough !== null;
    const surfaceId = writer.internSurface({ agentScope: "unknown", surface: "local_rollout_unclassified",
      threadSource: "unknown", lineageDisposition: "standalone" });
    const path = SSH_ROLLOUT_SOURCE_PREFIX + key.toString("hex");
    const mtimeMs = Number(BigInt(page.stat.mtime) / 1_000_000n);
    const sizeBytes = page.stat.size;
    const threadKey = page.carry.threadKey;
    const sessionId = threadKey === null ? null
      : writer.internSession(localDigest(deviceSalt, "unified-index-ssh-thread", threadKey));
    if (backfill && prior.session_id !== sessionId) throw new Error("local_index_ssh_thread_identity_conflict");
    const source = backfill ? { id: prior.id, created: false }
      : writer.registerSource({ sourceLocal: key, sessionId, surfaceId, path, rolloutKey: path, sizeBytes, mtimeMs });
    const oldEventCount = count.get(source.id).n;
    let minAt = Infinity;
    let maxAt = -Infinity;
    let inserted = 0;
    for (const [index, row] of receiptRows.entries()) {
      if (statuses[index] !== "needs_thread_admission") continue;
      const model = recognizedExportModelId(row.evidence.model);
      const quota = row.evidence.weeklyQuota;
      const linked = quotaProof !== null && quota?.resetAt === quotaProof.resetAt && quota.plan === quotaProof.plan
        && row.at > quotaProof.fromMs && row.at <= quotaProof.throughMs;
      const tier = normalizeProviderTier(row.evidence.tier, {
        billingSurface: subscriptionSurface(row.evidence.billingSurface, sharedSubscription),
        tierSource: row.evidence.tier === null ? "unobserved" : "turn_override",
      });
      if (row.threadKey !== threadKey) throw new Error("local_index_ssh_thread_identity_conflict");
      const cacheWriteAssumedZero = row.tokens.cache_write_input_tokens === null;
      const c = canonicalComponents({ ...row.tokens, cache_write_input_tokens: row.tokens.cache_write_input_tokens ?? 0 });
      inserted += writer.writeUsageEvent({
        sourceId: source.id, sourceOffset: row.end, observedAtMs: row.at, responseUsage: true, sshEvidence: true,
        eventKey: localDigest(deviceSalt, "unified-index-response", row.responseKey), sessionId, surfaceId,
        modelId: writer.internModel(model ?? "unknown", model ? "recognized" : "missing"),
        accountScopeId: writer.internAccountScope(linked ? { status: "available", reason: "ssh_weekly_match",
          planType: quotaProof.plan, scopeLocal: localDigest(deviceSalt, "unified-index-ssh-quota",
            JSON.stringify(quotaProof)) } : { status: "unavailable", reason: "missing_account" }),
        tierId: writer.internTier(tier), reasoningEffort: reasoningEffortOrdinal(row.evidence.effort), cacheWriteAssumedZero,
        tokensInUncached: c.inputUncachedTokens, tokensInCacheRead: c.inputCacheReadTokens,
        tokensInCacheWrite: c.inputCacheWriteTokens, tokensOutText: c.outputTextTokens,
        tokensOutReasoning: c.outputReasoningTokens, tokensOutCombined: row.tokens.output_tokens,
        totalInputContext: row.tokens.input_tokens,
      });
      minAt = Math.min(minAt, row.at);
      maxAt = Math.max(maxAt, row.at);
    }
    const factCounts = [];
    if (inserted > 0) factCounts.push({ factKind: "usage", oldCount: 0, newCount: inserted, newMinAtMs: minAt, newMaxAtMs: maxAt });
    let workCount = 0;
    let workFrom = Infinity;
    let workTo = -Infinity;
    for (const row of page.work ?? []) {
      if (sessionId === null) throw new Error("local_index_ssh_thread_identity_conflict");
      const added = writer.writeWorkFact({ sourceId: source.id, sourceOffset: row.end, sessionId,
        taskKey: localDigest(deviceSalt, "ssh-task-work-v1", threadKey + "\0" + row.taskKey),
        observedAtMs: row.at, kind: row.kind, durationMs: row.durationMs });
      if (!added) continue;
      workCount += added;
      workFrom = Math.min(workFrom, Math.max(0, row.at - (row.durationMs ?? 0)));
      workTo = Math.max(workTo, row.at);
    }
    if (workCount > 0) factCounts.push({ factKind: "work", oldCount: 0, newCount: workCount, newMinAtMs: workFrom, newMaxAtMs: workTo });
    const nextCursor = !backfill ? { ...positionOf(page), workVersion: WORK_VERSION }
      : page.offset === workThrough ? { ...cursor, carry: { ...cursor.carry, workForeign: page.carry.workForeign ?? false },
        workVersion: WORK_VERSION, workBackfill: null }
        : { ...cursor, workBackfill: positionOf(page) };
    const scannedBytes = backfill ? prior.scanned_bytes : page.offset;
    const committedSize = backfill ? prior.size_bytes : sizeBytes;
    writer.commitSourceState(source.id, {
      sessionId, surfaceId: backfill ? prior.surface_id : surfaceId, path, rolloutKey: path,
      sizeBytes: committedSize, mtimeMs: backfill ? prior.mtime_ms : mtimeMs, scannedBytes,
      lineageJson: JSON.stringify(nextCursor),
    });
    if (factCounts.length) writer.recordSourceChange({
      sourceId: source.id, mode: source.created ? "new" : "append",
      oldScannedBytes: Number(prior?.scanned_bytes ?? 0), newScannedBytes: scannedBytes,
      oldSizeBytes: Number(prior?.size_bytes ?? 0), newSizeBytes: committedSize,
      oldEventCount, newEventCount: oldEventCount + inserted, confidence: "exact",
      factCounts,
      createdAtMs: now,
    });
    writer.commit({ bumpSeq: factCounts.length > 0 });
    return inserted;
  } catch (error) {
    writer.rollback();
    throw error;
  }
}
