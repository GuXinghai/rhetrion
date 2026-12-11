import { canonicalRateLimitSnapshot } from './log-normalization.js';
import { codexRecordThreadOwnership, codexReceiptUsage, codexRolloutDeclaration,
  codexSourceHeader, decodeCodexFactRecord, validCodexFactIdentity, codexDeclarationAppliesAt,
  mergeCodexDeclarationField } from './source-facts.js';
import { normalizeProviderTier } from './tier-normalization.js';

const HEX = /^[a-f0-9]{64}$/u;
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const WORK = { task_started: 'start', task_complete: 'complete', turn_aborted: 'abort' };
const instant = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;

function resetContext(state) {
  Object.assign(state, { turnKey: null, model: null, tier: null, effort: null, weeklyQuota: null, contextAt: null,
    modelAt: null, tierAt: null, effortAt: null });
}

function observedTier(fact) {
  if (fact?.status !== 'observed') return null;
  const normalized = normalizeProviderTier(fact.rawTier, { billingSurface: 'openai_api', tierSource: fact.tierSource });
  // The transport DTO retains reviewed raw tier classes, including those that
  // do not have subscription pricing. Arbitrary future labels stay unknown.
  return normalized.apiServiceTier === 'other' ? null : normalized.providerTierRaw?.toLowerCase() ?? null;
}

function mappedDeclaration(declaration, value) {
  return declaration?.status === 'observed' ? { status: 'observed', value } : declaration;
}

function mergeField(state, field, declaration, at) {
  const time = `${field}At`;
  const previous = { value: state[field], atMs: state[time] };
  const merged = mergeCodexDeclarationField(previous, declaration, at);
  state[field] = merged.value;
  state[time] = merged.atMs;
  return !Object.is(previous.value, merged.value) || previous.atMs !== merged.atMs;
}

function normalizeCarry(carry) {
  if (carry?.factVersion !== undefined && ![1, 2].includes(carry.factVersion)) throw new Error('codex_ssh_fact_version_unavailable');
  const current = carry?.factVersion === 2;
  const previous = carry?.factVersion === 1;
  const contextAt = (current || previous) && instant(carry.contextAt) ? carry.contextAt : null;
  const timestamp = key => current && instant(carry[key]) ? carry[key] : null;
  return { ...carry, factVersion: 2, contextAt,
    settingsAt: (current || previous) && instant(carry.settingsAt) ? carry.settingsAt : null,
    modelAt: current ? timestamp('modelAt') : previous && carry.model !== null ? contextAt : null,
    // v1 did not retain independent tier, effort or per-setting timestamps.
    // Its shared context time cannot manufacture those missing observations.
    tierAt: timestamp('tierAt'), effortAt: timestamp('effortAt'),
    settingsModelAt: timestamp('settingsModelAt'), settingsTierAt: timestamp('settingsTierAt') };
}

/** Project trusted, structurally closed SSH observations into the established
 * receipt-only index DTO. Source policy and declarations belong to the common
 * fact authority; cursor atomicity and cross-source reconciliation stay outside. */
export function createCodexSshObservationProjector({ modelIds = [] } = {}) {
  const models = new Set(modelIds);
  return function projectObservations({ observations, sourceBinding, carry, request }) {
    if (sourceBinding?.identityEncoding !== 'ssh-projected-v1' || !HEX.test(sourceBinding.threadKey ?? '')
        || !Array.isArray(observations)) throw new TypeError('Invalid SSH fact binding');
    const state = normalizeCarry(carry);
    const result = { rows: [], work: [], quota: [], carry: state, rejectedUsage: 0 };
    const workOnly = request?.workThrough !== null && request?.workThrough !== undefined;
    for (const observation of observations) {
      const record = decodeCodexFactRecord(observation.record);
      const p = record.payload;
      const at = Date.parse(record.timestamp);
      if (record.type === 'session_meta') {
        const header = codexSourceHeader(p, { owner: state.threadKey, sourceOwner: sourceBinding.threadKey });
        if (header.status === 'invalid' || header.status === 'mismatch') throw new Error('codex_ssh_source_owner_unavailable');
        if (header.status === 'copied') {
          resetContext(state);
          Object.assign(state, { settingsModel: null, settingsTier: null, settingsAt: null,
            settingsModelAt: null, settingsTierAt: null, workForeign: true });
        } else {
          state.threadKey = header.owner;
          if (state.billingSurface !== 'openai_api' && header.billingSurface !== 'unknown') state.billingSurface = header.billingSurface;
        }
        continue;
      }
      if (record.type === 'invalid' || record.type === 'other' || !p || !instant(at)) {
        if (!workOnly) result.rejectedUsage++;
        resetContext(state);
        Object.assign(state, { settingsModel: null, settingsTier: null, settingsAt: null,
          settingsModelAt: null, settingsTierAt: null, workForeign: true });
        continue;
      }
      if (state.threadKey === null || state.threadKey === undefined) continue;
      if (record.type === 'compacted') { resetContext(state); continue; }
      const ownership = codexRecordThreadOwnership(p, { owner: state.threadKey });
      const declaration = codexRolloutDeclaration(record, { owner: state.threadKey });
      if (declaration !== null) {
        if (ownership === 'foreign' || ownership === 'conflict') continue;
        if (declaration.kind === 'settings') {
          // Settings need their own owner proof. A copied header, missing owner
          // or a later setting cannot label an earlier request.
          if (ownership !== 'own') continue;
          const changedModel = declaration.model.status !== 'omitted';
          const changedTier = declaration.tier?.status !== 'omitted';
          if (!changedModel && !changedTier) continue;
          const model = declaration.model.status === 'observed'
            ? models.has(declaration.model.value) ? declaration.model.value : 'unknown' : null;
          const tier = observedTier(declaration.tier);
          const previousModel = state.settingsModel, previousTier = state.settingsTier;
          const modelChanged = mergeField(state, 'settingsModel', mappedDeclaration(declaration.model, model), declaration.atMs);
          const tierChanged = mergeField(state, 'settingsTier', mappedDeclaration(declaration.tier, tier), declaration.atMs);
          if (modelChanged && state.settingsModel !== previousModel && state.settingsModel !== state.model)
            mergeField(state, 'model', { status: 'cleared' }, state.settingsModelAt);
          if (tierChanged && state.settingsTier !== previousTier && state.settingsTier !== state.tier)
            mergeField(state, 'tier', { status: 'cleared' }, state.settingsTierAt);
          state.settingsAt = declaration.atMs;
          continue;
        }
        const turn = declaration.turnId;
        const sameContext = turn !== null && turn === state.turnKey && state.contextAt !== null;
        if (!sameContext) resetContext(state);
        if (turn === null) continue;
        state.turnKey = turn;
        state.contextAt = sameContext ? Math.min(state.contextAt, declaration.atMs) : declaration.atMs;
        const settingsApply = codexDeclarationAppliesAt(state.settingsModelAt, declaration.atMs);
        const model = declaration.model.status === 'observed' && models.has(declaration.model.value)
          && (!settingsApply || state.settingsModel === null || state.settingsModel === declaration.model.value)
          ? declaration.model.value : null;
        mergeField(state, 'model', mappedDeclaration(declaration.model, model), declaration.atMs);
        mergeField(state, 'tier', mappedDeclaration(declaration.tier, observedTier(declaration.tier)), declaration.atMs);
        if (declaration.tier?.status === 'omitted' && state.tierAt === null
            && codexDeclarationAppliesAt(state.settingsTierAt, declaration.atMs))
          mergeField(state, 'tier', { status: 'observed', value: state.settingsTier }, state.settingsTierAt);
        const effort = declaration.effort.status === 'observed' && EFFORTS.has(declaration.effort.value)
          ? declaration.effort.value : null;
        mergeField(state, 'effort', mappedDeclaration(declaration.effort, effort), declaration.atMs);
        if (ownership === 'own') state.workForeign = false;
        continue;
      }
      if (record.type === 'token_usage_record') {
        if (ownership === 'foreign' || ownership === 'conflict') continue;
        const quantity = codexReceiptUsage(p.usage);
        if (ownership !== 'own' || !validCodexFactIdentity(p.turn_id)
            || !validCodexFactIdentity(p.response_id) || !HEX.test(observation.responseKey ?? '') || quantity.status !== 'observed') {
          if (!workOnly) result.rejectedUsage++;
          continue;
        }
        const contextual = p.turn_id === state.turnKey && state.contextAt !== null;
        if (p.turn_id !== state.turnKey || state.contextAt === null) {
          // A receipt proves its own turn, never the anonymous context that
          // happened to precede it. Keep the correlation with unknown model,
          // tier and effort rather than promoting that other turn's settings.
          resetContext(state);
          state.turnKey = p.turn_id;
          state.contextAt = at;
        }
        state.contextAt = Math.min(state.contextAt, at);
        state.workForeign = false;
        if (workOnly) continue;
        const tokens = { ...quantity.raw, cache_write_input_tokens: quantity.cacheWriteAssumedZero ? null : quantity.raw.cache_write_input_tokens };
        result.rows.push({ responseKey: observation.responseKey, threadKey: state.threadKey,
          turnKey: contextual ? p.turn_id : null, at, end: observation.end, tokens,
          evidence: { model: contextual && codexDeclarationAppliesAt(state.modelAt, at) ? state.model : null,
            tier: contextual && codexDeclarationAppliesAt(state.tierAt, at) ? state.tier : null,
            effort: contextual && codexDeclarationAppliesAt(state.effortAt, at) ? state.effort : null,
            billingSurface: state.billingSurface, weeklyQuota: null } });
        continue;
      }
      if (record.type !== 'event_msg' || ownership === 'foreign' || ownership === 'conflict') continue;
      const event = p.type;
      if (Object.hasOwn(WORK, event)) {
        const ownWork = ownership === 'own' || !state.workForeign && p.turn_id === state.turnKey
          && codexDeclarationAppliesAt(state.contextAt, at);
        if (!ownWork) continue;
        if (state.billingSurface !== 'openai_api' && validCodexFactIdentity(p.turn_id)) {
          result.work.push({ taskKey: p.turn_id, kind: WORK[event], at, end: observation.end,
            durationMs: event === 'task_complete' && Number.isSafeInteger(p.duration_ms) && p.duration_ms >= 0 ? p.duration_ms : null });
        }
        if (event === 'task_started' ? p.turn_id !== state.turnKey
          : !validCodexFactIdentity(p.turn_id) || p.turn_id === state.turnKey) resetContext(state);
        continue;
      }
      if (event === 'model_reroute') {
        if (!validCodexFactIdentity(p.turn_id) || p.turn_id === state.turnKey) resetContext(state);
        continue;
      }
      if (event !== 'token_count' || workOnly || state.workForeign || state.turnKey === null
          || !codexDeclarationAppliesAt(state.contextAt, at) || state.billingSurface === 'openai_api') continue;
      const snapshot = canonicalRateLimitSnapshot(p.rate_limits);
      const window = snapshot?.windows.find(item => item.limitId === 'codex' && item.windowDurationMins === 10080
        && ['pro', 'prolite', 'plus'].includes(item.planType));
      if (!window) continue;
      const quota = { resetAt: window.resetsAt, plan: window.planType, at, usedPercent: window.usedPercent };
      const previous = state.weeklyQuota;
      state.weeklyQuota = quota;
      if (!previous || Object.keys(quota).some(key => previous[key] !== quota[key]))
        result.quota.push({ ...quota, turnKey: state.turnKey, end: observation.end });
    }
    return result;
  };
}
