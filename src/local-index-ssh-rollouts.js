import { canonicalComponents } from "./local-index-extract.js";
import { recognizedExportModelId } from "./export/index.js";
import { localDigest } from "./local-index-identity.js";
import { SSH_ROLLOUT_SOURCE_PREFIX, sshRegistrationKey } from "./local-index-ssh-identity.js";
import { createLocalIndexSshResponseOverlap } from "./local-index-ssh-response-overlap.js";
import { committedPredicate } from "./local-index-rollup.js";
import { ensureLocalIndexSshQuotaPercent, readLocalIndexSshGeneration, reasoningEffortOrdinal, setLocalIndexSshGeneration, setLocalIndexSshOrigin } from "./local-index-store.js";
import { normalizeProviderTier } from "./providers/codex/logs.js";

const WORK_VERSION = 1;
async function readSshSource(reader, controls) {
  try { return await reader.read(controls); }
  catch (error) {
    if (error?.code !== 'codex_ssh_fact_version_unavailable') throw error;
    // A future resume contract blocks this source, not unrelated ingestion.
    return { status: 'fact_state_unavailable' };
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

export function createLocalIndexSshPoller(targets, { now = Date.now } = {}) {
  const configured = targets.map(target => ({ ...target, inventory: [], discoveredAt: -Infinity, index: 0,
    discoveryFailed: false, lastSuccessfulDiscoveryAtMs: null, coverage: new Map() }));
  return async ({ database, writer, deviceSalt, signal, canWrite }) => {
    const totals = { inserted: 0, bytes: 0, deferred: 0 };
    const finish = () => ({ ...totals,
      deferred: Math.max(totals.deferred, configured.reduce((sum, target) =>
        sum + target.inventory.filter(candidate => !target.coverage.has(candidate.key)).length, 0)),
      lastSuccessfulDiscoveryAtMs:
      configured.length > 0 && configured.every(target => target.lastSuccessfulDiscoveryAtMs !== null)
        ? Math.min(...configured.map(target => target.lastSuccessfulDiscoveryAtMs)) : null });
    const find = database.prepare("SELECT id, session_id, surface_id, path, mtime_ms, scanned_bytes, size_bytes, lineage_json FROM source WHERE source_local=?");
    const count = database.prepare("SELECT count(*) AS n FROM usage_event WHERE source_id=?");
    const gaps = database.prepare(`SELECT code,count FROM source_diagnostic
      WHERE source_id=? AND code IN ('sshMalformedUsageRecords','sshLegacyOverlapHeld')`);
    const classify = createLocalIndexSshResponseOverlap(database, deviceSalt);
    const priorWork = database.prepare(`SELECT w.duration_ms
      FROM work_lifecycle_fact w JOIN source s ON s.id=w.source_id
      WHERE s.rollout_key=? AND w.session_id=? AND w.task_key=? AND w.kind=? AND w.observed_at_ms=?
        AND ${committedPredicate("w")} LIMIT 1`);
    for (const target of configured) {
      signal?.throwIfAborted();
      const registrationKey = sshRegistrationKey(target.alias);
      if (now() - target.discoveredAt >= 60_000) {
        const result = await target.reader.discover({ signal });
        if (result.status === "pending") {
          totals.deferred++;
        } else {
          target.discoveredAt = now();
          target.discoveryFailed = result.status !== "discovered";
          if (target.discoveryFailed) { totals.deferred++; continue; }
          target.lastSuccessfulDiscoveryAtMs = target.discoveredAt;
          target.inventory = result.sources.toSorted((a, b) => a.stat.mtime.localeCompare(b.stat.mtime) * -1);
          target.coverage = new Map(target.inventory.flatMap(candidate => {
            const covered = target.coverage.get(candidate.key);
            return covered && ["size", "mtime", "ctime", "inode", "device"].every(field => covered[field] === candidate.stat[field])
              ? [[candidate.key, covered]] : [];
          }));
          target.index %= Math.max(1, target.inventory.length - 1);
        }
      }
      if (target.discoveryFailed) totals.deferred++;
      for (const candidate of selectRolloutBatch(target)) {
        signal?.throwIfAborted();
        if (!canWrite()) { totals.deferred++; return finish(); }
        const rootKey = localDigest(deviceSalt, "unified-index-ssh-source", target.alias + "\0" + candidate.key);
        const rolloutKey = SSH_ROLLOUT_SOURCE_PREFIX + rootKey.toString("hex");
        const generation = readLocalIndexSshGeneration(database, rootKey);
        let key = generation ?? rootKey;
        let prior = find.get(key);
        if (generation !== null && prior === undefined) throw new Error("local_index_ssh_generation_missing");
        let cursor = prior ? JSON.parse(prior.lineage_json) : {};
        let workThrough = prior?.scanned_bytes > 0 && cursor.workVersion !== WORK_VERSION ? prior.scanned_bytes : null;
        const position = workThrough === null ? cursor : cursor.workBackfill ?? { previous: cursor.previous };
        let page = await readSshSource(target.reader, { key: candidate.key, ...position, workThrough,
          workAnchor: workThrough === null ? null : cursor.anchor,
          workPrefixDigest: workThrough === null ? null : cursor.prefixDigest ?? null, signal });
        signal?.throwIfAborted();
        let olderSourceId = null;
        if (page.status === "replaced" && prior) {
          // The old source's offsets remain the checkpoints for its retained
          // facts. The replacement starts at its own offset zero.
          page = await readSshSource(target.reader, { key: candidate.key, workThrough: null, signal });
          signal?.throwIfAborted();
          if (page.status === "page" && page.offset > 0) {
            olderSourceId = prior.id;
            key = localDigest(deviceSalt, "unified-index-ssh-replacement",
              JSON.stringify([key.toString("hex"), page.stat, page.anchor]));
            prior = undefined;
            cursor = {};
            workThrough = null;
          } else {
            totals.deferred++;
            if (page.status === "transport_unavailable") break;
            continue;
          }
        }
        if (page.status === "unchanged") {
          if (position.offset < position.previous?.size || prior && gaps.all(prior.id).some(row => row.count > 0)) {
            target.coverage.delete(candidate.key);
            totals.deferred++;
          } else if (position.previous) target.coverage.set(candidate.key, position.previous);
          continue;
        }
        if (page.status !== "page") {
          target.coverage.delete(candidate.key);
          totals.deferred++;
          if (page.status === "transport_unavailable") break;
          continue;
        }
        totals.bytes += page.bytesRead;
        if (!canWrite()) { totals.deferred++; return finish(); }
        let inserted;
        try {
          inserted = publish({ database, writer, deviceSalt, classify, find, count, gaps, key, prior, page, cursor, workThrough,
            rolloutKey, rootKey, olderSourceId, generation, registrationKey, priorWork, now: now() });
        } catch (error) {
          if (error?.code !== "codex_response_usage_identity_conflict") throw error;
          inserted = null;
        }
        if (inserted === null || page.deferred || (find.get(key) && gaps.all(find.get(key).id).some(row => row.count > 0))
            || page.offset < (workThrough ?? page.stat.size)) {
          totals.deferred++;
          target.coverage.delete(candidate.key);
        } else target.coverage.set(candidate.key, page.stat);
        if (inserted !== null) totals.inserted += inserted;
      }
    }
    return finish();
  };
}

function positionOf(page) {
  return { offset: page.offset, previous: page.stat, anchor: page.anchor, prefixDigest: page.prefixDigest ?? null,
    carry: page.carry, deferred: page.deferred };
}

function publish({ database, writer, deviceSalt, classify, find, count, gaps, key, prior, page, cursor, workThrough,
  rolloutKey, rootKey, olderSourceId, generation, registrationKey, priorWork, now }) {
  writer.begin();
  try {
    const receiptRows = page.rows.filter(row => row.evidence.billingSurface !== "openai_api");
    const statuses = classify(receiptRows);
    if ((find.get(key)?.lineage_json ?? null) !== (prior?.lineage_json ?? null)
        || Buffer.compare(readLocalIndexSshGeneration(database, rootKey) ?? rootKey, generation ?? rootKey) !== 0
        || statuses.includes("response_conflict")) {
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
      : writer.registerSource({ sourceLocal: key, sessionId, surfaceId, path, rolloutKey, sizeBytes, mtimeMs });
    setLocalIndexSshOrigin(database, source.id, source.created ? registrationKey : null);
    ensureLocalIndexSshQuotaPercent(database);
    const receiptTurn = value => localDigest(deviceSalt, "ssh-quota-turn-v1", value);
    const writeTurn = database.prepare("INSERT INTO ssh_response_turn(source_id,source_offset,turn_key) VALUES(?,?,?)");
    const writeQuota = database.prepare(`INSERT INTO ssh_quota_receipt(
      source_id,source_offset,turn_key,observed_at_ms,plan_type,reset_at_ms,used_percent) VALUES(?,?,?,?,?,?,?)`);
    for (const row of page.quota ?? []) {
      writeQuota.run(source.id, row.end, receiptTurn(row.turnKey), row.at, row.plan, row.resetAt * 1000, row.usedPercent);
    }
    const oldEventCount = count.get(source.id).n;
    let minAt = Infinity;
    let maxAt = -Infinity;
    let inserted = 0;
    let heldOverlap = 0;
    for (const [index, row] of receiptRows.entries()) {
      if (statuses[index] === "thread_overlap_unresolved") { heldOverlap++; continue; }
      const model = recognizedExportModelId(row.evidence.model);
      const tier = normalizeProviderTier(row.evidence.tier, {
        billingSurface: row.evidence.billingSurface,
        tierSource: row.evidence.tier === null ? "unobserved" : "turn_override",
      });
      if (row.threadKey !== threadKey) throw new Error("local_index_ssh_thread_identity_conflict");
      const cacheWriteAssumedZero = row.tokens.cache_write_input_tokens === null;
      const c = canonicalComponents({ ...row.tokens, cache_write_input_tokens: row.tokens.cache_write_input_tokens ?? 0 });
      const added = writer.writeUsageEvent({
        sourceId: source.id, sourceOffset: row.end, observedAtMs: row.at, responseUsage: true, sshEvidence: true,
        eventKey: localDigest(deviceSalt, "unified-index-response", row.responseKey), sessionId, surfaceId,
        modelId: writer.internModel(model ?? "unknown", model ? "recognized" : "missing"),
        accountScopeId: writer.internAccountScope({ status: "unavailable", reason: "missing_account" }),
        tierId: writer.internTier(tier), reasoningEffort: reasoningEffortOrdinal(row.evidence.effort), cacheWriteAssumedZero,
        tokensInUncached: c.inputUncachedTokens, tokensInCacheRead: c.inputCacheReadTokens,
        tokensInCacheWrite: c.inputCacheWriteTokens, tokensOutText: c.outputTextTokens,
        tokensOutReasoning: c.outputReasoningTokens, tokensOutCombined: row.tokens.output_tokens,
        totalInputContext: row.tokens.input_tokens,
      });
      if (added && row.turnKey != null) writeTurn.run(source.id, row.end, receiptTurn(row.turnKey));
      inserted += added;
      minAt = Math.min(minAt, row.at);
      maxAt = Math.max(maxAt, row.at);
    }
    const factCounts = [];
    if (inserted > 0) factCounts.push({ factKind: "usage", oldCount: 0, newCount: inserted, newMinAtMs: minAt, newMaxAtMs: maxAt });
    if (page.quota?.length > 0) factCounts.push({ factKind: "quota", oldCount: 0, newCount: page.quota.length });
    let workCount = 0;
    let workFrom = Infinity;
    let workTo = -Infinity;
    for (const row of page.work ?? []) {
      if (sessionId === null) throw new Error("local_index_ssh_thread_identity_conflict");
      const taskKey = localDigest(deviceSalt, "ssh-task-work-v1", threadKey + "\0" + row.taskKey);
      if (generation !== null || olderSourceId !== null) {
        const previous = priorWork.get(rolloutKey, sessionId, taskKey, row.kind, row.at);
        if (previous !== undefined) {
          if (previous.duration_ms !== row.durationMs) { writer.rollback(); return null; }
          continue;
        }
      }
      const added = writer.writeWorkFact({ sourceId: source.id, sourceOffset: row.end, sessionId,
        taskKey,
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
    const diagnostics = Object.fromEntries(gaps.all(source.id).map(({ code, count: n }) => [code, n]));
    if (!backfill && page.rejectedUsage > 0) diagnostics.sshMalformedUsageRecords = (diagnostics.sshMalformedUsageRecords ?? 0) + page.rejectedUsage;
    if (heldOverlap > 0) diagnostics.sshLegacyOverlapHeld = (diagnostics.sshLegacyOverlapHeld ?? 0) + heldOverlap;
    writer.commitSourceState(source.id, {
      sessionId, surfaceId: backfill ? prior.surface_id : surfaceId, path, rolloutKey,
      sizeBytes: committedSize, mtimeMs: backfill ? prior.mtime_ms : mtimeMs, scannedBytes,
      lineageJson: JSON.stringify(nextCursor),
      ...(Object.keys(diagnostics).length > 0 ? { diagnostics } : {}),
    });
    if (factCounts.length) writer.recordSourceChange({
      sourceId: source.id, mode: source.created ? "new" : "append",
      oldScannedBytes: Number(prior?.scanned_bytes ?? 0), newScannedBytes: scannedBytes,
      oldSizeBytes: Number(prior?.size_bytes ?? 0), newSizeBytes: committedSize,
      oldEventCount, newEventCount: oldEventCount + inserted, confidence: "exact",
      factCounts,
      createdAtMs: now,
    });
    if (olderSourceId !== null) {
      writer.markAbsent(olderSourceId);
      setLocalIndexSshGeneration(database, rootKey, key);
    }
    writer.commit({ bumpSeq: source.created || factCounts.length > 0 || olderSourceId !== null
      || heldOverlap > 0 || page.rejectedUsage > 0 });
    return inserted;
  } catch (error) {
    writer.rollback();
    throw error;
  }
}
