import {
  createSnapshotLineage,
  throwIfAborted,
  validAbortSignal,
} from "./log-normalization.js";
import { classifySessionSurface } from "./surface-classification.js";

export function createCodexLogIngestion({
  parserVersion,
  sources,
  parser,
}) {
  return async function scanCodexLogEvents({
    startAt,
    endAt,
    codexHome,
    onUsage = () => {},
    onRateLimitSnapshot,
    onToolCall,
    projectModelDeclaration = null,
    excludeSessionIds = [],
    activeTaskRecencyMs = null,
    sourceScopeForRollout = null,
    sourceOccurrenceScopeForRollout = null,
    resourceGuard = null,
    signal = null,
    rolloutInfos: suppliedRolloutInfos = null,
    openRolloutSource = null,
    verifyRolloutSource = null,
    requireCompleteDiscovery = false,
  }) {
    const startMs = new Date(startAt).getTime();
    const endMs = new Date(endAt).getTime();
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      throw new Error("startAt and endAt must define a valid chronological interval");
    }
    const activeRecencyMs = Number.isFinite(activeTaskRecencyMs) && activeTaskRecencyMs >= 0
      ? activeTaskRecencyMs
      : endMs - startMs;
    const activeCutoffMs = endMs - activeRecencyMs;
    if (suppliedRolloutInfos !== null && !Array.isArray(suppliedRolloutInfos)) {
      throw new TypeError("rolloutInfos must be an array or null");
    }
    if (typeof requireCompleteDiscovery !== "boolean") {
      throw new TypeError("requireCompleteDiscovery must be a boolean");
    }
    if (projectModelDeclaration !== null && typeof projectModelDeclaration !== "function") {
      throw new TypeError("projectModelDeclaration must be a function or null");
    }
    if (sourceOccurrenceScopeForRollout !== null
        && typeof sourceOccurrenceScopeForRollout !== "function") {
      throw new TypeError("sourceOccurrenceScopeForRollout must be a function or null");
    }
    if (!validAbortSignal(signal)) throw new TypeError("signal must be an AbortSignal or null");
    throwIfAborted(signal);
    const rolloutInfos = suppliedRolloutInfos ?? await sources.discoverCodexRolloutInfos({
      codexHome,
      startAt: new Date(Math.min(startMs, activeCutoffMs)).toISOString(),
      endAt,
      resourceGuard,
      signal,
    });
    const discoveryReceipt = sources.codexRolloutDiscoveryReceipt(rolloutInfos);
    if (requireCompleteDiscovery && discoveryReceipt.status === "partial") {
      const reason = Object.keys(discoveryReceipt.reasonCounts).sort()[0]
        ?? "codex_rollout_sources_quarantined";
      const error = new Error(
        "Codex rollout coverage is partial; local metadata export stopped",
      );
      error.name = "CodexRolloutCoverageError";
      error.code = reason;
      error.coverage = Object.freeze({
        skippedSourceCount: Number(discoveryReceipt.skippedSourceCount ?? 0),
        skippedSourceBytes: Number(discoveryReceipt.skippedSourceBytes ?? 0),
        skippedThreadCount: Number(discoveryReceipt.skippedThreadCount ?? 0),
        reasonCounts: Object.freeze({ ...discoveryReceipt.reasonCounts }),
      });
      throw error;
    }
    resourceGuard?.observeSourcePlan(
      rolloutInfos.length,
      rolloutInfos.reduce((sum, info) => sum + info.size, 0),
    );
    throwIfAborted(signal);
    const excludedSessions = new Set(excludeSessionIds.filter((value) => typeof value === "string" && value.length > 0));
    const seenEvents = new Set();
    const seenResponses = new Map();
    const seenToolCalls = new Set();
    const diagnostics = {
      filesScanned: rolloutInfos.length,
      lineageParentsMissing: 0,
      forkRolloutsFailedClosed: 0,
      malformedLines: 0,
      malformedTimestamps: 0,
      malformedAccountingRecords: 0,
      malformedUsageRecords: 0,
      missingRateLimitRecords: 0,
      malformedRateLimitRecords: 0,
      rateLimitSnapshots: 0,
      contradictedLeadingSnapshotsSkipped: 0,
      lastVsCumulativeMismatches: 0,
      responseUnverifiedPrefixTurns: 0,
      cumulativePrefixUnattributed: 0,
      duplicateSnapshotsSkipped: 0,
      replayedEventsSkipped: 0,
      forkReplayEventsSkipped: 0,
      unattributedForkReplayEventsSkipped: 0,
      replayedToolCallsSkipped: 0,
      lastOnlyEvents: 0,
      excludedRollouts: 0,
      malformedTaskEvents: 0,
      activeTaskRolloutsAtEnd: 0,
      tierSettingEvents: 0,
      malformedTierSettingEvents: 0,
      tierSettingCounts: {},
      rolloutsBySurface: {},
      rolloutsByThreadSource: {},
      rolloutsByAgentScope: {},
    };
    const toolCallsByClass = {};
    const toolObservationsBySource = {};
    const serverBillableUnits = {};
    const snapshotsBySession = new Map();
    const replayParentSessionIds = new Set(rolloutInfos
      .filter((info) => info.lineage?.isInlineFork === true)
      .map((info) => info.lineage?.parentId)
      .filter((value) => typeof value === "string" && value.length > 0));
    const replayCandidates = new Map();
    for (const info of rolloutInfos) {
      const sessionId = info.lineage?.sessionId;
      if (!replayParentSessionIds.has(sessionId)) continue;
      const candidates = replayCandidates.get(sessionId) ?? [];
      candidates.push(info);
      replayCandidates.set(sessionId, candidates);
    }
    const replaySnapshotSources = new Set();
    for (const candidates of replayCandidates.values()) {
      const heads = candidates.filter((info) => info.resolvedHead === true);
      if (heads.length === 1) {
        replaySnapshotSources.add(heads[0]);
      } else if (heads.length === 0 && candidates.length === 1) {
        // A sole noncanonical legacy source has no canonical resolved head.
        replaySnapshotSources.add(candidates[0]);
      } else if (heads.length === 0 && candidates.every((info) => !Object.hasOwn(info, "resolvedHead"))) {
        // Older callers may supply their own ordered source infos without
        // head metadata. Preserve that explicit legacy callback contract.
        for (const info of candidates) replaySnapshotSources.add(info);
      }
    }
    const discardedSnapshots = Object.freeze({
      add() { return this; },
      has() { return false; },
    });
    diagnostics.sourceProvenance = sources.summarizeCodexRolloutSources(rolloutInfos, { endAt });
    if (requireCompleteDiscovery) {
      for (const info of rolloutInfos) {
        await sources.assertCompleteRolloutTail(info, signal, resourceGuard);
      }
    }

    async function withRolloutInput(info, operation) {
      const activeSnapshot = typeof openRolloutSource !== "function"
          && info.location === "active"
        ? await sources.openActiveRolloutSnapshot(
          info,
          endMs,
          resourceGuard,
          signal,
        )
        : null;
      const openedSource = typeof openRolloutSource === "function"
        ? await openRolloutSource(info)
        : activeSnapshot?.handle ?? null;
      const sourceInput = openedSource ?? info.path;
      try {
        return await operation(sourceInput);
      } finally {
        try {
          if (activeSnapshot) {
            await sources.verifyActiveRolloutSnapshot(
              info,
              activeSnapshot,
              endMs,
              resourceGuard,
              signal,
            );
          } else if (openedSource
              && typeof verifyRolloutSource === "function") {
            await verifyRolloutSource(info, openedSource);
          }
        } finally {
          await openedSource?.close?.().catch(() => {});
        }
      }
    }

    const byRolloutId = new Map(rolloutInfos
      .filter((info) => typeof info.rolloutId === "string")
      .map((info) => [info.rolloutId, info]));
    const historySeedCache = new Map();
    const resolvingHistorySeeds = new Set();
    async function resolveHistorySeed(info, { includeSnapshots = false } = {}) {
      const chain = [];
      const ownedKeys = [];
      const localKeys = new Set();
      let current = info;
      let inherited = null;
      try {
        for (;;) {
          const base = current.lineage?.historyBase ?? null;
          if (current.lineage?.historyMode !== "paginated" || base === null) {
            inherited = null;
            break;
          }
          const key = `${base.rolloutId}\0${base.endByteOffset}\0${base.endOrdinalExclusive}`
            + `\0${includeSnapshots ? "snapshots" : "state"}`;
          if (historySeedCache.has(key)) {
            inherited = historySeedCache.get(key);
            break;
          }
          if (localKeys.has(key) || resolvingHistorySeeds.has(key)) {
            const error = new Error("Codex rollout lineage is invalid");
            error.code = "codex_rollout_lineage_invalid";
            throw error;
          }
          const parent = byRolloutId.get(base.rolloutId);
          if (parent === undefined) {
            const error = new Error("Codex rollout lineage is invalid");
            error.code = "codex_rollout_lineage_invalid";
            throw error;
          }
          localKeys.add(key);
          resolvingHistorySeeds.add(key);
          ownedKeys.push(key);
          chain.push({ base, key, parent });
          current = parent;
        }
        for (let index = chain.length - 1; index >= 0; index -= 1) {
          const { base, key, parent } = chain[index];
          inherited = await withRolloutInput(parent, (sourceInput) => (
            parser.collectHistorySeed(sourceInput, {
              expectedSessionId: parent.lineage?.sessionId ?? null,
              seedModel: inherited?.model ?? null,
              seedModelDeclaration: inherited?.modelDeclaration ?? null,
              projectModelDeclaration,
              seedTotals: inherited?.totals ?? null,
              seedTotalsPresence: inherited?.totalsPresence ?? null,
              seedTier: inherited?.tier ?? null,
              seedSnapshots: inherited?.snapshots ?? null,
              includeSnapshots,
              resourceGuard,
              maximumTotalBytes: base.endByteOffset,
              signal,
            })
          ));
          historySeedCache.set(key, inherited);
        }
        return inherited;
      } finally {
        for (const key of ownedKeys) resolvingHistorySeeds.delete(key);
      }
    }

    for (let sourceRolloutOrdinal = 0; sourceRolloutOrdinal < rolloutInfos.length; sourceRolloutOrdinal += 1) {
      throwIfAborted(signal);
      const info = rolloutInfos[sourceRolloutOrdinal];
      const classification = info.lineage.surfaceClassification
        ?? classifySessionSurface(null);
      diagnostics.rolloutsBySurface[classification.surface]
        = (diagnostics.rolloutsBySurface[classification.surface] ?? 0) + 1;
      diagnostics.rolloutsByThreadSource[classification.threadSource]
        = (diagnostics.rolloutsByThreadSource[classification.threadSource]
          ?? 0) + 1;
      diagnostics.rolloutsByAgentScope[classification.agentScope]
        = (diagnostics.rolloutsByAgentScope[classification.agentScope] ?? 0) + 1;
      const collectOwnSnapshots = replaySnapshotSources.has(info);
      const historySeed = await resolveHistorySeed(info, {
        includeSnapshots: collectOwnSnapshots,
      });
      const inheritedSnapshots = info.lineage.isInlineFork === true
          && info.lineage.parentId
        ? snapshotsBySession.get(info.lineage.parentId)
        : null;
      const forkParentUnavailable = info.lineage.isInlineFork === true
        && !inheritedSnapshots;
      if (forkParentUnavailable) {
        diagnostics.lineageParentsMissing += 1;
      }
      const rolloutSnapshots = collectOwnSnapshots
        ? createSnapshotLineage(inheritedSnapshots ?? null)
        : discardedSnapshots;
      for (const snapshot of historySeed?.snapshots ?? []) {
        rolloutSnapshots.add(snapshot);
      }
      if (forkParentUnavailable) {
        // Missing parent history withholds unproved legacy spend, not exact
        // own-thread response receipts. The parser keeps collecting replay
        // snapshots for descendants while projecting each evidence stream.
        diagnostics.forkRolloutsFailedClosed += 1;
      }
      if (info.lineage.sessionId
          && excludedSessions.has(info.lineage.sessionId)) {
        if (collectOwnSnapshots) {
          const replayProofComplete = await withRolloutInput(info, async (sourceInput) => {
            return parser.collectCumulativeSnapshotKeys(
              sourceInput,
              rolloutSnapshots,
              resourceGuard,
              info.size,
              signal,
              info.lineage.sessionId,
            );
          });
          if (replayProofComplete) snapshotsBySession.set(info.lineage.sessionId, rolloutSnapshots);
        }
        diagnostics.excludedRollouts += 1;
        continue;
      }
      const sourceScopeId = typeof sourceScopeForRollout === "function"
        ? sourceScopeForRollout(info.lineage.sessionId ?? info.rolloutKey)
        : null;
      // Record ordinals restart in every physical rollout generation. A
      // paginated continuation deliberately keeps the logical session id, so
      // session-scoped keys can collide with an older generation and silently
      // suppress valid replacement work. Discovery has already proved the
      // physical source identity globally unique (or quarantined its owners).
      const sourceDedupeScope = info.sourceIdentity
        ?? info.rolloutId
        ?? info.rolloutKey;
      let sourceOccurrenceScopeId = null;
      if (info.lineage.historyMode === "paginated"
          && sourceOccurrenceScopeForRollout !== null) {
        try {
          sourceOccurrenceScopeId = await sourceOccurrenceScopeForRollout(sourceDedupeScope);
        } catch {
          // A failed derivation may echo the private input in its error.
          // Reject below using the same bounded pseudonym error instead.
        }
        if (typeof sourceOccurrenceScopeId !== "string"
            || !/^session:v1:[a-f0-9]{64}$/.test(sourceOccurrenceScopeId)) {
          throw new Error(
            "sourceOccurrenceScopeForRollout must return a versioned privacy-safe pseudonym",
          );
        }
      }
      if (sourceScopeId !== null
          && (typeof sourceScopeId !== "string"
            || !/^session:v1:[a-f0-9]{64}$/.test(sourceScopeId))) {
        throw new Error(
          "sourceScopeForRollout must return a versioned privacy-safe pseudonym or null",
        );
      }
      const parsed = await withRolloutInput(info, (sourceInput) => (
        parser.parseRollout(sourceInput, {
          forked: info.lineage.isInlineFork === true,
          parentReplayProof: inheritedSnapshots !== null && inheritedSnapshots !== undefined,
          inheritedSnapshots: inheritedSnapshots ?? createSnapshotLineage(),
          rolloutSnapshots,
          collectOwnSnapshots,
          startMs,
          endMs,
          seenEvents,
          seenResponses,
          seenToolCalls,
          onUsage,
          onRateLimitSnapshot,
          onToolCall,
          sourceRolloutOrdinal,
          diagnostics,
          toolCallsByClass,
          toolObservationsBySource,
          serverBillableUnits,
          surfaceClassification: classification,
          sourceScopeId,
          sourceOccurrenceScopeId,
          sourceDedupeScope,
          resourceGuard,
          maximumTotalBytes: info.size,
          signal,
          seedModel: historySeed?.model ?? null,
          seedModelDeclaration: historySeed?.modelDeclaration ?? null,
          projectModelDeclaration,
          seedTotals: historySeed?.totals ?? null,
          seedTotalsPresence: historySeed?.totalsPresence ?? null,
          seedTier: historySeed?.tier ?? null,
          expectedSessionId: info.lineage?.sessionId ?? null,
        })
      ));
      if ((parsed.openTasksAtEnd > 0 || forkParentUnavailable) && info.mtimeMs >= activeCutoffMs) {
        diagnostics.activeTaskRolloutsAtEnd += 1;
      }
      if (collectOwnSnapshots && info.lineage.sessionId && parsed.replayProofComplete !== false) {
        snapshotsBySession.set(info.lineage.sessionId, rolloutSnapshots);
      }
    }
    throwIfAborted(signal);
    if (requireCompleteDiscovery) {
      const invalidAccountingRecords = [
        diagnostics.malformedAccountingRecords,
        diagnostics.malformedUsageRecords,
        diagnostics.malformedRateLimitRecords,
      ].reduce((sum, count) => sum + Number(count ?? 0), 0);
      if (invalidAccountingRecords > 0) {
        const error = new Error(
          "Codex rollout accounting is malformed; complete scan stopped",
        );
        error.name = "CodexRolloutCoverageError";
        error.code = "codex_rollout_content_invalid";
        error.coverage = Object.freeze({ invalidAccountingRecords });
        throw error;
      }
    }
    return {
      parserVersion,
      discovery: {
        schemaVersion: discoveryReceipt.schemaVersion,
        status: discoveryReceipt.status,
        acceptedSourceCount: discoveryReceipt.acceptedSourceCount,
        acceptedSourceBytes: discoveryReceipt.acceptedSourceBytes,
        skippedSourceCount: discoveryReceipt.skippedSourceCount,
        skippedSourceBytes: discoveryReceipt.skippedSourceBytes,
        skippedThreadCount: discoveryReceipt.skippedThreadCount,
        reasonCounts: { ...discoveryReceipt.reasonCounts },
      },
      diagnostics,
      toolCallsByClass,
      toolObservationsBySource,
      serverBillableUnits,
    };
  };
}
