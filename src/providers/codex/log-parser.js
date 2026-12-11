import {
  CODEX_LOG_RELEVANT_LINE_NEEDLES,
  canonicalComponentAvailability,
  canonicalComponents,
  canonicalRateLimitSnapshot,
  canonicalRateLimitWindows,
  codexSessionMetaIdentity,
  createLeadingRateLimitGate,
  cumulativeSnapshotKey,
  cumulativeUsageDelta,
  deltaComponentPresence,
  extractToolObservations,
  normalizeTokenUsage,
  rolloutTimestampMs,
  sameUsage,
  throwIfAborted,
  tokenComponentPresence,
} from "./log-normalization.js";
import { normalizeProviderTier } from "./tier-normalization.js";
import { createResponseUsagePlan } from './response-usage.js';
import { projectCompactionUsageLine } from './compaction-usage-receipt.js';
import { CODEX_WORK_LIFECYCLE_EVENT_TYPES, codexWorkLifecycle } from './work-lifecycle.js';
import { codexLegacyUsageEligible, codexRolloutDeclaration, codexDeclarationAppliesAt,
  codexRecordThreadOwnership,
  mergeCodexDeclarationField, parseCodexFactLine, projectCodexModelDeclaration } from './source-facts.js';

// Tolerance when deciding that a cumulative delta "materially exceeds" the
// co-reported per-turn `last_token_usage`. The counters are exact integers
// written by one process, so this absorbs only rounding/reporting noise; it is
// deliberately not a plausibility band. Measured on the live corpus
// (~/.codex sessions from Jun 16), two cumulative streams interleave
// line-by-line within one rollout (~5.5236B vs ~5.5224B, both climbing) and
// counters reset mid-file; charging the inter-stream swing as a delta
// materialized ~378 phantom events totaling 13.02B tokens in one session,
// while `last_token_usage` stayed honest (125k-240k per turn) throughout.
// Restated in src/local-index-extract.js; keep the two identical.
export const CUMULATIVE_DELTA_VS_LAST_TOLERANCE_TOKENS = 16;

export function createCodexLogParser({ lineReader, createSha256 }) {
  function toolSnapshotKey(line) {
    // Only retain an in-memory digest of the already-bounded source line.
    // Inline fork prefixes copy whole records; a reused call id alone does
    // not establish replay. Keep this domain separate from cumulative keys.
    return `tool-line:v1:${createSha256()
      .update("app-usagemonitor/scanner-tool-snapshot-line/v1\0")
      .update(line, "utf8").digest("hex")}`;
  }

  function boundedScannerLines(
    source,
    resourceGuard,
    maximumTotalBytes = Number.POSITIVE_INFINITY,
    signal = null,
  ) {
    return lineReader.readBoundedUtf8Lines(source, {
      maximumLineBytes: resourceGuard?.limits.maximumLineBytes,
      resourceGuard,
      oversizedIrrelevantNeedles: CODEX_LOG_RELEVANT_LINE_NEEDLES,
      maximumTotalBytes,
      signal,
      lineFrameProjector:projectCompactionUsageLine,
    });
  }

  function addToolObservation(target, bySource, serverUnits, observation) {
    target[observation.toolClass] = (target[observation.toolClass] ?? 0) + 1;
    const sourceCounts = bySource[observation.sourceKind] ??= {};
    sourceCounts[observation.toolClass] = (sourceCounts[observation.toolClass] ?? 0) + 1;
    if (observation.serverBillableUnit) {
      serverUnits[observation.serverBillableUnit] = (serverUnits[observation.serverBillableUnit] ?? 0) + 1;
    }
  }

  async function collectCumulativeSnapshotKeys(
    source,
    target,
    resourceGuard = null,
    maximumTotalBytes = Number.POSITIVE_INFINITY,
    signal = null,
    expectedSessionId = null,
  ) {
    let complete = true;
    for await (const line of boundedScannerLines(
      source,
      resourceGuard,
      maximumTotalBytes,
      signal,
    )) {
      throwIfAborted(signal);
      if (line === null) continue;
      if (!line.includes('"token_count"') && !line.includes('"response_item"')) continue;
      let record;
      try {
        record = parseCodexFactLine(line);
      } catch {
        // Excluded rollouts support in-memory lineage only; their parse errors are not emitted.
        complete = false;
        continue;
      }
      if (["foreign", "conflict"].includes(codexRecordThreadOwnership(record.payload, { owner: expectedSessionId }))) continue;
      if (!Number.isFinite(rolloutTimestampMs(record?.timestamp))) continue;
      if (record.type === "response_item") {
        if (extractToolObservations(record.payload).length > 0) {
          target.add(toolSnapshotKey(line));
        }
        continue;
      }
      if (record.type !== "event_msg" || record.payload?.type !== "token_count") continue;
      const total = normalizeTokenUsage(record.payload?.info?.total_token_usage);
      const last = normalizeTokenUsage(record.payload?.info?.last_token_usage);
      const key = cumulativeSnapshotKey(total, last);
      if ((record.payload?.info?.total_token_usage != null && total === null)
          || (record.payload?.info?.last_token_usage != null && last === null)) complete = false;
      if (key) target.add(key);
    }
    return complete;
  }

  async function collectTierTimeline(
    source,
    diagnostics,
    resourceGuard = null,
    maximumTotalBytes = Number.POSITIVE_INFINITY,
    signal = null,
    responseReconciliation = null,
  ) {
    const timeline = [];
    let ordinal = 0;
    for await (const line of boundedScannerLines(
      source,
      resourceGuard,
      maximumTotalBytes,
      signal,
    )) {
      throwIfAborted(signal);
      ordinal += 1;
      if (line === null) continue;
      if (!['"type":"thread_settings_applied"', '"type":"turn_context"',
        '"type":"session_meta"', '"type":"token_count"', '"type":"task_started"',
        '"type":"token_usage_record"','"type":"compacted"','"type":"model_reroute"'].some(needle => line.includes(needle))) continue;
      let record;
      try {
        record = parseCodexFactLine(line);
      } catch {
        if (line.includes('"type":"token_usage_record"')) {
          const error = new Error('codex_response_usage_invalid');error.code = error.message;throw error;
        }
        continue;
      }
      const timestampMs = rolloutTimestampMs(record?.timestamp);
      const timestamp = Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : null;
      if (record?.type === "session_meta") {
        responseReconciliation?.observe(record, ordinal);
      } else if (timestamp !== null || record?.type === "token_usage_record") {
        // Reconciliation and emission must agree about admissible instants.
        // Modern responses keep their existing invalid-timestamp diagnostic.
        record.timestamp = timestamp;
        responseReconciliation?.observe(record, ordinal);
      } else {
        responseReconciliation?.observe(null, ordinal);
      }
      const observation = responseReconciliation?.declaration(record)?.tier ?? null;
      if (observation === null || observation.status === "omitted") continue;
      if (timestamp === null) continue;
      if (observation.status === "malformed") {
        diagnostics.malformedTierSettingEvents += 1;
        diagnostics.malformedAccountingRecords += 1;
        continue;
      }
      const rawTier = observation.rawTier;
      const normalized = normalizeProviderTier(rawTier, {
        billingSurface: "chatgpt_subscription",
        tierSource: observation.tierSource,
        tierObservedAt: timestamp,
      });
      diagnostics.tierSettingEvents += 1;
      diagnostics.tierSettingCounts[normalized.codexSpeedMode] = (diagnostics.tierSettingCounts[normalized.codexSpeedMode] ?? 0) + 1;
      timeline.push({ ordinal, rawTier, tierSource: observation.tierSource, timestamp, timestampMs });
    }
    // Build chronological state only from the physical prefix already read.
    // Equal timestamps retain source order; a later line cannot backfill an
    // earlier request even when the clock ties or moves backwards.
    let effective = null;
    return timeline.map((observation) => {
      const merged = mergeCodexDeclarationField(effective === null ? null : {
        value: { rawTier: effective.rawTier, tierSource: effective.tierSource }, atMs: effective.timestampMs,
      }, { status: "observed", value: { rawTier: observation.rawTier, tierSource: observation.tierSource } },
      observation.timestampMs, (a, b) => a?.rawTier === b?.rawTier);
      effective = { ...observation, rawTier: merged.value?.rawTier ?? null,
        tierSource: merged.value?.tierSource ?? observation.tierSource,
        timestampMs: merged.atMs, timestamp: new Date(merged.atMs).toISOString() };
      return { ordinal: observation.ordinal, effective };
    });
  }

  function tierAt(timeline, timestampMs, inheritedTier = null, ordinal = Infinity) {
    let lower = 0;
    let upper = timeline.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      if (timeline[middle].ordinal <= ordinal) lower = middle + 1;
      else upper = middle;
    }
    const current = lower === 0 ? null : timeline[lower - 1].effective;
    return current === null ? inheritedTier
      : codexDeclarationAppliesAt(current.timestampMs, timestampMs) ? current : null;
  }

  async function collectHistorySeed(source, {
    seedModel = null,
    seedModelDeclaration = null,
    projectModelDeclaration = null,
    seedTotals = null,
    seedTotalsPresence = null,
    seedTier = null,
    seedSnapshots = null,
    includeSnapshots = false,
    resourceGuard = null,
    maximumTotalBytes = Number.POSITIVE_INFINITY,
    signal = null,
    expectedSessionId = null,
  } = {}) {
    let model = seedModel;
    let modelDeclaration = seedModelDeclaration;
    let modelDeclarationAtMs = null;
    let modelAtMs = null;
    let totals = seedTotals;
    let totalsPresence = seedTotalsPresence;
    let ownTier = null;
    function mergeOwnTier(observation, timestampMs) {
      const merged = mergeCodexDeclarationField(ownTier === null ? null : {
        value: { rawTier: ownTier.rawTier, tierSource: ownTier.tierSource }, atMs: ownTier.timestampMs,
      }, { status: "observed", value: { rawTier: observation.rawTier, tierSource: observation.tierSource } },
      timestampMs, (a, b) => a?.rawTier === b?.rawTier);
      ownTier = { rawTier: merged.value?.rawTier ?? null,
        tierSource: merged.value?.tierSource ?? observation.tierSource,
        timestamp: new Date(merged.atMs).toISOString(), timestampMs: merged.atMs, inherited: true };
    }
    const snapshots = includeSnapshots
      ? new Set(seedSnapshots ?? [])
      : null;
    for await (const line of boundedScannerLines(
      source,
      resourceGuard,
      maximumTotalBytes,
      signal,
    )) {
      throwIfAborted(signal);
      if (line === null
          || !CODEX_LOG_RELEVANT_LINE_NEEDLES.some((needle) => (
            line.includes(needle)
          ))) continue;
      let record;
      try {
        record = parseCodexFactLine(line);
      } catch {
        // The source's ordinary complete scan owns diagnostics and rejection.
        continue;
      }
      const timestampMs = rolloutTimestampMs(record?.timestamp);
      if (!Number.isFinite(timestampMs)) continue;
      if (record.type !== "session_meta"
          && ["foreign", "conflict"].includes(codexRecordThreadOwnership(record.payload, { owner: expectedSessionId }))) continue;
      if (record.type === "turn_context") {
        const declaration = codexRolloutDeclaration(record, { owner: expectedSessionId });
        if (declaration === null) continue;
        if (declaration.model.status !== "omitted") {
          const merged = mergeCodexDeclarationField({ value: model, atMs: modelAtMs }, declaration.model, declaration.atMs);
          model = merged.value; modelAtMs = merged.atMs;
          if (projectModelDeclaration !== null) {
            const projected = projectCodexModelDeclaration(record.payload, projectModelDeclaration);
            const safe = mergeCodexDeclarationField({ value: modelDeclaration, atMs: modelDeclarationAtMs },
              projected === undefined ? declaration.model : { status: "observed", value: projected }, declaration.atMs,
              (a, b) => JSON.stringify(a) === JSON.stringify(b));
            modelDeclaration = safe.value; modelDeclarationAtMs = safe.atMs;
          }
        }
        const observation = declaration.tier;
        if (observation?.status === "observed") mergeOwnTier(observation, timestampMs);
        continue;
      }
      if (record.type === "response_item") {
        if (snapshots !== null && extractToolObservations(record.payload).length > 0) {
          snapshots.add(toolSnapshotKey(line));
        }
        continue;
      }
      if (record.type !== "event_msg") continue;
      if (record.payload?.type === "thread_settings_applied") {
        const declaration = codexRolloutDeclaration(record, { owner: expectedSessionId });
        if (declaration === null) continue;
        if (declaration.model.status !== "omitted") {
          const merged = mergeCodexDeclarationField({ value: model, atMs: modelAtMs }, declaration.model, declaration.atMs);
          model = merged.value; modelAtMs = merged.atMs;
          if (projectModelDeclaration !== null) {
            const projected = projectCodexModelDeclaration(record.payload.thread_settings, projectModelDeclaration);
            const safe = mergeCodexDeclarationField({ value: modelDeclaration, atMs: modelDeclarationAtMs },
              projected === undefined ? declaration.model : { status: "observed", value: projected }, declaration.atMs,
              (a, b) => JSON.stringify(a) === JSON.stringify(b));
            modelDeclaration = safe.value; modelDeclarationAtMs = safe.atMs;
          }
        }
        const observation = declaration.tier;
        if (observation?.status !== "observed") continue;
        mergeOwnTier(observation, timestampMs);
        continue;
      }
      if (record.payload?.type !== "token_count") continue;
      const nextTotals = normalizeTokenUsage(
        record.payload?.info?.total_token_usage,
      );
      const last = normalizeTokenUsage(
        record.payload?.info?.last_token_usage,
      );
      const snapshot = cumulativeSnapshotKey(nextTotals, last);
      if (snapshot !== null && snapshots !== null) snapshots.add(snapshot);
      if (nextTotals !== null) {
        totals = nextTotals;
        totalsPresence = tokenComponentPresence(
          record.payload?.info?.total_token_usage,
        );
      }
    }
    return Object.freeze({
      model,
      modelDeclaration,
      totals,
      totalsPresence,
      tier: ownTier ?? seedTier,
      snapshots,
    });
  }

  async function parseRollout(source, {
    forked,
    parentReplayProof = false,
    inheritedSnapshots,
    rolloutSnapshots,
    collectOwnSnapshots = false,
    startMs,
    endMs,
    seenEvents,
    seenResponses = new Map(),
    seenToolCalls,
    onUsage,
    onRateLimitSnapshot,
    onToolCall,
    sourceRolloutOrdinal,
    diagnostics,
    toolCallsByClass,
    toolObservationsBySource,
    serverBillableUnits,
    surfaceClassification,
    sourceScopeId,
    sourceOccurrenceScopeId = null,
    sourceDedupeScope,
    resourceGuard,
    maximumTotalBytes = Number.POSITIVE_INFINITY,
    signal = null,
    seedModel = null,
    seedModelDeclaration = null,
    projectModelDeclaration = null,
    seedTotals = null,
    seedTotalsPresence = null,
    seedTier = null,
    expectedSessionId = null,
  }) {
    const invalidBefore = Number(diagnostics.malformedAccountingRecords ?? 0)
      + Number(diagnostics.malformedUsageRecords ?? 0);
    const reconciliation = createResponseUsagePlan({ identityKey: value =>
      createSha256().update('codex-response-usage/v1\0').update(value).digest('hex'),
      projectModelDeclaration });
    const tierTimeline = await collectTierTimeline(
      source,
      diagnostics,
      resourceGuard,
      maximumTotalBytes,
      signal,
      reconciliation,
    );
    const responsePlan = reconciliation.finish();
    // The source was still read through the bounded authenticated scanner.
    // Excluded API sessions supply no usage, quota, tool or work statistics.
    if (responsePlan.excludedApiSession) {
      // A subscription child can still replay this API parent's records.
      // Keep the existing content-free replay keys, never its usage totals.
      const replayProofComplete = !collectOwnSnapshots || await collectCumulativeSnapshotKeys(
        source, rolloutSnapshots, resourceGuard, maximumTotalBytes, signal, expectedSessionId,
      );
      return { openTasksAtEnd: 0, replayProofComplete };
    }
    diagnostics.responseUnverifiedPrefixTurns =
      (diagnostics.responseUnverifiedPrefixTurns ?? 0)
      + responsePlan.diagnostics.unverifiedPrefixTurns;
    let currentModel = seedModel;
    let currentModelDeclaration = seedModelDeclaration;
    let currentModelDeclarationAtMs = null;
    function mergeModelDeclaration(record, declaration) {
      if (projectModelDeclaration === null || declaration.model.status === "omitted") return;
      const target = declaration.kind === "context" ? record.payload : record.payload.thread_settings;
      const projected = projectCodexModelDeclaration(target, projectModelDeclaration);
      const merged = mergeCodexDeclarationField({ value: currentModelDeclaration, atMs: currentModelDeclarationAtMs },
        projected === undefined ? declaration.model : { status: "observed", value: projected }, declaration.atMs,
        (a, b) => JSON.stringify(a) === JSON.stringify(b));
      currentModelDeclaration = merged.value; currentModelDeclarationAtMs = merged.atMs;
    }
    let currentModelAtMs = null;
    let previousTotals = seedTotals;
    let previousTotalsPresence = seedTotalsPresence;
    // Set when the cumulative baseline was re-anchored on a counter
    // regression. Until the next positive swing is derived, the delta from
    // the new anchor may span two interleaved streams, so that swing charges
    // only its own per-turn value when one is present.
    let reAnchored = false;
    const openTaskIds = new Set();
    let sourceRecordOrdinal = 0;
    let sessionMetaSeen = false;
    let ownContextSeen = false;
    const leadingRateLimitGate = createLeadingRateLimitGate();

    // Every movement of the cumulative baseline goes through here, including
    // the skip paths, so a regression observed outside the requested interval
    // or under a replayed fork prefix still counts as stream-switch evidence.
    function rebaseTotals(total, totalPresence) {
      if (previousTotals !== null
          && total.total_tokens < previousTotals.total_tokens) {
        reAnchored = true;
      }
      previousTotals = total;
      previousTotalsPresence = totalPresence;
    }

    // Whether a source's leading reading is trustworthy is a property of the
    // source, not of the requested interval, so readings outside the interval
    // are offered to the gate with no emissible payload. The durable index
    // decides the same way over the same records.
    async function applyGateDecision(decision) {
      for (const withheld of decision.withheld) {
        if (withheld !== null) diagnostics.contradictedLeadingSnapshotsSkipped += 1;
      }
      for (const snapshot of decision.released) {
        if (snapshot === null) continue;
        await onRateLimitSnapshot?.(snapshot);
        diagnostics.rateLimitSnapshots += 1;
      }
    }

    async function gateUnobservedRateLimits(payload, timestampMs) {
      for (const window of canonicalRateLimitWindows(payload?.rate_limits)) {
        await applyGateDecision(
          leadingRateLimitGate.offer(window, timestampMs, null),
        );
      }
    }

    for await (const line of boundedScannerLines(
      source,
      resourceGuard,
      maximumTotalBytes,
      signal,
    )) {
      throwIfAborted(signal);
      sourceRecordOrdinal += 1;
      if (line === null) continue;
      if (!CODEX_LOG_RELEVANT_LINE_NEEDLES.some((needle) => line.includes(needle))) continue;
      let record;
      try {
        record = parseCodexFactLine(line);
      } catch {
        diagnostics.malformedLines += 1;
        if (line.includes('"turn_context"')
            || line.includes('"token_count"')
            || line.includes('"thread_settings_applied"')
            || line.includes('"type":"session_meta"')) {
          diagnostics.malformedAccountingRecords += 1;
        }
        continue;
      }
      if (record.type === "session_meta") {
        const sessionMetaId = codexSessionMetaIdentity(record.payload);
        if (sessionMetaId === null
            || (!sessionMetaSeen && expectedSessionId !== null
              && sessionMetaId !== expectedSessionId)) {
          diagnostics.malformedAccountingRecords += 1;
        }
        sessionMetaSeen = true;
        continue;
      }
      if (["foreign", "conflict"].includes(responsePlan.threadOwnership(record))) continue;
      const timestampMs = rolloutTimestampMs(record?.timestamp);
      if (!Number.isFinite(timestampMs)) {
        diagnostics.malformedTimestamps += 1;
        if (record?.type === "turn_context"
            || (record?.type === "event_msg"
              && ["token_count", "thread_settings_applied"]
                .includes(record?.payload?.type))) {
          diagnostics.malformedAccountingRecords += 1;
        }
        continue;
      }
      const timestamp = new Date(timestampMs).toISOString();

      if (record.type === "turn_context") {
        const declaration = responsePlan.declaration(record);
        if (declaration === null) continue;
        ownContextSeen = true;
        mergeModelDeclaration(record, declaration);
        if (declaration.model.status !== "omitted") {
          const merged = mergeCodexDeclarationField({ value: currentModel, atMs: currentModelAtMs },
            declaration.model, declaration.atMs);
          currentModel = merged.value; currentModelAtMs = merged.atMs;
        }
        continue;
      }

      if (record.type === "event_msg" && record.payload?.type === "thread_settings_applied") {
        const declaration = responsePlan.declaration(record);
        if (declaration === null) continue;
        mergeModelDeclaration(record, declaration);
        if (declaration.model.status !== "omitted") {
          const merged = mergeCodexDeclarationField({ value: currentModel, atMs: currentModelAtMs },
            declaration.model, declaration.atMs);
          currentModel = merged.value; currentModelAtMs = merged.atMs;
        }
        continue;
      }

      if (record.type === "event_msg" && CODEX_WORK_LIFECYCLE_EVENT_TYPES.includes(record.payload?.type)) {
        if (["foreign", "conflict"].includes(responsePlan.threadOwnership(record))) continue;
        if (timestampMs > endMs) continue;
        const work=codexWorkLifecycle(record);
        if (work===null) {
          diagnostics.malformedTaskEvents += 1;
        } else if (work.kind === "start") {
          openTaskIds.add(work.taskId);
        } else {
          openTaskIds.delete(work.taskId);
        }
        continue;
      }

      if (record.type === "response_item") {
        const observations = extractToolObservations(record.payload);
        if (observations.length > 0) {
          if (timestampMs < startMs || timestampMs > endMs) continue;
          if (collectOwnSnapshots || forked) {
            const lineageKey = toolSnapshotKey(line);
            rolloutSnapshots.add(lineageKey);
            if (forked && inheritedSnapshots.has(lineageKey)) {
              diagnostics.replayedToolCallsSkipped += 1;
              continue;
            }
          }
          if (!codexLegacyUsageEligible({ inlineFork: forked, parentProof: parentReplayProof,
            ownContextSeen })) continue;
          const stableId = record.payload?.call_id ?? record.payload?.id;
          const toolKey = [sourceDedupeScope, sourceRecordOrdinal, stableId ?? "no-provider-id", record.payload?.type].join("|");
          if (seenToolCalls.has(toolKey)) {
            diagnostics.replayedToolCallsSkipped += 1;
            continue;
          }
          seenToolCalls.add(toolKey);
          for (const observation of observations) {
            addToolObservation(toolCallsByClass, toolObservationsBySource, serverBillableUnits, observation);
            await onToolCall?.({
              timestamp,
              timestampMs,
              model: (currentModelAtMs === null || codexDeclarationAppliesAt(currentModelAtMs, timestampMs))
                ? currentModel ?? "unknown" : "unknown",
              surfaceClassification,
              ...(sourceScopeId ? { sourceScopeId } : {}),
              ...(sourceOccurrenceScopeId ? { sourceOccurrenceScopeId } : {}),
              sourceRecordOrdinal,
              ...observation,
            });
          }
        }
        continue;
      }
      if (record.type === 'token_usage_record') {
        const response = responsePlan.responseAt(sourceRecordOrdinal);
        if (!response) continue;
        const key = `response:${response.key}`;
        const prior = seenResponses.get(key);
        if (prior !== undefined && prior !== response.verificationKey) {
          const error = new Error('codex_response_usage_identity_conflict');
          error.code = error.message;
          throw error;
        }
        if (prior !== undefined) continue;
        seenResponses.set(key, response.verificationKey);
        if (timestampMs < startMs || timestampMs > endMs) continue;
        seenEvents.add(key);
        const presence = tokenComponentPresence(response.raw);
        if (response.cacheWriteAssumedZero) presence.cache_write_input_tokens = false;
        const tier = Object.hasOwn(response,'requestTier')
          ?response.requestTier:tierAt(tierTimeline, timestampMs, seedTier, sourceRecordOrdinal);
        await onUsage({ timestamp, ...(projectModelDeclaration === null
          ? { model: response.model ?? 'unknown' }
          : { modelDeclaration: response.modelDeclaration ?? projectModelDeclaration(response.model) }),
          raw: response.raw, rawAvailability: presence, components: canonicalComponents(response.raw),
          componentAvailability: canonicalComponentAvailability(presence, response.raw),
          tierSemantics: normalizeProviderTier(tier?.rawTier ?? null, {
            billingSurface: 'chatgpt_subscription', tierSource: tier?.tierSource ?? 'unobserved',
            tierObservedAt: tier?.timestamp ?? null }),
          surfaceClassification, sourceRolloutOrdinal,
          ...(sourceScopeId ? { sourceScopeId } : {}),
          ...(sourceOccurrenceScopeId ? { sourceOccurrenceScopeId } : {}), sourceRecordOrdinal });
        continue;
      }
      if (record.type !== "event_msg" || record.payload?.type !== "token_count") continue;

      const info = record.payload?.info;
      const totalPresence = tokenComponentPresence(info?.total_token_usage);
      const lastPresence = tokenComponentPresence(info?.last_token_usage);
      const total = normalizeTokenUsage(info?.total_token_usage);
      const last = normalizeTokenUsage(info?.last_token_usage);
      const malformedInfo = info !== null && info !== undefined
        && (typeof info !== "object" || Array.isArray(info));
      if (malformedInfo
          || (info?.total_token_usage !== null
            && info?.total_token_usage !== undefined && total === null)
          || (info?.last_token_usage !== null
            && info?.last_token_usage !== undefined && last === null)) {
        diagnostics.malformedUsageRecords += 1;
      }
      const cumulativeKey = cumulativeSnapshotKey(total, last);
      if (cumulativeKey) rolloutSnapshots.add(cumulativeKey);
      if (forked && cumulativeKey && inheritedSnapshots.has(cumulativeKey)) {
        if (total) rebaseTotals(total, totalPresence);
        if (timestampMs >= startMs && timestampMs <= endMs) diagnostics.forkReplayEventsSkipped += 1;
        continue;
      }
      if (timestampMs < startMs || timestampMs > endMs) {
        if (total) rebaseTotals(total, totalPresence);
        await gateUnobservedRateLimits(record.payload, timestampMs);
        continue;
      }
      if (forked && !ownContextSeen) {
        if (total) rebaseTotals(total, totalPresence);
        diagnostics.unattributedForkReplayEventsSkipped += 1;
        continue;
      }
      const rateLimitSnapshot = canonicalRateLimitSnapshot(record.payload?.rate_limits);
      const rateLimitWindows = rateLimitSnapshot?.windows ?? [];
      if (record.payload?.rate_limits === null || record.payload?.rate_limits === undefined) {
        diagnostics.missingRateLimitRecords += 1;
      } else if (rateLimitSnapshot === null) {
        diagnostics.malformedRateLimitRecords += 1;
      }
      for (const window of rateLimitWindows) {
        await applyGateDecision(leadingRateLimitGate.offer(window, timestampMs, {
          timestamp,
          timestampMs,
          window,
          surfaceClassification,
          ...(sourceScopeId ? { sourceScopeId } : {}),
          ...(sourceOccurrenceScopeId ? { sourceOccurrenceScopeId } : {}),
          sourceRecordOrdinal,
        }));
      }
      let usage = null;
      let usagePresence = null;
      if (total) {
        const firstCumulativeRecord = previousTotals === null;
        const regressed = !firstCumulativeRecord
          && total.total_tokens < previousTotals.total_tokens;
        const deltaPresence = deltaComponentPresence(totalPresence, previousTotalsPresence);
        const delta = normalizeTokenUsage(cumulativeUsageDelta(total, previousTotals, deltaPresence));
        const chargePerTurnOnly = reAnchored;
        previousTotals = total;
        previousTotalsPresence = totalPresence;
        if (firstCumulativeRecord || regressed || delta === null) {
          // An initial or discontinuous cumulative snapshot only anchors a
          // stream. Charge independent last-usage evidence when available.
          if (!firstCumulativeRecord) {
            reAnchored = regressed;
            diagnostics.cumulativeCounterRegressions =
              (diagnostics.cumulativeCounterRegressions ?? 0) + 1;
          }
          usage = last;
          usagePresence = lastPresence;
          if (!(last?.total_tokens > 0) && total.total_tokens > 0
              && !responsePlan.suppressLegacyAt(sourceRecordOrdinal)) {
            diagnostics.cumulativePrefixUnattributed += 1;
          }
        } else if (delta.total_tokens > 0) {
          if (last && sameUsage(last, delta)) {
            usage = last;
            usagePresence = lastPresence;
          } else if (last && (chargePerTurnOnly
              || delta.total_tokens
                > last.total_tokens + CUMULATIVE_DELTA_VS_LAST_TOLERANCE_TOKENS)) {
            // The cumulative delta materially exceeds the co-reported
            // per-turn value (or the baseline was just re-anchored after a
            // regression): the excess is an inter-stream gap, not spend.
            // Charge the honest per-turn value.
            usage = last;
            usagePresence = lastPresence;
            diagnostics.lastVsCumulativeMismatches += 1;
            diagnostics.crossStreamDeltasSuppressed =
              (diagnostics.crossStreamDeltasSuppressed ?? 0) + 1;
          } else {
            usage = delta;
            usagePresence = deltaPresence;
            if (last) diagnostics.lastVsCumulativeMismatches += 1;
          }
          reAnchored = false;
        } else if (last && last.total_tokens > 0) {
          diagnostics.duplicateSnapshotsSkipped += 1;
        }
      } else {
        usage = last;
        usagePresence = lastPresence;
        diagnostics.lastOnlyEvents += 1;
      }
      if (responsePlan.suppressLegacyAt(sourceRecordOrdinal)) continue;
      if (!codexLegacyUsageEligible({ inlineFork: forked, parentProof: parentReplayProof,
        ownContextSeen })) {
        diagnostics.unattributedForkReplayEventsSkipped += 1;
        continue;
      }
      if (!usage || (usage.input_tokens === 0 && usage.output_tokens === 0)) continue;

      const qualifiedModel = currentModelAtMs === null
        || codexDeclarationAppliesAt(currentModelAtMs, timestampMs) ? currentModel : null;
      const model = record.payload?.model ?? info?.model ?? qualifiedModel ?? "unknown";
      const eventKey = [sourceDedupeScope, sourceRecordOrdinal, "token_count"].join("|");
      if (seenEvents.has(eventKey)) {
        diagnostics.replayedEventsSkipped += 1;
        continue;
      }
      seenEvents.add(eventKey);
      const effectiveTier = tierAt(tierTimeline, timestampMs, seedTier, sourceRecordOrdinal);
      await onUsage({
        timestamp,
        ...(projectModelDeclaration === null ? { model } : { modelDeclaration:
          record.payload?.model !== null && record.payload?.model !== undefined
            ? projectCodexModelDeclaration(record.payload, projectModelDeclaration) ?? projectModelDeclaration(record.payload.model)
            : info?.model !== null && info?.model !== undefined
              ? projectCodexModelDeclaration(info, projectModelDeclaration) ?? projectModelDeclaration(info.model)
              : (currentModelDeclarationAtMs === null || codexDeclarationAppliesAt(currentModelDeclarationAtMs, timestampMs)
                ? currentModelDeclaration : null) ?? projectModelDeclaration(qualifiedModel) }),
        raw: usage,
        rawAvailability: usagePresence,
        components: canonicalComponents(usage),
        componentAvailability: canonicalComponentAvailability(usagePresence, usage),
        tierSemantics: normalizeProviderTier(effectiveTier?.rawTier ?? null, {
          billingSurface: "chatgpt_subscription",
          tierSource: effectiveTier?.inherited === true
            ? "lineage_inherited"
            : effectiveTier?.tierSource ?? (effectiveTier ? "rollout_thread_settings" : "unobserved"),
          tierObservedAt: effectiveTier?.timestamp ?? null,
        }),
        surfaceClassification,
        sourceRolloutOrdinal,
        ...(sourceScopeId ? { sourceScopeId } : {}),
        ...(sourceOccurrenceScopeId ? { sourceOccurrenceScopeId } : {}),
        sourceRecordOrdinal,
      });
    }
    await applyGateDecision({
      withheld: [],
      released: leadingRateLimitGate.flush(),
    });
    return { openTasksAtEnd: openTaskIds.size,
      replayProofComplete: Number(diagnostics.malformedAccountingRecords ?? 0)
        + Number(diagnostics.malformedUsageRecords ?? 0) === invalidBefore };
  }

  return {
    collectHistorySeed,
    collectCumulativeSnapshotKeys,
    parseRollout,
  };
}
