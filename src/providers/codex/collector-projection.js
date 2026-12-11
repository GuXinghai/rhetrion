import {
  canonicalComponentAvailability, canonicalComponents, canonicalRateLimitWindows,
  cumulativeUsageDelta, normalizeTokenUsage, tokenComponentPresence,
} from './log-normalization.js';
import {
  codexLegacyUsageEligible, codexRecordThreadOwnership, codexRolloutDeclaration, codexSourceHeader,
  decodeCodexFactRecord, codexCollectorToolClassFor,
  mergeCodexDeclarationField,
} from './source-facts.js';
import { normalizeProviderTier, unknownCodexTier } from './tier-normalization.js';

const TOKEN_KEYS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const increment = (diagnostics, field) => { diagnostics[field] = (diagnostics[field] ?? 0) + 1; };

function nullableUsage(value) {
  const normalized = normalizeTokenUsage(value);
  if (normalized === null) return null;
  const presence = tokenComponentPresence(value);
  return Object.fromEntries(Object.entries(normalized).map(([key, quantity]) => [key, presence[key] ? quantity : null]));
}

function components(usage) {
  if (usage === null) return null;
  const availability = canonicalComponentAvailability(tokenComponentPresence(usage), usage);
  // The existing collector v0.3 DTO carries a complete vector or null.
  return Object.values(availability).every(Boolean) ? canonicalComponents(usage) : null;
}

/** Legacy collector projection. I/O, account markers, clocks and DTOs belong
 * to the collector composition. Raw identities remain scan-local; neither
 * response receipts nor checkpoint copies become legacy ledger spend. */
export function createCodexCollectorProjection({ state, diagnostics = {}, sourceOwner = null } = {}) {
  if (!state || typeof state !== 'object') throw new TypeError('Collector state is required');
  let owner = sourceOwner;
  // null is a lost checkpoint proof, distinct from observed non-copied state.
  let copiedHistory = state.collectorCopiedHistory === null ? null : state.collectorCopiedHistory === true;
  function setCopiedHistory(value) {
    copiedHistory = value;
    state.collectorCopiedHistory = value;
  }

  function declaration(record) {
    const fact = codexRolloutDeclaration(record, { owner });
    if (fact === null) return false;
    const ownership = codexRecordThreadOwnership(record.payload, { owner });
    if (ownership === 'foreign' || ownership === 'conflict' || copiedHistory !== false && ownership !== 'own') return true;
    if (ownership === 'own') setCopiedHistory(false);
    if (fact.kind === 'context') {
      if (Number.isFinite(fact.atMs)) state.ownTurnContextSeen = true;
      // The collector's legacy model lane is the complete turn declaration.
      // Thread-settings models and ad-hoc token-count fields are not this DTO.
      const model = mergeCodexDeclarationField({ value: state.currentModel ?? null,
        atMs: state.currentModelAt ?? null }, fact.model, fact.atMs);
      state.currentModel = model.value;
      state.currentModelAt = model.atMs;
    }
    const tier = fact.tier;
    if (tier?.status === 'omitted') {
      increment(diagnostics, 'tierSettingOmissions');
    } else if (tier !== null) {
      const normalized = tier?.status === 'observed'
        ? normalizeProviderTier(tier.rawTier, { billingSurface: 'chatgpt_subscription',
          tierSource: tier.tierSource, tierObservedAt: Number.isFinite(fact.atMs) ? record.timestamp : null })
        : null;
      const malformed = tier?.status === 'malformed' || !Number.isFinite(fact.atMs)
        || tier?.rawTier !== null && normalized?.providerTierRaw === null;
      if (malformed) increment(diagnostics, 'malformedTierSettingEvents');
      else {
        increment(diagnostics, 'tierSettingEvents');
        diagnostics.tierSettingCounts ??= {};
        diagnostics.tierSettingCounts[normalized.codexSpeedMode] = (diagnostics.tierSettingCounts[normalized.codexSpeedMode] ?? 0) + 1;
      }
      const prior = { value: state.tierState?.providerTierRaw ?? null,
        atMs: Date.parse(state.tierState?.observedAt) };
      const merged = mergeCodexDeclarationField(prior,
        { status: malformed ? 'malformed' : tier.status, value: normalized?.providerTierRaw ?? null }, fact.atMs);
      // Channel provenance is not the tier's value. Equal values keep the
      // original source/time; a conflict keeps its time as a sticky unknown.
      if (!(state.tierState && merged.atMs === prior.atMs && merged.value === prior.value)) {
        state.tierState = Number.isFinite(merged.atMs)
          ? { providerTierRaw: merged.value,
            tierSource: merged.value === null ? 'unobserved' : tier.tierSource,
            observedAt: new Date(merged.atMs).toISOString() }
          : null;
      }
    }
    return true;
  }

  function tierAt(observedAt) {
    const tier = state.tierState;
    const at = Date.parse(observedAt), declared = Date.parse(tier?.observedAt);
    return !tier || !Number.isFinite(at) || !Number.isFinite(declared) || declared > at
      ? unknownCodexTier()
      : normalizeProviderTier(tier.providerTierRaw, { billingSurface: 'chatgpt_subscription',
        tierSource: tier.tierSource ?? 'rollout_thread_settings', tierObservedAt: tier.observedAt });
  }

  function consume(input, seed) {
    const record = decodeCodexFactRecord(input);
    if (record?.type === 'session_meta') {
      const header = codexSourceHeader(record.payload, { owner, sourceOwner });
      if (header.status === 'invalid' || header.status === 'mismatch') {
        state.collectorBlocked = 'source_owner_unavailable';
      } else if (header.status === 'copied') {
        setCopiedHistory(true);
        state.ownTurnContextSeen = false;
        invalidate();
      } else {
        owner = header.owner;
        setCopiedHistory(false);
        if (header.api) state.collectorBlocked = 'api_session';
      }
      return null;
    }
    if (state.collectorBlocked) return null;
    const declared = declaration(record);
    const at = Date.parse(record?.timestamp);
    if (!Number.isFinite(at)) {
      if (!seed) increment(diagnostics, 'malformedTimestamps');
      return null;
    }
    if (record?.type === 'token_usage_record') {
      // A receipt may corroborate ownership, but has its own accounting owner.
      if (codexRecordThreadOwnership(record.payload, { owner }) === 'own') setCopiedHistory(false);
      return null;
    }
    if (declared) return null;
    const ownership = codexRecordThreadOwnership(record?.payload, { owner });
    if (ownership === 'foreign' || ownership === 'conflict') return null;
    if (copiedHistory !== false) {
      // Preserve a bounded baseline while awaiting fresh ownership evidence;
      // copied quota timestamps cannot establish an own-source observation.
      if (record?.type === 'event_msg' && record.payload?.type === 'token_count') {
        const total = nullableUsage(record.payload.info?.total_token_usage);
        if (total !== null) state.previousTotals = total;
      }
      return null;
    }
    if (record?.type === 'response_item') {
      if (seed || !['function_call', 'custom_tool_call'].includes(record.payload?.type)) return null;
      if (!codexLegacyUsageEligible({ inlineFork: state.isInlineFork === true,
        parentProof: false, ownContextSeen: state.ownTurnContextSeen === true })) {
        increment(diagnostics, 'forkReplayToolCallsSkipped');
        return null;
      }
      return { kind: 'tool', observedAt: record.timestamp, toolClass: codexCollectorToolClassFor(record.payload) };
    }
    if (record?.type !== 'event_msg' || record.payload?.type !== 'token_count') return null;
    const info = record.payload.info;
    const total = nullableUsage(info?.total_token_usage), last = nullableUsage(info?.last_token_usage);
    if (!seed && (info?.total_token_usage && !total || info?.last_token_usage && !last)) {
      increment(diagnostics, 'malformedUsageRecords');
    }
    const previous = state.previousTotals ?? null;
    if (total !== null) state.previousTotals = total;
    if (seed) return null;
    let usage = null;
    const eligible = codexLegacyUsageEligible({ inlineFork: state.isInlineFork === true,
      parentProof: false, ownContextSeen: state.ownTurnContextSeen === true });
    if (!eligible) {
      // This lane has no complete parent-snapshot proof. Rebase its counter,
      // preserve independent quota after the own-context boundary, and withhold
      // unproven spend rather than treating the parent's existence as proof.
      increment(diagnostics, 'forkReplayEventsSkipped');
      if (state.ownTurnContextSeen !== true) return null;
    } else if (total !== null) {
      const delta = previous === null ? null : cumulativeUsageDelta(total, previous);
      if (previous === null || delta === null) usage = last;
      else if (delta.total_tokens > 0) usage = last && TOKEN_KEYS.every(key => delta[key] === null || last[key] === delta[key]) ? last : delta;
    } else usage = last;
    const windows = canonicalRateLimitWindows(record.payload.rate_limits);
    if ((!usage || !(usage.input_tokens > 0 || usage.output_tokens > 0)) && windows.length === 0) return null;
    const modelAt = state.currentModelAt;
    return { kind: 'usage', observedAt: record.timestamp,
      model: state.currentModel !== null && Number.isFinite(modelAt) && modelAt <= at
        ? state.currentModel ?? 'unknown' : 'unknown',
      components: components(usage), tierSemantics: tierAt(record.timestamp), windows };
  }

  function invalidate() {
    state.currentModel = null;
    state.currentModelAt = null;
    state.tierState = null;
    state.previousTotals = null;
  }
  return {
    observe: record => consume(record, false),
    seed: record => consume(record, true),
    invalidate,
  };
}
