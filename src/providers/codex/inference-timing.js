import { CODEX_PERFORMANCE_MODEL_IDS } from '@app-usagemonitor/codex-catalog';
// Diagnostic timing only. Qualified rows may feed the separately reviewed
// daily performance projection, never accounting or transport authority.
import { createHmac } from 'node:crypto';
import { codexSourceHeader, codexRecordThreadOwnership, projectedCodexIdentity,
  codexRolloutDeclaration, codexTimingMode as modeFromRawTier,
  codexDeclarationAppliesAt, mergeCodexDeclarationField, parseCodexFactLine, decodeCodexFactRecord } from './source-facts.js';

export const METHOD = 2;
// Replay available sources to recover per-response timing before aggregation.
export const INFERENCE_TIMING_PARSER_VERSION = 28;
export const MAX_STATE_BYTES = 128 * 1024;
const MAX_TIER_EVENTS = 512;
const MAX_CONTEXT_HISTORY = 512;
// The parser retains this raw timing identity only. It is not a report model.
const MODELS = new Set([...CODEX_PERFORMANCE_MODEL_IDS, 'auto-review']);
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
// Response items dominate source bytes; avoid scanning each payload for every
// other event name before finding its top-level type.
const NEEDLES = ['response_item', 'token_count', 'session_meta', 'turn_context', 'item_completed',
  'token_usage_record', 'task_started', 'task_complete', 'turn_aborted', 'compacted',
  'thread_settings_applied'].map(x => Buffer.from(x));
const TIER_NEEDLE = Buffer.from('thread_settings_applied');
const MODES = new Set(['standard', 'fast', 'ultrafast', 'unknown', 'other']);
const MODE_SOURCES = new Set([
  'rollout_thread_settings', 'turn_context_service_tier', 'unobserved',
]);
export const digest = (key, domain, value) => createHmac('sha256', key)
  .update(`usagemonitor-timing-experiment/${METHOD}/${domain}\0`).update(value).digest('hex');
const integer = x => Number.isSafeInteger(x) && x >= 0;
const stamp = x => typeof x === 'string' ? Date.parse(x) : NaN;
const id = x => typeof x === 'string' && x.length > 0 && x.length <= 256;

function defaultContextMode() {
  return { modeOverride: false, mode: 'unknown', modeSource: 'unobserved', modeInvalid: false };
}

function contextModeFromRawTier(rawTier) {
  const normalized = modeFromRawTier(rawTier, 'turn_context_service_tier');
  return {
    modeOverride: true,
    mode: normalized.mode,
    modeSource: normalized.modeSource,
    modeInvalid: normalized.invalid,
  };
}

function savedContextMode(entry) {
  const hasMode = Object.hasOwn(entry, 'modeOverride')
    || Object.hasOwn(entry, 'mode')
    || Object.hasOwn(entry, 'modeSource')
    || Object.hasOwn(entry, 'modeInvalid');
  if (!hasMode) return defaultContextMode();
  const modeOverride = entry.modeOverride;
  const mode = entry.mode;
  const modeSource = entry.modeSource;
  const modeInvalid = entry.modeInvalid;
  if (typeof modeOverride !== 'boolean' || !MODES.has(mode)
      || !MODE_SOURCES.has(modeSource) || typeof modeInvalid !== 'boolean'
      || (modeSource === 'unobserved' && mode !== 'unknown')
      || (modeInvalid && (mode !== 'unknown' || modeSource !== 'unobserved'))) {
    return null;
  }
  return { modeOverride, mode, modeSource, modeInvalid };
}

function defaultTierState() {
  return { timeline: [], lastAt: null, invalid: false };
}

function normalizeSavedContextHistory(value) {
  if (value === undefined) return { entries: {}, invalid: false };
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { entries: {}, invalid: true };
  }
  const wrapped = Object.hasOwn(value, 'entries');
  const rawEntries = wrapped ? value.entries : value;
  if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)
      || (wrapped && Object.hasOwn(value, 'invalid') && typeof value.invalid !== 'boolean')) {
    return { entries: {}, invalid: true };
  }
  const entries = {};
  for (const [key, entry] of Object.entries(rawEntries)) {
    const mode = entry && typeof entry === 'object' && !Array.isArray(entry)
      ? savedContextMode(entry) : null;
    const modelAt = Object.hasOwn(entry ?? {}, 'modelAt') ? entry.modelAt : entry?.at;
    const effortAt = Object.hasOwn(entry ?? {}, 'effortAt') ? entry.effortAt : entry?.at;
    const modeAt = Object.hasOwn(entry ?? {}, 'modeAt') ? entry.modeAt : mode?.modeOverride ? entry?.at : null;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || !integer(entry.at)
        || (entry.model !== null && !MODELS.has(entry.model))
        || (entry.effort !== null && !EFFORTS.has(entry.effort))
        || typeof entry.invalid !== 'boolean' || mode === null
        || [modelAt, effortAt, modeAt].some(at => at !== null && (!integer(at) || at > entry.at))) {
      return { entries: {}, invalid: true };
    }
    entries[key] = {
      at: entry.at,
      model: entry.model,
      effort: entry.effort,
      modelAt, effortAt, modeAt,
      invalid: entry.invalid,
      ...mode,
    };
  }
  if (Object.keys(entries).length > MAX_CONTEXT_HISTORY) {
    return { entries: {}, invalid: true };
  }
  return {
    entries,
    invalid: wrapped && value.invalid === true,
  };
}

function normalizeSavedTierState(value) {
  if (value === undefined) return defaultTierState();
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  if (!Object.hasOwn(value, 'timeline') || !Array.isArray(value.timeline)
      || (Object.hasOwn(value, 'invalid') && typeof value.invalid !== 'boolean')) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  const timeline = value.timeline;
  if (timeline.length > MAX_TIER_EVENTS) return { timeline: [], lastAt: null, invalid: true };
  let previous = null;
  const clean = [];
  for (const entry of timeline) {
    const validModeSource = entry?.source === 'unobserved'
      ? entry?.mode === 'unknown'
      : entry?.mode !== 'unknown';
    if (!entry || typeof entry !== 'object' || !integer(entry.at)
        || !MODES.has(entry.mode)
        || !['rollout_thread_settings', 'unobserved'].includes(entry.source)
        || !validModeSource
        || (previous !== null && entry.at < previous)) {
      return { timeline: [], lastAt: null, invalid: true };
    }
    previous = entry.at;
    clean.push({ at: entry.at, mode: entry.mode, source: entry.source });
  }
  const hasLastAt = Object.hasOwn(value, 'lastAt');
  if (!hasLastAt) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  if (timeline.length > 0 && (!hasLastAt || value.lastAt === null)) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  if (timeline.length === 0 && value.lastAt !== null && value.lastAt !== undefined) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  if (hasLastAt && value.lastAt !== null && value.lastAt !== undefined && !integer(value.lastAt)) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  const lastAt = value.lastAt === null || value.lastAt === undefined
    ? previous
    : value.lastAt;
  if (lastAt !== null && previous !== null && lastAt !== previous) {
    return { timeline: [], lastAt: null, invalid: true };
  }
  return {
    timeline: clean,
    lastAt,
    invalid: value.invalid === true,
  };
}

function modeAt(tier, at) {
  if (tier.invalid || !integer(at) || (tier.lastAt !== null && tier.lastAt > at)) {
    return { mode: 'unknown', source: 'unobserved', invalid: true };
  }
  let result = null;
  for (const entry of tier.timeline) {
    if (entry.at > at) break;
    result = entry;
  }
  return result === null
    ? { mode: 'unknown', source: 'unobserved', invalid: false }
    : { mode: result.mode, source: result.source, invalid: false };
}

function markModeEvidenceInvalid(state) {
  state.tier.invalid = true;
  for (const turn of Object.values(state.turns)) turn.modeInvalid = true;
}

function modeForTurn(turn) {
  if (turn.modeInvalid) return { speed_mode: 'unknown', speed_mode_source: 'unobserved' };
  if (turn.modeMixed) return { speed_mode: 'mixed', speed_mode_source: 'mixed' };
  return { speed_mode: turn.mode, speed_mode_source: turn.modeSource };
}

function savedBoundaryMode(turn, context) {
  // A same-turn declaration after an unobserved start proves only a mixed
  // cohort. Preserve that negative evidence across restart without promoting
  // either declaration into a qualified start mode.
  if (integer(turn.start) && turn.mode === 'unknown' && turn.modeSource === 'unobserved' && turn.modeMixed
      && context?.modeOverride && !context.invalid && !context.modeInvalid
      && integer(context.modeAt) && context.modeAt > turn.start) return true;
  if (!integer(turn.start) || turn.modeSource !== 'turn_context_service_tier' || !MODES.has(turn.mode)
      || !context?.modeOverride || context.invalid || context.modeInvalid
      || !integer(context.modeAt ?? context.at) || (context.modeAt ?? context.at) < turn.start) return false;
  const repeatsBoundaryMode = context.mode === turn.mode && context.modeSource === turn.modeSource;
  // New checkpoints retain the start timestamp even when later context
  // records replace the most recent per-turn declaration.
  return turn.contextModeAt === turn.start && (repeatsBoundaryMode || turn.modeMixed)
    || turn.contextModeAt === undefined && (context.modeAt ?? context.at) === turn.start && repeatsBoundaryMode;
}

// TTFT arrives at turn completion and belongs only to the first response.
// Keep one bounded observation across checkpoints, never a list of responses.
function finishFirstResponse(turn, ttft) {
  const first = turn.firstSample;
  if (!first) return;
  const { start, end, last, tokens, reasoning, reasoningStart } = first;
  const tokenAt = ttft === null ? null : turn.start + ttft;
  let anchor = start;
  if (tokenAt !== null && tokenAt >= end) anchor = null;
  else if (tokenAt !== null && reasoning === 0 && first.messageOnly) anchor = tokenAt;
  else if (tokenAt !== null && reasoning > 0 && reasoningStart !== null) {
    // Output tokens include reasoning. A positive reasoning interval may
    // predate the first streamed event; never trim that work from its count.
    anchor = reasoningStart < tokenAt && first.reasoningMeasured ? reasoningStart : tokenAt;
  } else if (!usableItemWindow(first)) anchor = null;
  if (anchor !== null && anchor >= turn.start && anchor < end && anchor <= last) {
    turn.duration += start - anchor;
    return;
  }
  // Withdraw just this response. Reconciliation, TTFT and later samples
  // are independent of whether this particular interval can be measured.
  turn.duration -= end - start;
  turn.coveredTokens -= tokens;
  turn.coveredReasoning -= reasoning;
  turn.covered--;
  turn.bad = true;
  turn.problem ??= 'window_endpoint';
}

function usableItemWindow({ start, last, end, reasoning, messageOnly }) {
  // A collapsed item supplies no timing. For text alone, a window dominated
  // by receipt delivery cannot establish generation time without independent
  // first-token evidence. Tool output can legitimately follow reasoning.
  return last > start && (!messageOnly || reasoning > 0 || last - start > end - last);
}

export function createParser(key, saved, onTurn, {
  toolFree = false, boundSshSource = false, sourceOwner = null, legacyLocalKeys = false,
} = {}) {
  const s = saved ?? { own: null, blocked: false, model: null, effort: null, turns: {},
    legacyTotal: null,
    diagnostics: { malformed: 0, oversized: 0, orphan: 0, capacity: 0, completed: 0 } };
  const rejectToolFree = () => {
    for (const turn of Object.values(s.turns)) {
      if (turn.toolFree) turn.toolFree.bad = true;
    }
  };
  s.modelAt ??= null;
  if (s.effortAt === undefined) s.effortAt = s.modelAt;
  const hadContextHistory = Object.hasOwn(s, 'contextHistory');
  const savedContextHistoryInvalid = s.contextHistoryInvalid === true;
  const contextHistory = normalizeSavedContextHistory(s.contextHistory);
  s.contextHistory = contextHistory.entries;
  s.contextHistoryInvalid = contextHistory.invalid || savedContextHistoryInvalid;
  const hadTierState = Object.hasOwn(s, 'tier');
  s.tier = normalizeSavedTierState(s.tier);
  for (const turn of Object.values(s.turns)) {
    if (!turn || typeof turn !== 'object') continue;
    turn.mode ??= 'unknown';
    turn.modeSource ??= 'unobserved';
    turn.modeMixed ??= false;
    // A pre-performance saved turn has no tier proof. Keep its existing TPS
    // state, but do not upgrade it to a mode-qualified row after restart.
    turn.modeInvalid ??= true;
    turn.modelObserved ??= turn.model !== null;
    turn.stableModel ??= turn.model ?? null;
    turn.modelStable ??= true;
    turn.boundaryInvalid ??= false;
    // Old checkpoints can resume TPS/TTFT, but they did not prove the
    // task-start boundary required by the newer full-turn field. Reparse or a
    // new task start is required before exposing turn_duration.
    turn.turnDurationProof ??= false;
    turn.attributionInvalid ??= !hadContextHistory;
  }
  if (!hadTierState || s.tier.invalid) {
    for (const turn of Object.values(s.turns)) {
      if (!turn || typeof turn !== 'object') continue;
      turn.modeInvalid = true;
    }
  }
  if (s.tier.timeline.length === 0) {
    // A mode needs a thread declaration or same-turn context at task start.
    for (const [turnId, turn] of Object.entries(s.turns)) {
      if (!turn || typeof turn !== 'object') continue;
      if ((turn.mode !== 'unknown' || turn.modeMixed
          || turn.modeSource !== 'unobserved') && !turn.modeInvalid
          && (s.contextHistoryInvalid || !savedBoundaryMode(turn, s.contextHistory[turnId]))) {
        turn.modeInvalid = true;
      }
    }
  }
  if (s.contextHistoryInvalid) {
    for (const turn of Object.values(s.turns)) {
      if (!turn || typeof turn !== 'object') continue;
      turn.attributionInvalid = true;
      turn.modelStable = false;
      turn.mixed = true;
    }
  }
  const hash = (domain, value) => digest(key, domain, value);
  const sessionKey = value => hash('session', boundSshSource ? value : projectedCodexIdentity('thread', value));
  const turnKeyFor = value => hash('turn', `${s.own}/${boundSshSource ? value : projectedCodexIdentity('turn', value)}`);
  const threadOwnership = payload => codexRecordThreadOwnership(payload, { owner: s.own, identityKey: sessionKey });
  const bad = (t, reason) => {
    t.bad = true; t.problem ??= reason; t.windowBad = true;
    if (!['unreadable_evidence', 'item_interval', 'window_endpoint'].includes(reason)) t.fatal = true;
  };
  const invalidate = () => {
    for (const t of Object.values(s.turns)) { bad(t, 'unreadable_evidence'); t.legacy.windowBad = true; }
    rejectToolFree();
    s.legacyTotal = null;
  };
  const resetLegacy = (t, at) => {
    Object.assign(t.legacy, { first: null, lastItem: null, end: null, windowBad: false, toolSeen: false, previous: at });
  };
  function applyContextMode(turn, at, evidence) {
    if (!evidence.modeOverride) return;
    if (evidence.modeInvalid || !integer(at) || at < turn.start) {
      turn.modeInvalid = true;
      return;
    }
    // The per-turn context is authoritative when it is the task boundary.
    // Once the turn is underway, a different declaration is contradictory
    // evidence rather than a safe relabel of an already-started turn.
    if (at !== turn.start) {
      if (turn.mode !== evidence.mode || turn.modeSource !== evidence.modeSource) {
        turn.modeMixed = true;
      }
      return;
    }
    turn.mode = evidence.mode;
    turn.modeSource = evidence.modeSource;
    if (evidence.modeSource === 'turn_context_service_tier') turn.contextModeAt = at;
  }
  function recordTurnContext(declaration, at, turnId) {
    const hasServiceTier = declaration.tier.status !== 'omitted';
    const previous = turnId ? s.contextHistory[turnId] : null;
    const modelDeclaration = { ...declaration.model,
      value: MODELS.has(declaration.model.value) ? declaration.model.value : null };
    const effortDeclaration = { ...declaration.effort,
      value: EFFORTS.has(declaration.effort.value) ? declaration.effort.value : null };
    const modelField = mergeCodexDeclarationField(previous ? { value: previous.model, atMs: previous.modelAt } : null,
      modelDeclaration, at);
    const effortField = mergeCodexDeclarationField(previous ? { value: previous.effort, atMs: previous.effortAt } : null,
      effortDeclaration, at);
    const priorMode = previous?.modeOverride ? {
      value: previous.modeInvalid ? null : { modeOverride: true, mode: previous.mode,
        modeSource: previous.modeSource, modeInvalid: false }, atMs: previous.modeAt,
    } : null;
    const modeField = mergeCodexDeclarationField(priorMode, { status: declaration.tier.status,
      value: contextModeFromRawTier(declaration.tier.rawTier) }, at,
    (left, right) => left === right || left !== null && right !== null
      && left.mode === right.mode && left.modeSource === right.modeSource && left.modeInvalid === right.modeInvalid);
    const modeEvidence = modeField.value ?? (hasServiceTier || previous?.modeOverride
      ? { modeOverride: true, mode: 'unknown', modeSource: 'unobserved', modeInvalid: true } : defaultContextMode());
    const model = modelField.value, effort = effortField.value;
    if (turnId) {
      s.contextHistory[turnId] = { at: integer(at) ? Math.max(previous?.at ?? 0, at) : previous?.at ?? 0,
        model, effort, modelAt: modelField.atMs, effortAt: effortField.atMs, modeAt: modeField.atMs,
        invalid: !integer(at), ...modeEvidence };
      if (Object.keys(s.contextHistory).length > MAX_CONTEXT_HISTORY) {
        const current = s.contextHistory[turnId];
        s.contextHistory = { [turnId]: current };
        s.contextHistoryPruned = true;
        for (const active of Object.values(s.turns)) {
          active.attributionInvalid = true;
          active.modelStable = false;
          active.mixed = true;
        }
        return;
      }
    }
    const globalModel = mergeCodexDeclarationField({ value: s.model, atMs: s.modelAt }, modelDeclaration, at);
    const globalEffort = mergeCodexDeclarationField({ value: s.effort, atMs: s.effortAt }, effortDeclaration, at);
    s.model = globalModel.value; s.modelAt = globalModel.atMs;
    s.effort = globalEffort.value; s.effortAt = globalEffort.atMs;
    const turn = turnId ? s.turns[turnId] : null;
    if (turn) {
      const responseEvidenceSeen = turn.responses > 0 || turn.first !== null
        || turn.legacy.observed > 0 || turn.legacy.first !== null || turn.legacy.end !== null;
      if (turn.toolFree?.outputSeen && (turn.model !== model || turn.effort !== effort)) turn.toolFree.bad = true;
      if (responseEvidenceSeen && turn.model !== model) turn.mixed = true;
      if (responseEvidenceSeen && turn.effort !== effort) turn.effortMixed = true;
      if (!turn.modelObserved) {
        if (model !== null) {
          if (responseEvidenceSeen) turn.modelStable = false;
          else {
            turn.modelObserved = true;
            turn.stableModel = model;
          }
        }
      } else if (turn.stableModel !== model) {
        turn.modelStable = false;
      }
      turn.model = model; turn.modelAt = modelField.atMs;
      turn.effort = effort; turn.effortAt = effortField.atMs;
      if (s.ownedFork && integer(at)) turn.forkContextObserved = true;
      if (hasServiceTier) applyContextMode(turn, modeField.atMs, modeEvidence);
      return;
    }
    // An unattributed settings change cannot silently leave a pending window
    // labelled with a previous model.
    for (const active of Object.values(s.turns)) {
      if (declaration.model.status !== 'omitted' && active.model !== s.model) active.mixed = true;
      if (declaration.model.status !== 'omitted' && active.modelObserved && active.stableModel !== s.model) active.modelStable = false;
      if (hasServiceTier) active.modeInvalid = true;
    }
  }
  function setTierEvent(declaration, at) {
    // A settings event without a service tier is a model/settings update, not
    // evidence about speed. It must not manufacture a mode or reset the last
    // observed tier.
    if (declaration.tier.status === 'omitted') return;
    const normalized = modeFromRawTier(declaration.tier.status === 'malformed' ? undefined : declaration.tier.rawTier);
    // A raw token outside the bounded provider classification is not retained
    // and cannot establish a usable mode. Bounded but unrecognised values are
    // explicitly `other`, preserving the distinction without retaining the
    // provider token.
    if (!integer(at) || normalized.invalid) {
      markModeEvidenceInvalid(s);
      if (s.tier.lastAt === null || at >= s.tier.lastAt) s.tier.lastAt = at;
      return;
    }
    if (s.tier.lastAt !== null && at < s.tier.lastAt) {
      markModeEvidenceInvalid(s);
      return;
    }
    if (s.tier.timeline.length >= MAX_TIER_EVENTS) {
      // A completed declaration is sufficient for future task-start lookup;
      // active turns already captured their mode. Keep the newest prior
      // declaration plus this event instead of poisoning all later rows.
      s.tier.timeline = s.tier.timeline.slice(-1);
    }
    for (const turn of Object.values(s.turns)) {
      if (at < turn.start) {
        turn.modeInvalid = true;
        markModeEvidenceInvalid(s);
      } else if (at >= turn.start && normalized.mode !== turn.mode) {
        turn.modeMixed = true;
      }
    }
    s.tier.timeline.push({ at, mode: normalized.mode, source: normalized.modeSource });
    s.tier.lastAt = at;
  }
  function legacyCount(p, at) {
    const total = p.info?.total_token_usage, last = p.info?.last_token_usage;
    const before = s.legacyTotal;
    s.legacyTotal = integer(total?.output_tokens) && integer(total?.reasoning_output_tokens)
      && total.reasoning_output_tokens <= total.output_tokens
      ? { output: total.output_tokens, reasoning: total.reasoning_output_tokens } : null;
    const active = Object.values(s.turns);
    if (!s.legacyTotal || !before) {
      rejectToolFree();
      for (const t of active) {
        if (integer(last?.output_tokens) && last.output_tokens > 0) t.legacy.observed++;
        resetLegacy(t, at); t.legacy.windowBad = !integer(at);
      }
      return;
    }
    const n = s.legacyTotal.output - before.output, reasoning = s.legacyTotal.reasoning - before.reasoning;
    if (n === 0 && reasoning === 0) return; // Repeated snapshots are not responses.
    if (active.length !== 1) {
      rejectToolFree();
      for (const t of active) { resetLegacy(t, at); t.legacy.windowBad = true; }
      return;
    }
    const t = active[0], l = t.legacy;
    if (++l.observed > 512) { bad(t, 'response_limit'); return; }
    const matched = integer(n) && n > 0 && integer(reasoning) && reasoning <= n
      && n === last?.output_tokens && reasoning === last?.reasoning_output_tokens;
    if (t.toolFree) {
      if (!matched) t.toolFree.bad = true;
      else {
        t.toolFree.counts++;
        t.toolFree.tokens += n;
        t.toolFree.reasoning += reasoning;
      }
    }
    if (matched && !l.windowBad && integer(at) && l.first !== null && l.end > l.first
      && l.lastItem <= l.end && l.end <= at && l.first >= l.previous) {
      l.tokens += n; l.reasoning += reasoning; l.duration += l.end - l.first; l.covered++;
    }
    resetLegacy(t, at);
  }
  function line(bytes, offset, partial) {
    if (s.blocked) return;
    if (partial) {
      rejectToolFree();
      s.diagnostics.oversized++;
      // Only a verified top-level header can establish irrelevance. In
      // particular, a tool result mentioning a timing event is not that event.
      const header = bytes.subarray(0, 512).toString('utf8');
      if (/^\s*\{\s*"timestamp"\s*:\s*"[^"\\]*"\s*,\s*"type"\s*:\s*"response_item"\s*,/.test(header)) {
        // Receipt timing does not consume response-item content. Legacy endpoints
        // do; an unreadable model/tool record makes that legacy window uncertain.
        for (const t of Object.values(s.turns)) t.legacy.windowBad = true;
        return;
      }
      if (bytes.includes(TIER_NEEDLE)) markModeEvidenceInvalid(s);
      invalidate(); return;
    }
    if (!toolFree && !NEEDLES.some(n => bytes.includes(n))) return;
    let r;
    try { r = parseCodexFactLine(bytes); } catch {
      s.diagnostics.malformed++;
      rejectToolFree();
      if (bytes.includes(TIER_NEEDLE)) markModeEvidenceInvalid(s);
      invalidate(); return;
    }
    consumeRecord(r, offset);
  }
  function consumeRecord(r, offset) {
    if (s.blocked) return;
    if (!r || typeof r !== 'object') { rejectToolFree(); return; }
    const p = r.payload;
    if (!p || typeof p !== 'object') { rejectToolFree(); return; }
    const at = stamp(r.timestamp);
    if (r.type === 'session_meta') {
      const header = codexSourceHeader(p, { owner: s.own, sourceOwner, identityKey: sessionKey });
      if (s.ownedFork && s.own && header.status === 'copied') {
        // A copied header cannot replace the file owner or seed its settings.
        // A turn crossing a copied-header boundary lacks continuous evidence.
        Object.assign(s, { turns: {}, contextHistory: {}, contextHistoryInvalid: false,
          contextHistoryPruned: false,
          model: null, effort: null, modelAt: null, effortAt: null, tier: defaultTierState(), legacyTotal: null });
        return;
      }
      if (header.status === 'repeated' && header.bound && !header.api) return;
      if (header.status !== 'owner' || boundSshSource && !header.bound
          || header.fork && !header.bound || header.api) { s.blocked = true; s.turns = {}; return; }
      s.ownedFork = Boolean(header.bound && header.fork);
      s.own = header.owner;
      if (legacyLocalKeys && !boundSshSource && id(p.id)) s.legacyOwn = hash('session', p.id);
      return;
    }
    if (!s.own) return;
    if (r.type === 'event_msg' && p.type === 'token_count') {
      const ownership = threadOwnership(p);
      if (ownership === 'foreign' || ownership === 'conflict') return;
    }
    if (r.type === 'compacted') { invalidate(); return; }
    const tid = id(p.turn_id) ? turnKeyFor(p.turn_id) : null;
    if (toolFree) {
      // Tool-free admission remains an intentionally narrower sidecar. New
      // timing declarations are not proof of a tool-free turn and therefore
      // invalidate the sidecar while leaving the primary parser independent.
      const response = r.type === 'response_item';
      const output = response && (p.type === 'reasoning' || p.type === 'message' && p.role === 'assistant');
      const input = response && p.type === 'message' && ['user', 'system', 'developer'].includes(p.role);
      const event = r.type === 'event_msg';
      const allowed = response ? output || input : r.type === 'turn_context'
        || r.type === 'token_usage_record' || event && ['task_started', 'task_complete',
          'turn_aborted', 'token_count', 'item_completed', 'agent_message', 'user_message',
          'thread_goal_updated'].includes(p.type);
      if (!allowed || event && p.type === 'item_completed'
        && !['Reasoning', 'AgentMessage', 'UserMessage'].includes(p.item?.type)) rejectToolFree();
      for (const [turnKey, turn] of Object.entries(s.turns)) {
        const f = turn.toolFree;
        if (!f) continue;
        if (!integer(at) || at < f.lastAt) f.bad = true;
        else f.lastAt = at;
        if (input || event && (p.type === 'user_message'
          || p.type === 'item_completed' && p.item?.type === 'UserMessage')) {
          if (f.outputSeen || f.counts || turn.responses) f.bad = true;
        }
        if (output) {
          if (f.counts > 0 || turn.responses > 0) f.bad = true;
          const sourceTurn = p.internal_chat_message_metadata_passthrough?.turn_id;
          if (sourceTurn !== undefined && (!id(sourceTurn)
            || turnKeyFor(sourceTurn) !== turnKey)) f.bad = true;
          f.outputSeen = true;
        }
        if ((event && p.type === 'item_completed' || r.type === 'token_usage_record')
          && tid !== turnKey) f.bad = true;
      }
    }
    if (r.type === 'event_msg' && p.type === 'thread_settings_applied') {
      if (toolFree) { rejectToolFree(); return; }
      if (s.ownedFork && threadOwnership(p) !== 'own') return;
      const declaration = codexRolloutDeclaration(r, { owner: s.own, identityKey: sessionKey });
      if (declaration) setTierEvent(declaration, at);
      return;
    }
    if (r.type === 'turn_context') {
      const declaration = codexRolloutDeclaration(r, { owner: s.own, identityKey: sessionKey });
      if (declaration) recordTurnContext(declaration, at, tid);
      return;
    }
    if (r.type === 'response_item') {
      if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
        for (const t of Object.values(s.turns)) t.legacy.toolSeen = true;
        return;
      }
      if (p.type === 'compaction') { invalidate(); return; }
      if (!['reasoning', 'function_call', 'custom_tool_call'].includes(p.type)
        && !(p.type === 'message' && p.role === 'assistant')) {
        if (p.type !== 'agent_message' && !(p.type === 'message' && ['user', 'system', 'developer'].includes(p.role)))
          for (const t of Object.values(s.turns)) t.legacy.windowBad = true;
        return;
      }
      const meta = p.internal_chat_message_metadata_passthrough;
      const target = id(meta?.turn_id) ? turnKeyFor(meta.turn_id) : null;
      const t = s.turns[target];
      if (!t) { for (const a of Object.values(s.turns)) a.legacy.windowBad = true; return; }
      const l = t.legacy;
      if (!integer(at) || at < l.previous || l.toolSeen || (l.end !== null && at < l.end)) l.windowBad = true;
      else l.end = at;
      return;
    }
    if (r.type === 'event_msg' && p.type === 'token_count') { legacyCount(p, at); return; }
    if (!tid) {
      if (r.type === 'token_usage_record') for (const t of Object.values(s.turns)) t.modernSeen = true;
      if (r.type === 'event_msg' && p.type === 'item_completed')
        for (const t of Object.values(s.turns)) {
          t.legacy.windowBad = true;
          if (['Reasoning', 'AgentMessage'].includes(p.item?.type)) bad(t, 'unreadable_evidence');
        }
      return;
    }
    if (r.type === 'event_msg' && p.type === 'task_started') {
      if (s.turns[tid]) {
        // A repeated start makes the task boundary ambiguous even when the
        // later completion has numerically consistent timestamps. Keep the
        // independent turn-duration measurement fail-closed in that case.
        s.turns[tid].boundaryInvalid = true;
        bad(s.turns[tid], 'duplicate_start');
        return;
      }
      if (Object.keys(s.turns).length >= 8) { s.diagnostics.capacity++; invalidate(); return; }
      if (!integer(at)) return;
      const concurrent = Object.keys(s.turns).length > 0;
      if (concurrent) {
        rejectToolFree();
        for (const t of Object.values(s.turns)) t.legacy.windowBad = true;
      }
      const context = s.contextHistory[tid];
      const contextAtStart = !s.contextHistoryInvalid && context?.invalid === false
        && [context.modelAt, context.effortAt, context.modeAt, context.at].some(time => codexDeclarationAppliesAt(time, at));
      const mode = contextAtStart && context.modeOverride && context.modeAt === at
        ? { mode: context.mode, source: context.modeSource, invalid: context.modeInvalid }
        : modeAt(s.tier, at);
      const inheritedContextAtStart = !s.contextHistoryPruned && codexDeclarationAppliesAt(s.modelAt, at);
      const startModel = context ? !s.contextHistoryInvalid && !context.invalid
        && codexDeclarationAppliesAt(context.modelAt, at) ? context.model : null : inheritedContextAtStart ? s.model : null;
      const startEffort = context ? !s.contextHistoryInvalid && !context.invalid
        && codexDeclarationAppliesAt(context.effortAt, at) ? context.effort : null
        : !s.contextHistoryPruned && codexDeclarationAppliesAt(s.effortAt, at) ? s.effort : null;
      const modelKnownAtStart = contextAtStart && codexDeclarationAppliesAt(context.modelAt, at) && startModel !== null;
      s.turns[tid] = { start: at, model: startModel, effort: startEffort, mixed: false,
        modelAt: context ? context.modelAt : s.modelAt, effortAt: context ? context.effortAt : s.effortAt,
        modelObserved: modelKnownAtStart, stableModel: modelKnownAtStart ? startModel : null, modelStable: true,
        mode: mode.mode, modeSource: mode.source, modeMixed: false, modeInvalid: mode.invalid,
        ...(mode.source === 'turn_context_service_tier' ? { contextModeAt: at } : {}),
        boundaryInvalid: false, turnDurationProof: true,
        forkContextObserved: s.ownedFork && contextAtStart,
        attributionInvalid: !modelKnownAtStart && (s.contextHistoryInvalid || context?.invalid === true),
        ...(toolFree ? {
          toolFree: { bad: concurrent, outputSeen: false, lastAt: at, counts: 0, tokens: 0, reasoning: 0 },
        } : {}),
        bad: false, fatal: false, windowBad: false, first: null, lastItem: null, previous: at, tokens: 0, reasoning: 0,
        finalTokens: null, finalReasoning: null, duration: 0, responses: 0, firstReceiptAt: null,
        covered: 0, coveredTokens: 0, coveredReasoning: 0, seen: {}, modernSeen: false,
        legacy: { first: null, lastItem: null, end: null, windowBad: concurrent, toolSeen: false,
          previous: at, tokens: 0, reasoning: 0, duration: 0, covered: 0, observed: 0 } };
      return;
    }
    const t = s.turns[tid];
    if (!t) {
      if (r.type === 'token_usage_record') {
        s.diagnostics.orphan++;
        for (const a of Object.values(s.turns)) a.modernSeen = true;
      }
      if (r.type === 'event_msg' && p.type === 'item_completed')
        for (const a of Object.values(s.turns)) {
          a.legacy.windowBad = true;
          if (['Reasoning', 'AgentMessage'].includes(p.item?.type)) bad(a, 'unreadable_evidence');
        }
      return;
    }
    if (r.type === 'event_msg' && p.type === 'turn_aborted') {
      delete s.turns[tid];
      delete s.contextHistory[tid];
      return;
    }
    if (r.type === 'event_msg' && p.type === 'item_completed') {
      if (threadOwnership(p) !== 'own') { bad(t, 'identity'); return; }
      if (!['Reasoning', 'AgentMessage'].includes(p.item?.type)) return;
      const a = p.started_at_ms, b = p.completed_at_ms;
      const l = t.legacy;
      if (!integer(a) || !integer(b) || b < a || a < l.previous || l.toolSeen) l.windowBad = true;
      else {
        l.first = l.first === null ? a : Math.min(l.first, a);
        l.lastItem = l.lastItem === null ? b : Math.max(l.lastItem, b);
      }
      if (!integer(a) || !integer(b) || b < a || a < t.start - 2000 || a < t.previous) {
        bad(t, 'item_interval'); return;
      }
      t.first = t.first === null ? a : Math.min(t.first, a);
      t.lastItem = t.lastItem === null ? b : Math.max(t.lastItem, b);
      if (p.item.type === 'Reasoning' && (t.reasoningStart == null || a < t.reasoningStart)) {
        t.reasoningStart = a;
        t.reasoningMeasured = b > a;
      }
      return;
    }
    if (r.type === 'token_usage_record') {
      t.modernSeen = true;
      if (threadOwnership(p) !== 'own' || !id(p.response_id)) { bad(t, 'identity'); return; }
      const response = hash('response', p.response_id);
      if (t.seen[response]) { bad(t, 'duplicate_response'); t.first = null; t.lastItem = null; return; }
      if (t.responses >= 512) { bad(t, 'response_limit'); s.diagnostics.capacity++; return; }
      t.seen[response] = 1;
      const n = p.usage?.output_tokens, reasoning = p.usage?.reasoning_output_tokens;
      t.responses++;
      if (!integer(n) || !integer(reasoning) || reasoning > n || !integer(at) || at < t.previous) {
        bad(t, 'usage_interval'); return;
      }
      t.firstReceiptAt ??= at;
      t.tokens += n; t.reasoning += reasoning;
      t.finalTokens = p.turn_token_usage?.output_tokens ?? null;
      t.finalReasoning = p.turn_token_usage?.reasoning_output_tokens ?? null;
      const sample = { start: t.first, end: at, last: t.lastItem, tokens: n, reasoning,
        reasoningStart: t.reasoningStart ?? null, reasoningMeasured: t.reasoningMeasured === true,
        messageOnly: t.reasoningStart == null };
      if (!t.windowBad && n > 0 && t.first !== null && at > t.first && t.lastItem <= at
          && (t.responses === 1 || usableItemWindow(sample))) {
        if (t.responses === 1) t.firstSample = sample;
        t.duration += at - t.first; t.covered++;
        t.coveredTokens += n; t.coveredReasoning += reasoning;
      } else bad(t, 'window_endpoint');
      t.previous = at; t.first = null; t.lastItem = null; t.windowBad = false;
      t.reasoningStart = null; t.reasoningMeasured = false;
      return;
    }
    if (r.type === 'event_msg' && p.type === 'task_complete') {
      const elapsed = p.duration_ms;
      const boundary = !t.boundaryInvalid && integer(at) && integer(elapsed) && elapsed > 0
        && Math.abs(at - t.start - elapsed) <= 2000 && t.previous <= at + 1000;
      // The historical timing window tolerates small endpoint skew in either
      // direction. A full-turn duration must still never claim completion
      // before the task start itself.
      const turnBoundary = boundary && !t.boundaryInvalid && at >= t.start;
      const turnDuration = turnBoundary && !p.error && !t.fatal && t.turnDurationProof ? elapsed : null;
      const reconciled = integer(t.finalTokens) && t.tokens === t.finalTokens
        && t.reasoning === t.finalReasoning && Number.isSafeInteger(t.tokens);
      // Own reconciled receipts prove attribution independently of whether
      // response-window endpoints were observed. Missing TPS windows must not
      // discard a separately proven completion, TTFT or full-turn duration.
      const forkOwned = !s.ownedFork || t.forkContextObserved && reconciled && t.responses > 0 && !t.fatal;
      if (!forkOwned) {
        delete s.turns[tid]; delete s.contextHistory[tid]; return;
      }
      const attributionInvalid = t.mixed || t.attributionInvalid || !t.modelStable
        || t.model !== null && !codexDeclarationAppliesAt(t.modelAt, t.firstReceiptAt ?? at);
      // A delayed completion record cannot set the duration of the whole
      // turn. An ordered and reconciled response interval has its own bounds.
      const independentlyTimed = !t.boundaryInvalid && integer(at) && integer(elapsed) && elapsed > 0
        && integer(t.firstReceiptAt) && t.start <= t.firstReceiptAt && t.previous <= at
        && elapsed <= at - t.start && reconciled && t.covered > 0 && !t.fatal;
      const receiptBoundary = boundary || independentlyTimed;
      const firstToken = p.time_to_first_token_ms;
      const ttft = !p.error && !t.fatal && integer(firstToken) && firstToken <= elapsed
        && (boundary || independentlyTimed && firstToken <= t.firstReceiptAt - t.start) ? firstToken : null;
      finishFirstResponse(t, ttft);
      const valid = receiptBoundary && reconciled && !t.bad && !p.error
        && t.responses > 0 && t.covered === t.responses && t.duration > 0
        && t.first === null && t.duration <= elapsed + 2000;
      const sampled = receiptBoundary && reconciled && !t.fatal && !p.error
        && t.covered > 0 && t.duration > 0 && t.duration <= elapsed + 2000;
      const legacy = boundary && !s.ownedFork && !t.modernSeen && !t.fatal && !p.error
        && t.legacy.covered > 0 && t.legacy.duration > 0 && t.legacy.duration <= elapsed + 2000
        && Number.isSafeInteger(t.legacy.tokens) && Number.isSafeInteger(t.legacy.reasoning);
      const mode = modeForTurn(t);
      const f = t.toolFree;
      const single = t.modernSeen ? reconciled && t.responses === 1 && t.tokens > 0
        : f?.counts === 1 && f.tokens > 0 && integer(f.tokens) && integer(f.reasoning);
      const throughput = toolFree && f && !f.bad && f.outputSeen && single
        && turnBoundary && !t.fatal && !attributionInvalid && !p.error && t.model !== null;
      // Only a local record supplies the unprojected IDs needed for the
      // previous key. Persist a keyed alias, never the IDs or a guessed join.
      const legacyKey = legacyLocalKeys && !boundSshSource && /^[0-9a-f]{64}$/u.test(s.legacyOwn)
        ? hash('turn', `${s.legacyOwn}/${p.turn_id}`) : null;
      // A fresh allowlist; never spread provider records into retained data.
      if (integer(at)) onTurn({ key: tid, ...(legacyKey !== null && legacyKey !== tid ? { legacyKey } : {}),
        offset, at, model: attributionInvalid ? null : t.model,
        effort: attributionInvalid || t.model === null || t.effortMixed || !codexDeclarationAppliesAt(t.effortAt, t.firstReceiptAt ?? at)
          ? null : t.effort, tokens: reconciled ? t.tokens : null,
        reasoning: reconciled ? t.reasoning : null, duration: valid ? t.duration : null,
        turn_duration: turnDuration, ...mode, api_service_tier: 'unknown',
        ttft, responses: t.responses, covered: t.covered,
        sample_tokens: sampled ? t.coveredTokens : legacy ? t.legacy.tokens : null,
        sample_reasoning: sampled ? t.coveredReasoning : legacy ? t.legacy.reasoning : null,
        sample_duration: sampled ? t.duration : legacy ? t.legacy.duration : null,
        sample_responses: sampled ? t.covered : legacy ? t.legacy.covered : 0,
        sample_total_responses: t.modernSeen ? t.responses : t.legacy.observed,
        sample_method: sampled ? 'receipt' : legacy ? 'legacy' : null,
        quality: t.attributionInvalid ? 'invalid_attribution' : attributionInvalid ? 'mixed_model'
            : valid ? 'complete' : !boundary ? 'invalid_boundary' : !reconciled ? 'usage_mismatch'
            : t.bad ? t.problem ?? 'invalid_evidence' : 'missing_window',
        ...(toolFree ? {
          sample_tokens: throughput ? t.modernSeen ? t.tokens : f.tokens : null,
          sample_reasoning: throughput ? t.modernSeen ? t.reasoning : f.reasoning : null,
          sample_duration: throughput ? elapsed : null,
          sample_responses: throughput ? 1 : 0,
          sample_total_responses: throughput ? 1 : 0,
          sample_method: throughput ? 'tool_free' : null,
        } : {}),
      });
      delete s.turns[tid];
      delete s.contextHistory[tid];
      s.diagnostics.completed++;
    }
  }
  return { line, record: (record, offset) => consumeRecord(decodeCodexFactRecord(record), offset), state: () => {
    if (Buffer.byteLength(JSON.stringify(s)) > MAX_STATE_BYTES) {
      s.diagnostics.capacity++; s.turns = {};
      if (Buffer.byteLength(JSON.stringify(s)) > MAX_STATE_BYTES) {
        const latest = Object.entries(s.contextHistory).reduce((current, entry) =>
          current === null || entry[1].at >= current[1].at ? entry : current, null);
        s.contextHistory = latest === null ? {} : { [latest[0]]: latest[1] };
        s.contextHistoryPruned = true;
      }
    }
    return s;
  } };
}

// Separate pending-state format and store version; the primary method remains
// compatible with the existing timing database while the additive sidecar has
// its own method and correlation key.
export const TOOL_FREE_METHOD = 3;
export const createToolFreeParser = (key, saved, onTurn, { sourceOwner = null, legacyLocalKeys = false } = {}) =>
  createParser(key, saved, onTurn, { toolFree: true, sourceOwner, legacyLocalKeys });
