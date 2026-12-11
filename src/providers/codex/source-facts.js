import { isCodexApiSession, codexTierObservation, normalizeProviderTier } from './tier-normalization.js';
import { codexSessionMetaIdentity, normalizeCodexIdentity } from './rollout-identity.js';

export { codexSourceOwnerFromPath, projectedCodexIdentity } from './rollout-identity.js';
export { decodeCodexFactRecord, parseCodexFactLine, parseCodexLocalFactLine } from './record-facts.js';
export { codexLocalContextFor, codexCollectorToolClassFor, projectCodexModelDeclaration } from './record-fact-metadata.js';

export const CODEX_SOURCE_FACT_VERSION = 1;
export const validCodexFactIdentity = value => typeof value === 'string' && value.length > 0
  && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value);

export function codexBillingSurfaceObservation(payload) {
  if (isCodexApiSession(payload)) return 'openai_api';
  return payload?.billing_surface === 'chatgpt_subscription'
    || ['chatgpt', 'chatgpt_auth_tokens'].includes(payload?.auth_mode) ? 'chatgpt_subscription' : 'unknown';
}

const COMPONENTS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
export function codexReceiptUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 'invalid' };
  const raw = {};
  for (const key of COMPONENTS) {
    const n = value[key] ?? (key === 'cache_write_input_tokens' ? 0 : null);
    if (!Number.isSafeInteger(n) || n < 0) return { status: 'invalid' };
    raw[key] = n;
  }
  if (raw.input_tokens + raw.output_tokens !== raw.total_tokens
      || raw.cached_input_tokens + raw.cache_write_input_tokens > raw.input_tokens
      || raw.reasoning_output_tokens > raw.output_tokens) return { status: 'invalid' };
  return { status: 'observed', raw, cacheWriteAssumedZero: value.cache_write_input_tokens == null };
}

// One source-owner decision for accounting, timing and transported observations.
// `sourceOwner` is out-of-band adapter evidence; record fields cannot grant it.
// The identity callback lets each existing consumer keep its historical key.
export function codexSourceHeader(payload, { owner = null, sourceOwner = null, identityKey = value => value } = {}) {
  const raw = codexSessionMetaIdentity(payload);
  const declared = validCodexFactIdentity(raw) ? identityKey(raw) : null;
  const expected = validCodexFactIdentity(sourceOwner) ? identityKey(normalizeCodexIdentity(sourceOwner)) : null;
  const fork = validCodexFactIdentity(payload?.forked_from_id)
    || validCodexFactIdentity(payload?.parent_thread_id);
  if (declared === null) return { status: 'invalid', owner, fork, bound: false, api: false };
  if (owner !== null && declared !== owner) {
    return { status: 'copied', owner, fork, bound: false, api: false };
  }
  const bound = expected !== null && expected === declared;
  if (expected !== null && !bound) return { status: 'mismatch', owner, fork, bound: false, api: false };
  return { status: owner === null ? 'owner' : 'repeated', owner: declared, fork,
    bound, api: isCodexApiSession(payload), billingSurface: codexBillingSurfaceObservation(payload) };
}

export function codexRecordThreadOwnership(payload, { owner, identityKey = value => value } = {}) {
  const top = validCodexFactIdentity(payload?.thread_id) ? identityKey(normalizeCodexIdentity(payload.thread_id)) : null;
  const nested = validCodexFactIdentity(payload?.thread_settings?.thread_id)
    ? identityKey(normalizeCodexIdentity(payload.thread_settings.thread_id)) : null;
  if (top !== null && nested !== null && top !== nested) return 'conflict';
  const thread = top ?? nested;
  if (owner === null || owner === undefined || thread === null) return 'unattributed';
  return thread === owner ? 'own' : 'foreign';
}

export function codexLegacyUsageEligible({ inlineFork = false, parentProof = false,
  ownContextSeen = false, replayed = false } = {}) {
  return !inlineFork || parentProof && ownContextSeen && !replayed;
}

export function codexDeclarationAppliesAt(declaredAtMs, observedAtMs) {
  return Number.isFinite(declaredAtMs) && Number.isFinite(observedAtMs)
    && declaredAtMs <= observedAtMs;
}

// Merge one independently observed declaration field, never an entire request.
// Omission cannot lend a new time to old evidence. Regressing declarations do
// not overwrite newer evidence; contradictory equal-time values stay unknown
// until a later complete declaration resolves that field.
export function mergeCodexDeclarationField(previous, declaration, atMs, equal = Object.is) {
  const prior = previous ?? { value: null, atMs: null };
  if (declaration?.status === 'omitted') return { ...prior };
  if (!Number.isFinite(atMs)) return { value: null, atMs: null };
  const value = declaration?.status === 'observed' ? declaration.value : null;
  if (Number.isFinite(prior.atMs)) {
    if (atMs < prior.atMs) return { ...prior };
    if (atMs === prior.atMs && !equal(value, prior.value)) return { value: null, atMs };
  }
  return { value, atMs };
}

function declaration(value, present) {
  if (!present) return { status: 'omitted', value: null };
  if (value === null) return { status: 'cleared', value: null };
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/u.test(value) ? { status: 'observed', value }
    : { status: 'malformed', value: null };
}

// A declaration is an observation, not permission to backfill earlier requests.
export function codexRolloutDeclaration(record, { owner = null, identityKey = value => value } = {}) {
  const context = record?.type === 'turn_context';
  if (!context && !(record?.type === 'event_msg' && record.payload?.type === 'thread_settings_applied')) return null;
  const ownership = codexRecordThreadOwnership(record.payload, { owner, identityKey });
  if (ownership === 'foreign' || ownership === 'conflict') return null;
  const settings = context ? record.payload : record.payload?.thread_settings;
  const usable = settings && typeof settings === 'object' && !Array.isArray(settings);
  return {
    kind: context ? 'context' : 'settings', atMs: Date.parse(record.timestamp),
    turnId: validCodexFactIdentity(record.payload?.turn_id) ? record.payload.turn_id : null,
    model: declaration(settings?.model, usable && Object.hasOwn(settings, 'model')),
    effort: declaration(context ? settings?.effort : settings?.reasoning_effort,
      usable && Object.hasOwn(settings, context ? 'effort' : 'reasoning_effort')),
    tier: codexTierObservation(record),
  };
}

export function codexTimingMode(rawTier, source = 'rollout_thread_settings') {
  if (rawTier === null) return { mode: 'unknown', modeSource: 'unobserved', invalid: false };
  if (typeof rawTier !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/u.test(rawTier)) {
    return { mode: 'unknown', modeSource: 'unobserved', invalid: true };
  }
  const tier = normalizeProviderTier(rawTier, { billingSurface: 'chatgpt_subscription',
    tierSource: source === 'turn_context_service_tier' ? 'turn_override' : 'rollout_thread_settings' });
  return { mode: tier.codexSpeedMode, modeSource: source, invalid: false };
}
