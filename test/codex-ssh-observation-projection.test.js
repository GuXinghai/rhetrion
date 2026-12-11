import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexSshObservationProjector } from '../src/providers/codex/ssh-observation-projection.js';
import { canonicalRateLimitSnapshot } from '../src/providers/codex/log-normalization.js';
import { codexRecordThreadOwnership, codexRolloutDeclaration, codexSourceHeader, decodeCodexFactRecord,
  projectedCodexIdentity } from '../src/providers/codex/source-facts.js';
import { codexResponseIdentity } from '../src/providers/codex/rollout-identity.js';

const model = 'gpt-6.2-astra';
const thread = 'synthetic-owner', parent = 'synthetic-parent', turn = 'synthetic-turn';
const owner = projectedCodexIdentity('thread', thread), parentKey = projectedCodexIdentity('thread', parent);
const turnKey = projectedCodexIdentity('turn', turn), response = projectedCodexIdentity('turn', 'synthetic-response');
const identity = codexResponseIdentity(thread, 'synthetic-response');
const usage = { input_tokens: 20, cached_input_tokens: 5, output_tokens: 4, reasoning_output_tokens: 1, total_tokens: 24 };
const sourceBinding = { threadKey: owner, identityEncoding: 'ssh-projected-v1' };
const makeCarry = () => ({ threadKey: null, turnKey: null, settingsModel: null, settingsTier: null,
  model: null, tier: null, effort: null, billingSurface: 'unknown', weeklyQuota: null, workForeign: false,
  factVersion: 2, contextAt: null, settingsAt: null,
  modelAt: null, tierAt: null, effortAt: null, settingsModelAt: null, settingsTierAt: null });
const make = (at, type, payload, extra = {}) => ({ end: at + 100, record: { timestamp: new Date(at).toISOString(), type, payload }, ...extra });
const header = make(1, 'session_meta', { id: owner, forked_from_id: parentKey, auth_mode: 'chatgpt' });
const context = at => make(at, 'turn_context', { turn_id: turnKey, model, effort: 'high' });
const settings = at => make(at, 'event_msg', { type: 'thread_settings_applied', thread_id: owner,
  thread_settings: { model, service_tier: 'fast', thread_id: owner } });
const receipt = at => make(at, 'token_usage_record', { thread_id: owner, turn_id: turnKey, response_id: response, usage }, { responseKey: identity });
const quota = at => make(at, 'event_msg', { type: 'token_count', rate_limits: { limit_id: 'codex', plan_type: 'pro',
  primary: { window_minutes: 10080, resets_at: 1800000000, used_percent: 19.25 } } });
const project = createCodexSshObservationProjector({ modelIds: [model] });
const run = (observations, carry = makeCarry(), request = {}) => project({ observations, sourceBinding, carry,
  request: { workThrough: null, ...request } });

test('copied API ancestor cannot replace source identity or seed model/tier', () => {
  const copied = make(2, 'session_meta', { id: parentKey, auth_mode: 'api_key' });
  const foreignSettings = make(3, 'event_msg', { type: 'thread_settings_applied', thread_id: parentKey,
    thread_settings: { model: 'unreviewed', service_tier: 'ultrafast' } });
  const result = run([header, copied, foreignSettings, settings(4), context(5), receipt(6), quota(7),
    make(8, 'event_msg', { type: 'task_complete', turn_id: turnKey, duration_ms: 3 })]);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].responseKey, identity);
  assert.equal(result.rows[0].threadKey, owner);
  assert.deepEqual(result.rows[0].evidence, { model, tier: 'fast', effort: 'high', billingSurface: 'chatgpt_subscription', weeklyQuota: null });
  assert.equal(result.rows[0].tokens.cache_write_input_tokens, null);
  assert.equal(result.quota.length, 1);
  assert.equal(result.quota[0].usedPercent, 19.25);
  assert.equal(result.work[0].kind, 'complete');
  assert.equal(result.carry.threadKey, owner);
});

test('settings require same-owner proof and a later setting never relabels an earlier receipt', () => {
  const missingOwner = settings(3); delete missingOwner.record.payload.thread_id; delete missingOwner.record.payload.thread_settings.thread_id;
  const conflicting = settings(4); conflicting.record.payload.thread_settings.thread_id = parentKey;
  const result = run([header, make(2, 'session_meta', { id: parentKey }), missingOwner, conflicting,
    context(5), receipt(6), settings(7)]);
  assert.equal(result.rows[0].evidence.model, model, 'the exact own receipt establishes the same-turn context association');
  assert.equal(result.rows[0].evidence.tier, null);
  assert.equal(result.rows[0].turnKey, turnKey);
  assert.equal(result.carry.settingsTier, 'fast');
  assert.equal(result.carry.contextAt, 5, 'an independent tier setting preserves the proved request association');
  assert.equal(result.carry.modelAt, 5);
  assert.equal(result.carry.tierAt, 7);
});

test('conflicting nested context owner cannot replace an admitted same-turn declaration', () => {
  const conflicting = make(3, 'turn_context', { thread_id: owner, thread_settings: { thread_id: parentKey },
    turn_id: turnKey, model, service_tier: 'fast' });
  const result = run([header, context(2), conflicting, receipt(4)]);
  assert.equal(result.rows[0].evidence.model, model);
  assert.equal(result.rows[0].evidence.tier, null);
});

test('legacy carry cannot prove model/tier time; a complete new declaration reanchors without replaying spend', () => {
  const legacy = { ...makeCarry(), threadKey: owner, turnKey, model, tier: 'fast', effort: 'high', settingsModel: model, settingsTier: 'fast' };
  delete legacy.factVersion; delete legacy.contextAt; delete legacy.settingsAt;
  const first = run([receipt(10)], legacy);
  assert.equal(first.rows.length, 1);
  assert.equal(first.rows[0].evidence.model, null);
  assert.equal(first.rows[0].evidence.tier, null);
  assert.equal(first.carry.factVersion, 2);
  const reanchored = run([settings(11), context(12)], first.carry);
  assert.equal(reanchored.rows.length, 0);
  const next = run([receipt(13)], reanchored.carry);
  assert.equal(next.rows.length, 1);
  assert.equal(next.rows[0].evidence.model, model);
  assert.equal(next.rows[0].evidence.tier, 'fast');
});

test('future context and settings remain unproven across page boundaries', () => {
  const pending = run([header, settings(20), context(30)]);
  const earlier = run([receipt(25), quota(26)], pending.carry);
  assert.equal(earlier.rows[0].evidence.model, null);
  assert.equal(earlier.rows[0].evidence.tier, 'fast', 'the independently earlier tier remains eligible');
  assert.equal(earlier.quota.length, 1, 'the own receipt proves the turn without promoting its future model');
  assert.equal(earlier.carry.modelAt, 30);
  assert.equal(earlier.carry.tierAt, 20);
  const after = run([receipt(31)], earlier.carry);
  assert.equal(after.rows[0].evidence.model, model);
  assert.equal(after.rows[0].evidence.tier, 'fast');
  const withFutureSettings = run([header, settings(40), context(35), receipt(36)]);
  assert.equal(withFutureSettings.rows[0].evidence.model, model);
  assert.equal(withFutureSettings.rows[0].evidence.tier, null, 'future settings do not supply the earlier request tier');
  assert.throws(() => run([], { ...pending.carry, factVersion: 3 }), /codex_ssh_fact_version_unavailable/u);
});

test('same-turn sparse contexts preserve observed fields across pages while explicit null clears only its field', () => {
  const sparse = (at, fields) => make(at, 'turn_context', { turn_id: turnKey, ...fields });
  for (const contexts of [
    [sparse(2, { model }), sparse(3, { service_tier: 'fast' })],
    [sparse(2, { service_tier: 'fast' }), sparse(3, { model })],
  ]) {
    const first = run([header, contexts[0]]);
    const result = run([contexts[1], receipt(4)], first.carry);
    assert.equal(result.rows[0].evidence.model, model);
    assert.equal(result.rows[0].evidence.tier, 'fast');
    const clearedModel = run([sparse(5, { model: null }), receipt(6)], result.carry);
    assert.equal(clearedModel.rows[0].evidence.model, null);
    assert.equal(clearedModel.rows[0].evidence.tier, 'fast');
    const clearedTier = run([sparse(5, { service_tier: null }), receipt(6)], result.carry);
    assert.equal(clearedTier.rows[0].evidence.model, model);
    assert.equal(clearedTier.rows[0].evidence.tier, null);
  }
});

test('sparse contexts cannot backdate a future declaration or inherit fields from another turn or legacy carry', () => {
  const sparse = (at, fields) => make(at, 'turn_context', { turn_id: turnKey, ...fields });
  const future = run([header, sparse(30, { model })]);
  const backdated = run([sparse(20, { service_tier: 'fast' }), receipt(25)], future.carry);
  assert.equal(backdated.carry.modelAt, 30);
  assert.equal(backdated.carry.tierAt, 20);
  assert.equal(backdated.rows[0].evidence.model, null);
  assert.equal(backdated.rows[0].evidence.tier, 'fast');
  const after = run([receipt(31)], backdated.carry);
  assert.equal(after.rows[0].evidence.model, model);
  assert.equal(after.rows[0].evidence.tier, 'fast');
  const changedTurn = sparse(32, { service_tier: 'fast' });
  changedTurn.record.payload.turn_id = projectedCodexIdentity('turn', 'another-synthetic-turn');
  const changedReceipt = receipt(33); changedReceipt.record.payload.turn_id = changedTurn.record.payload.turn_id;
  const changed = run([changedTurn, changedReceipt], after.carry);
  assert.equal(changed.rows[0].evidence.model, null);
  assert.equal(changed.rows[0].evidence.tier, 'fast');
  const legacy = { ...makeCarry(), threadKey: owner, turnKey, model, tier: 'ultrafast' };
  delete legacy.factVersion; delete legacy.contextAt; delete legacy.settingsAt;
  const unproved = run([sparse(2, { service_tier: 'fast' }), receipt(3)], legacy);
  assert.equal(unproved.rows[0].evidence.model, null);
  assert.equal(unproved.rows[0].evidence.tier, 'fast');
});

test('sparse new settings do not attach a time to legacy unknown-time model settings', () => {
  const legacy = { ...makeCarry(), threadKey: owner, settingsModel: 'unreviewed', settingsTier: 'ultrafast', factVersion: undefined };
  const sparse = settings(2); delete sparse.record.payload.thread_settings.model;
  const result = run([sparse, context(3), receipt(4)], legacy);
  assert.equal(result.carry.settingsModel, 'unreviewed', 'sparse omission does not clear an independent setting');
  assert.equal(result.carry.settingsModelAt, null, 'the old setting still has no proved time');
  assert.equal(result.rows[0].evidence.model, model);
  assert.equal(result.rows[0].evidence.tier, 'fast');
});

test('future tier observations never hide a time-proven model or effort across page boundaries', () => {
  const initialContext = context(2); initialContext.record.payload.service_tier = 'fast';
  const pending = run([header, initialContext]);
  const futureTier = make(30, 'turn_context', { turn_id: turnKey, service_tier: 'ultrafast' });
  const future = run([futureTier], pending.carry);
  const earlier = run([receipt(25)], future.carry);
  assert.equal(earlier.rows[0].evidence.model, model);
  assert.equal(earlier.rows[0].evidence.effort, 'high');
  assert.equal(earlier.rows[0].evidence.tier, null);
  assert.equal(earlier.carry.modelAt, 2);
  assert.equal(earlier.carry.effortAt, 2);
  assert.equal(earlier.carry.tierAt, 30);
  assert.equal(run([receipt(31)], earlier.carry).rows[0].evidence.tier, 'ultrafast');
  const newSetting = make(30, 'event_msg', { type: 'thread_settings_applied', thread_id: owner,
    thread_settings: { service_tier: 'ultrafast' } });
  const settingFuture = run([newSetting], pending.carry);
  const settingEarlier = run([receipt(25)], settingFuture.carry);
  assert.equal(settingEarlier.rows[0].evidence.model, model);
  assert.equal(settingEarlier.rows[0].evidence.effort, 'high');
  assert.equal(settingEarlier.rows[0].evidence.tier, null);
});

test('future model settings do not erase an independent past tier setting for a new turn', () => {
  const known = run([header, settings(2)]);
  const modelOnly = make(40, 'event_msg', { type: 'thread_settings_applied', thread_id: owner,
    thread_settings: { model: 'unreviewed' } });
  const pending = run([modelOnly], known.carry);
  const result = run([context(30), receipt(31)], pending.carry);
  assert.equal(result.rows[0].evidence.model, model);
  assert.equal(result.rows[0].evidence.tier, 'fast');
  assert.equal(result.carry.settingsModelAt, 40);
  assert.equal(result.carry.settingsTierAt, 2);
});

test('v1 context time can prove its model at epoch zero but cannot fabricate independent tier or effort times', () => {
  const v1 = { threadKey: owner, turnKey, settingsModel: model, settingsTier: 'fast', model, tier: 'fast', effort: 'high',
    billingSurface: 'chatgpt_subscription', weeklyQuota: null, workForeign: false, factVersion: 1, contextAt: 0, settingsAt: 0 };
  const result = run([receipt(1)], v1);
  assert.equal(result.carry.factVersion, 2);
  assert.equal(Object.keys(result.carry).length, 18);
  assert.equal(result.rows[0].evidence.model, model);
  assert.equal(result.rows[0].evidence.tier, null);
  assert.equal(result.rows[0].evidence.effort, null);
  assert.equal(result.carry.modelAt, 0);
  assert.equal(result.carry.tierAt, null);
  assert.equal(result.carry.settingsTierAt, null);
});

test('context fields reject older writes and equal-time conflicts remain unknown until a later declaration', () => {
  const otherModel = 'gpt-6.2-sol';
  const both = createCodexSshObservationProjector({ modelIds: [model, otherModel] });
  const apply = (observations, carry = makeCarry()) => both({ observations, carry, sourceBinding, request: { workThrough: null } });
  const declared = (at, fields) => make(at, 'turn_context', { turn_id: turnKey, ...fields });
  const ordered = apply([header, declared(2, { service_tier: 'fast', effort: 'high' }),
    declared(10, { model: otherModel }), declared(1, { model }), receipt(20)]);
  assert.equal(ordered.rows[0].evidence.model, otherModel);
  assert.equal(ordered.carry.modelAt, 10);
  assert.equal(ordered.rows[0].evidence.tier, 'fast');
  assert.equal(ordered.rows[0].evidence.effort, 'high');
  for (const pair of [[otherModel, model], [model, otherModel]]) {
    const first = apply([header, declared(5, { service_tier: 'fast' }), declared(10, { model: pair[0] })]);
    const conflict = apply([declared(10, { model: pair[1] }), receipt(20)], first.carry);
    assert.equal(conflict.rows[0].evidence.model, null);
    assert.equal(conflict.carry.modelAt, 10);
    assert.equal(conflict.rows[0].evidence.tier, 'fast');
    const repeated = apply([declared(10, { model: pair[0] }), receipt(21)], conflict.carry);
    assert.equal(repeated.rows[0].evidence.model, null, 'same-time retries cannot select a winner from a conflict');
    const repaired = apply([declared(11, { model }), receipt(22)], repeated.carry);
    assert.equal(repaired.rows[0].evidence.model, model);
    assert.equal(repaired.rows[0].evidence.tier, 'fast');
  }
});

test('settings fields reject older writes and equal-time conflicts do not clear independent tier evidence', () => {
  const otherModel = 'gpt-6.2-sol';
  const both = createCodexSshObservationProjector({ modelIds: [model, otherModel] });
  const apply = (observations, carry = makeCarry()) => both({ observations, carry, sourceBinding, request: { workThrough: null } });
  const selected = (at, fields) => make(at, 'event_msg', { type: 'thread_settings_applied', thread_id: owner, thread_settings: fields });
  const declared = make(15, 'turn_context', { turn_id: turnKey, model: otherModel });
  const ordered = apply([header, selected(10, { model: otherModel }), selected(1, { model }),
    selected(2, { service_tier: 'fast' }), declared, receipt(20)]);
  assert.equal(ordered.carry.settingsModel, otherModel);
  assert.equal(ordered.carry.settingsModelAt, 10);
  assert.equal(ordered.rows[0].evidence.model, otherModel);
  assert.equal(ordered.rows[0].evidence.tier, 'fast');
  for (const pair of [[otherModel, model], [model, otherModel]]) {
    const first = apply([header, selected(5, { service_tier: 'fast' }), selected(10, { model: pair[0] })]);
    const conflict = apply([selected(10, { model: pair[1] })], first.carry);
    assert.equal(conflict.carry.settingsModel, null);
    assert.equal(conflict.carry.settingsModelAt, 10);
    assert.equal(conflict.carry.settingsTier, 'fast');
    assert.equal(conflict.carry.settingsTierAt, 5);
    const repeated = apply([selected(10, { model: pair[0] })], conflict.carry);
    assert.equal(repeated.carry.settingsModel, null);
    const repaired = apply([selected(11, { model })], repeated.carry);
    assert.equal(repaired.carry.settingsModel, model);
    assert.equal(repaired.carry.settingsTier, 'fast');
  }
});

test('tier and effort slots share ordering and conflict policy without masking the model', () => {
  const declared = (at, fields) => make(at, 'turn_context', { turn_id: turnKey, ...fields });
  const first = run([header, declared(2, { model }), declared(10, { service_tier: 'fast', effort: 'high' }),
    declared(1, { service_tier: 'ultrafast', effort: 'low' }), receipt(20)]);
  assert.deepEqual(first.rows[0].evidence, { model, tier: 'fast', effort: 'high', billingSurface: 'chatgpt_subscription', weeklyQuota: null });
  assert.equal(first.carry.tierAt, 10); assert.equal(first.carry.effortAt, 10);
  const conflict = run([declared(10, { service_tier: 'ultrafast', effort: 'low' }), receipt(21)], first.carry);
  assert.equal(conflict.rows[0].evidence.model, model);
  assert.equal(conflict.rows[0].evidence.tier, null);
  assert.equal(conflict.rows[0].evidence.effort, null);
  const repeated = run([declared(10, { service_tier: 'fast', effort: 'high' }), receipt(22)], conflict.carry);
  assert.equal(repeated.rows[0].evidence.tier, null); assert.equal(repeated.rows[0].evidence.effort, null);
  const repaired = run([declared(11, { service_tier: 'fast', effort: 'high' }), receipt(23)], repeated.carry);
  assert.equal(repaired.rows[0].evidence.model, model);
  assert.equal(repaired.rows[0].evidence.tier, 'fast'); assert.equal(repaired.rows[0].evidence.effort, 'high');
  const selected = (at, tier) => make(at, 'event_msg', { type: 'thread_settings_applied', thread_id: owner,
    thread_settings: { service_tier: tier } });
  const settings = run([header, selected(10, 'fast'), selected(1, 'ultrafast')]);
  assert.equal(settings.carry.settingsTier, 'fast'); assert.equal(settings.carry.settingsTierAt, 10);
  const settingsConflict = run([selected(10, 'ultrafast')], settings.carry);
  assert.equal(settingsConflict.carry.settingsTier, null);
  assert.equal(run([selected(10, 'fast')], settingsConflict.carry).carry.settingsTier, null);
  assert.equal(run([selected(11, 'fast')], settingsConflict.carry).carry.settingsTier, 'fast');
});

test('receipt-only projection retains malformed gaps and work replay emits only work', () => {
  const bad = receipt(3); bad.record.payload.usage = { ...usage, output_tokens: false };
  const foreign = receipt(4); foreign.record.payload.thread_id = parentKey;
  const result = run([header, context(2), bad, foreign, receipt(5)]);
  assert.equal(result.rejectedUsage, 1);
  assert.equal(result.rows.length, 1);
  const work = run([header, context(2), receipt(3), quota(4),
    make(5, 'event_msg', { type: 'task_complete', turn_id: turnKey, duration_ms: 2 })], makeCarry(), { workThrough: 200 });
  assert.deepEqual(work.rows, []); assert.deepEqual(work.quota, []);
  assert.equal(work.work.length, 1);
  const unknown = run([header, { end: 200, record: { type: 'invalid', timestamp: null, payload: null } }]);
  assert.equal(unknown.rejectedUsage, 1, 'unreadable evidence remains an explicit gap');
});

test('anonymous foreign work never borrows an own receipt or invalidates another proved turn', () => {
  const foreignTurn = projectedCodexIdentity('turn', 'synthetic-foreign-turn');
  const foreignWork = at => make(at, 'event_msg', { type: 'task_complete', turn_id: foreignTurn, duration_ms: 2 });
  const first = run([header, context(2), receipt(3), foreignWork(4),
    make(5, 'event_msg', { type: 'task_started', turn_id: foreignTurn }), receipt(6),
    make(7, 'event_msg', { type: 'task_complete', turn_id: turnKey, duration_ms: 4 })]);
  assert.equal(first.work.length, 1);
  assert.equal(first.work[0].taskKey, turnKey);
  assert.equal(first.rows.length, 2);
  assert.equal(first.rows[1].evidence.model, model);
  const copiedContext = context(3); copiedContext.record.payload.turn_id = foreignTurn;
  const second = run([header, make(2, 'session_meta', { id: parentKey }), copiedContext,
    receipt(4), foreignWork(5), make(6, 'event_msg', { type: 'task_complete', turn_id: turnKey, duration_ms: 2 })]);
  assert.equal(second.rows[0].evidence.model, null);
  assert.equal(second.work.length, 1);
  assert.equal(second.work[0].taskKey, turnKey);
});

test('local raw and opaque SSH records use the same owner, declaration and quota decisions', () => {
  const rawHeader = decodeCodexFactRecord({ type: 'session_meta', payload: { id: thread, forked_from_id: parent, auth_mode: 'chatgpt' } });
  const rawContext = decodeCodexFactRecord({ type: 'turn_context', timestamp: new Date(2).toISOString(),
    payload: { turn_id: turn, model, service_tier: 'fast', effort: 'high', content: 'synthetic-private' } });
  assert.deepEqual(codexSourceHeader(rawHeader.payload, { sourceOwner: thread, identityKey: value => projectedCodexIdentity('thread', value) }),
    codexSourceHeader(decodeCodexFactRecord(header.record).payload, { sourceOwner: owner }));
  assert.equal(codexRecordThreadOwnership({ thread_id: thread }, { owner, identityKey: value => projectedCodexIdentity('thread', value) }),
    codexRecordThreadOwnership({ thread_id: owner }, { owner }));
  const projectedContext = decodeCodexFactRecord({ ...rawContext, payload: { ...rawContext.payload, turn_id: turnKey } });
  const declaration = codexRolloutDeclaration(rawContext);
  assert.deepEqual({ ...declaration, turnId: projectedCodexIdentity('turn', declaration.turnId) }, codexRolloutDeclaration(projectedContext));
  const rawQuota = quota(3).record;
  assert.deepEqual(canonicalRateLimitSnapshot(rawQuota.payload.rate_limits),
    canonicalRateLimitSnapshot(decodeCodexFactRecord(rawQuota).payload.rate_limits));
});
