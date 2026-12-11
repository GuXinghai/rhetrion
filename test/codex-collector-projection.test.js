import test from 'node:test';
import assert from 'node:assert/strict';
import { createCodexCollectorProjection } from '../src/providers/codex/logs.js';

const owner = '11111111-1111-4111-8111-111111111111';
const foreign = '22222222-2222-4222-8222-222222222222';
const timestamp = n => `2026-07-23T00:00:${String(n).padStart(2, '0')}.000Z`;
const usage = n => ({ input_tokens: n, cached_input_tokens: 0, cache_write_input_tokens: 0,
  output_tokens: 0, reasoning_output_tokens: 0, total_tokens: n });
const context = (n, model = 'gpt-test', extra = {}) => ({ type: 'turn_context', timestamp: timestamp(n),
  payload: { model, ...extra } });
const token = (n, total, last, percent = 20) => ({ type: 'event_msg', timestamp: timestamp(n),
  payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: last },
    rate_limits: { limit_id: 'codex', plan_type: 'pro', primary: {
      used_percent: percent, window_minutes: 10080, resets_at: 1784854800 } } } });
function fixture(extra = {}) {
  const state = { currentModel: null, previousTotals: null, tierState: null, ...extra }, diagnostics = {};
  return { state, diagnostics, projection: createCodexCollectorProjection({ state, diagnostics, sourceOwner: owner }) };
}

test('collector projection preserves quota-only observations and nullable components', () => {
  const { projection } = fixture();
  projection.observe(context(1));
  const first = projection.observe(token(2, usage(10), usage(10)));
  assert.equal(first.components.input_uncached_tokens, 10);
  const quotaOnly = projection.observe(token(3, usage(10), usage(10), 21));
  assert.equal(quotaOnly.components, null);
  assert.equal(quotaOnly.windows[0].usedPercent, 21);
  const sparse = projection.observe(token(4, { input_tokens: 15, total_tokens: 15 }, { input_tokens: 5, total_tokens: 5 }));
  assert.equal(sparse.components, null);
  assert.equal(sparse.model, 'gpt-test');
});

test('collector declarations obey timestamp, omission and explicit clear semantics', () => {
  const { projection } = fixture();
  projection.observe(context(5, 'gpt-later', { service_tier: 'fast' }));
  const earlier = projection.observe(token(3, usage(10), usage(10)));
  assert.equal(earlier.model, 'unknown');
  assert.equal(earlier.tierSemantics.codexSpeedMode, 'unknown');
  projection.observe(context(4, 'gpt-earlier'));
  const later = projection.observe(token(6, usage(20), usage(10)));
  assert.equal(later.model, 'gpt-later');
  projection.observe(context(7, null));
  assert.equal(projection.observe(token(8, usage(30), usage(10))).model, 'unknown');
});

test('collector settings model and ad-hoc token model never substitute a turn declaration', () => {
  const { projection, state } = fixture();
  projection.observe({ type: 'event_msg', timestamp: timestamp(1), payload: {
    type: 'thread_settings_applied', thread_settings: { model: 'private-model', service_tier: 'fast' } } });
  const record = token(2, usage(10), usage(10));
  record.payload.model = 'ad-hoc-model';
  const fact = projection.observe(record);
  assert.equal(fact.model, 'unknown');
  assert.equal(fact.tierSemantics.codexSpeedMode, 'fast');
  assert.equal(JSON.stringify(state).includes('private-model'), false);
});

test('collector seeds rebase without emitting spend and modern receipts only corroborate ownership', () => {
  const { projection, state } = fixture();
  assert.equal(projection.seed(context(1)), null);
  assert.equal(projection.seed(token(2, usage(100), usage(100))), null);
  assert.equal(projection.observe({ type: 'token_usage_record', timestamp: timestamp(3),
    payload: { thread_id: owner, input_tokens: 999 } }), null);
  const next = projection.observe(token(4, usage(110), usage(10)));
  assert.equal(next.components.input_uncached_tokens, 10);
  assert.equal(state.ownTurnContextSeen, true);
  assert.equal(JSON.stringify(state).includes(owner), false);
});

test('collector copied prefix suppression survives restart and cannot grant settings or API scope', () => {
  const { projection, state, diagnostics } = fixture();
  projection.observe({ type: 'session_meta', payload: { id: owner } });
  projection.observe(context(1));
  projection.observe({ type: 'session_meta', payload: { id: foreign, model_provider: 'openai', auth_mode: 'apikey' } });
  const resumed = createCodexCollectorProjection({ state, diagnostics, sourceOwner: owner });
  assert.equal(resumed.observe(context(2, 'copied-model')), null);
  assert.equal(resumed.observe(token(3, usage(100), usage(100))), null);
  assert.equal(state.currentModel, null);
  assert.equal(state.collectorBlocked, undefined);
  assert.equal(resumed.observe({ type: 'token_usage_record', timestamp: timestamp(4), payload: { thread_id: owner } }), null);
  resumed.observe(context(5, 'gpt-own', { thread_id: owner }));
  assert.equal(resumed.observe(token(6, usage(10), usage(10))).components.input_uncached_tokens, 10);
  assert.equal(JSON.stringify(state).includes(owner), false);
});

test('collector inline fork without parent proof withholds spend while preserving own quota', () => {
  const { projection, state, diagnostics } = fixture({ isInlineFork: true });
  assert.equal(projection.observe(token(1, usage(100), usage(100))), null);
  projection.observe(context(2, 'gpt-own'));
  const next = projection.observe(token(3, usage(110), usage(10), 21));
  assert.equal(next.components, null);
  assert.equal(next.windows[0].usedPercent, 21);
  assert.equal(state.previousTotals.total_tokens, 110);
  assert.equal(diagnostics.forkReplayEventsSkipped, 2);
  assert.equal(projection.observe({ type: 'response_item', timestamp: timestamp(4),
    payload: { type: 'function_call', name: 'tool' } }), null);
  assert.equal(diagnostics.forkReplayToolCallsSkipped, 1);
});

test('collector incomplete record invalidation loses declarations and counters without inventing zero', () => {
  const { projection } = fixture();
  projection.seed(context(1));
  projection.seed(token(2, usage(100), usage(100)));
  projection.invalidate();
  const next = projection.observe(token(3, usage(110), usage(10)));
  assert.equal(next.model, 'unknown');
  assert.equal(next.tierSemantics.codexSpeedMode, 'unknown');
  assert.equal(next.components.input_uncached_tokens, 10);
});

test('collector regression uses independently reported last usage and never clamps a negative delta', () => {
  const { projection } = fixture();
  projection.seed(token(1, usage(100), usage(100)));
  const restarted = projection.observe(token(2, usage(10), usage(3)));
  assert.equal(restarted.components.input_uncached_tokens, 3);
  const unproven = projection.observe(token(3, usage(5), null));
  assert.equal(unproven.components, null);
  assert.equal(unproven.windows.length, 1);
});

test('collector malformed source owner blocks the lane without retaining an identity', () => {
  const { projection, state } = fixture();
  projection.observe({ type: 'session_meta', payload: {} });
  projection.observe(context(1));
  assert.equal(projection.observe(token(2, usage(10), usage(10))), null);
  assert.equal(state.collectorBlocked, 'source_owner_unavailable');
  assert.equal(state.currentModel, null);
  assert.equal(JSON.stringify(state).includes(owner), false);
});

test('collector old model without observation time stays unknown while usage advances', () => {
  const { projection, state } = fixture({ currentModel: 'gpt-legacy', previousTotals: usage(10) });
  const next = projection.observe(token(2, usage(20), usage(10)));
  assert.equal(next.model, 'unknown');
  assert.equal(next.components.input_uncached_tokens, 10);
  assert.equal(state.previousTotals.total_tokens, 20);
});

test('collector uncertain copied boundary rebases until fresh own-thread evidence', () => {
  const { projection, state } = fixture({ collectorCopiedHistory: null });
  assert.equal(projection.observe(context(1, 'unproven-model')), null);
  assert.equal(projection.observe(token(2, usage(10), usage(10))), null);
  assert.equal(state.previousTotals.total_tokens, 10);
  assert.equal(state.currentModel, null);
  projection.observe(context(3, 'gpt-own', { thread_id: owner }));
  const own = projection.observe(token(4, usage(20), usage(10)));
  assert.equal(own.components.input_uncached_tokens, 10);
  assert.equal(own.model, 'gpt-own');
  assert.equal(state.collectorCopiedHistory, false);
});

test('collector foreign and conflicting context cannot change model, tier or own-context proof', () => {
  const { projection, state } = fixture();
  projection.observe(context(1, 'gpt-foreign', { thread_id: foreign, service_tier: 'fast' }));
  projection.observe({ type: 'event_msg', timestamp: timestamp(2), payload: {
    type: 'thread_settings_applied', thread_id: owner,
    thread_settings: { thread_id: foreign, service_tier: 'fast' } } });
  assert.equal(state.currentModel, null);
  assert.equal(state.currentModelAt, undefined);
  assert.equal(state.tierState, null);
  assert.equal(state.ownTurnContextSeen, undefined);
  const independent = projection.observe(token(3, usage(10), usage(10)));
  assert.equal(independent.model, 'unknown');
  assert.equal(independent.components.input_uncached_tokens, 10);
  projection.observe(context(4, 'gpt-anonymous'));
  assert.equal(state.currentModel, 'gpt-anonymous');
  assert.equal(state.ownTurnContextSeen, true);
});

test('collector equal-time conflicts are order independent and stay unknown until a later declaration', () => {
  for (const rows of [
    [context(5, 'gpt-a', { service_tier: 'fast' }), context(5, 'gpt-b', { service_tier: 'default' })],
    [context(5, 'gpt-b', { service_tier: 'default' }), context(5, 'gpt-a', { service_tier: 'fast' })],
  ]) {
    const { projection, state, diagnostics } = fixture();
    for (const row of rows) projection.observe(row);
    assert.equal(state.currentModel, null);
    assert.equal(state.currentModelAt, Date.parse(timestamp(5)));
    assert.equal(state.tierState.providerTierRaw, null);
    assert.equal(state.tierState.observedAt, timestamp(5));
    const first = projection.observe(token(6, usage(10), usage(10)));
    assert.equal(first.model, 'unknown');
    assert.equal(first.tierSemantics.codexSpeedMode, 'unknown');
    assert.equal(first.components.input_uncached_tokens, 10);
    const resumed = createCodexCollectorProjection({ state: structuredClone(state), diagnostics, sourceOwner: owner });
    resumed.observe(rows[0]);
    const quotaOnly = resumed.observe(token(7, usage(10), usage(10), 21));
    assert.equal(quotaOnly.model, 'unknown');
    assert.equal(quotaOnly.tierSemantics.codexSpeedMode, 'unknown');
    assert.equal(quotaOnly.components, null);
    assert.equal(quotaOnly.windows[0].usedPercent, 21);
    resumed.observe(context(8, 'gpt-later', { service_tier: 'fast' }));
    const later = resumed.observe(token(9, usage(20), usage(10), 22));
    assert.equal(later.model, 'gpt-later');
    assert.equal(later.tierSemantics.codexSpeedMode, 'fast');
    assert.equal(later.components.input_uncached_tokens, 10);
    assert.equal(later.windows[0].usedPercent, 22);
  }
});

test('collector older clears and malformed fields cannot overwrite later model and tier declarations', () => {
  const { projection, state } = fixture();
  projection.observe(context(8, 'gpt-later', { service_tier: 'fast' }));
  projection.observe(context(5, null, { service_tier: null }));
  projection.observe(context(4, {}, { service_tier: {} }));
  const later = projection.observe(token(9, usage(10), usage(10)));
  assert.equal(later.model, 'gpt-later');
  assert.equal(later.tierSemantics.codexSpeedMode, 'fast');
  assert.equal(state.currentModelAt, Date.parse(timestamp(8)));
  assert.equal(state.tierState.observedAt, timestamp(8));
});

test('collector invalid declaration time clears only fields actually declared', () => {
  const { projection, state } = fixture();
  projection.observe(context(1, 'gpt-known', { service_tier: 'fast' }));
  projection.observe({ type: 'turn_context', timestamp: 'invalid', payload: { service_tier: 'default' } });
  const first = projection.observe(token(2, usage(10), usage(10)));
  assert.equal(first.model, 'gpt-known');
  assert.equal(state.currentModelAt, Date.parse(timestamp(1)));
  assert.equal(first.tierSemantics.codexSpeedMode, 'unknown');
  projection.observe({ type: 'turn_context', timestamp: timestamp(3), payload: { service_tier: 'fast' } });
  projection.observe({ type: 'turn_context', timestamp: 'invalid', payload: { model: 'gpt-undated' } });
  const next = projection.observe(token(4, usage(20), usage(10)));
  assert.equal(next.model, 'unknown');
  assert.equal(state.currentModelAt, null);
  assert.equal(next.tierSemantics.codexSpeedMode, 'fast');
  assert.equal(state.tierState.observedAt, timestamp(3));
  assert.equal(next.components.input_uncached_tokens, 10);
});

test('collector equal tier values preserve original provenance and sparse omissions never advance its time', () => {
  const { projection, state } = fixture();
  projection.observe(context(1, 'gpt-known', { service_tier: 'fast' }));
  projection.observe({ type: 'event_msg', timestamp: timestamp(1), payload: {
    type: 'thread_settings_applied', thread_settings: { service_tier: 'fast' } } });
  assert.equal(state.tierState.providerTierRaw, 'fast');
  assert.equal(state.tierState.tierSource, 'turn_override');
  projection.observe({ type: 'turn_context', timestamp: timestamp(5), payload: {} });
  assert.equal(state.currentModelAt, Date.parse(timestamp(1)));
  assert.equal(state.tierState.observedAt, timestamp(1));
});
