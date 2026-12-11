import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { codexSourceHeader, codexRecordThreadOwnership, codexRolloutDeclaration,
  codexReceiptUsage, parseCodexFactLine, parseCodexLocalFactLine, codexLocalContextFor,
  codexLegacyUsageEligible, codexDeclarationAppliesAt, mergeCodexDeclarationField,
  projectCodexModelDeclaration } from '../src/providers/codex/source-facts.js';
import { canonicalRateLimitSnapshot, extractToolObservations } from '../src/providers/codex/log-normalization.js';
import { classifySessionSurface } from '../src/providers/codex/surface-classification.js';
import { codexResponseIdentity } from '../src/providers/codex/rollout-identity.js';

const at = '2026-12-01T00:00:00Z';
const line = (type, payload) => JSON.stringify({ type, timestamp: at, payload });

test('adapter owner binding cannot be self-granted or replaced by copied API metadata', () => {
  const payload = { id: 'synthetic-child', forked_from_id: 'synthetic-parent', ssh_source_owner: true };
  assert.equal(codexSourceHeader(payload).bound, false);
  const own = codexSourceHeader(payload, { sourceOwner: 'synthetic-child' });
  assert.equal(own.status, 'owner');
  assert.equal(own.bound, true);
  const copy = codexSourceHeader({ id: 'synthetic-parent', auth_mode: 'api_key' },
    { owner: own.owner, sourceOwner: 'synthetic-child' });
  assert.equal(copy.status, 'copied');
  assert.equal(copy.owner, own.owner);
  assert.equal(copy.api, false);
  assert.equal(codexSourceHeader(payload, { sourceOwner: 'synthetic-other' }).status, 'mismatch');
});

test('thread evidence preserves missing, foreign and contradictory settings ownership', () => {
  const controls = { owner: 'synthetic-child' };
  assert.equal(codexRecordThreadOwnership({}, controls), 'unattributed');
  assert.equal(codexRecordThreadOwnership({ thread_id: 'synthetic-parent' }, controls), 'foreign');
  assert.equal(codexRecordThreadOwnership({ thread_settings: { thread_id: 'synthetic-child' } }, controls), 'own');
  assert.equal(codexRecordThreadOwnership({ thread_id: 'synthetic-child',
    thread_settings: { thread_id: 'synthetic-parent' } }, controls), 'conflict');
  const record = payload => ({ type: 'turn_context', timestamp: at, payload });
  assert.equal(codexRolloutDeclaration(record({ thread_id: 'synthetic-parent', model: 'gpt-6.2-astra' }), controls), null);
  assert.equal(codexRolloutDeclaration(record({ model: 'gpt-6.2-astra' }), controls).model.value, 'gpt-6.2-astra');
  const conflict = parseCodexFactLine(line('turn_context', { thread_id: 'synthetic-child',
    thread_settings: { thread_id: 'synthetic-parent', private: 'PRIVATE_SENTINEL' } }));
  assert.equal(codexRolloutDeclaration(conflict, controls), null);
  assert.doesNotMatch(JSON.stringify(conflict), /PRIVATE_SENTINEL/);
  const tool = parseCodexFactLine(line('response_item', { thread_id: 'synthetic-parent',
    turn_id: 'synthetic-turn', type: 'function_call', arguments: 'PRIVATE_SENTINEL' }));
  assert.equal(codexRecordThreadOwnership(tool.payload, controls), 'foreign');
  assert.doesNotMatch(JSON.stringify(tool), /PRIVATE_SENTINEL|arguments/);
});

test('a declaration applies only from its observed time, including epoch zero', () => {
  assert.equal(codexDeclarationAppliesAt(0, 0), true);
  assert.equal(codexDeclarationAppliesAt(10, 20), true);
  for (const [declared, atMs] of [[20, 10], [null, 10], [NaN, 10], [0, null], [0, Infinity]]) {
    assert.equal(codexDeclarationAppliesAt(declared, atMs), false);
  }
});

test('declaration fields merge independently without borrowing omission time or choosing an equal-time winner', () => {
  const observed = value => ({ status: 'observed', value });
  const prior = { value: 'model-b', atMs: 10 };
  assert.deepEqual(mergeCodexDeclarationField(prior, { status: 'omitted' }, 30), prior);
  assert.deepEqual(mergeCodexDeclarationField(prior, observed('model-a'), 1), prior);
  const conflict = mergeCodexDeclarationField(prior, observed('model-a'), 10);
  assert.deepEqual(conflict, { value: null, atMs: 10 });
  assert.deepEqual(mergeCodexDeclarationField(conflict, observed('model-a'), 10), conflict);
  assert.deepEqual(mergeCodexDeclarationField(conflict, observed('model-a'), 11), { value: 'model-a', atMs: 11 });
  assert.deepEqual(mergeCodexDeclarationField(prior, { status: 'cleared' }, 11), { value: null, atMs: 11 });
});

test('closed decoder strips content while preserving tools and surface classification', () => {
  const raw = { type: 'custom_tool_call', name: 'exec',
    input: 'functions.shell_command({command:"PRIVATE_SENTINEL"}); functions.apply_patch({patch:"PRIVATE_SENTINEL"})' };
  const projected = parseCodexFactLine(line('response_item', raw));
  assert.deepEqual(extractToolObservations(projected.payload), extractToolObservations(raw));
  assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_SENTINEL|functions|input|name/);
  const header = { id: 'synthetic-child', thread_source: { source: 'subagent' },
    cwd: 'PRIVATE_SENTINEL', developer_instructions: 'PRIVATE_SENTINEL' };
  const meta = parseCodexFactLine(line('session_meta', header));
  assert.deepEqual(classifySessionSurface(meta.payload), classifySessionSurface(header));
  assert.doesNotMatch(JSON.stringify(meta), /PRIVATE_SENTINEL|developer_instructions|cwd/);
});

test('local directory evidence is a separate transient channel, including malformed clears', () => {
  const raw = line('turn_context', { model: 'gpt-6.2-astra', cwd: 'C:\\synthetic-private-project' });
  const publicFact = parseCodexFactLine(raw), localFact = parseCodexLocalFactLine(raw);
  assert.deepEqual(codexLocalContextFor(publicFact.payload), {});
  assert.deepEqual(codexLocalContextFor(localFact.payload), { cwd: 'C:\\synthetic-private-project' });
  assert.doesNotMatch(JSON.stringify(localFact), /synthetic-private-project|cwd/);
  assert.equal(codexLocalContextFor(false), null);
  assert.equal(codexLocalContextFor(null), null);
});

test('unrecognized private model subjects reach only the keyed export projector and never serialized facts', () => {
  const subject = 'PRIVATE_SENTINEL /synthetic/private/model';
  const fact = parseCodexFactLine(line('turn_context', { model: subject }));
  const fingerprint = 'model:v1:' + createHash('sha256').update(subject).digest('hex');
  assert.equal(fact.payload.model, false);
  assert.doesNotMatch(JSON.stringify(fact), /PRIVATE_SENTINEL|synthetic\/private/);
  assert.deepEqual(projectCodexModelDeclaration(fact.payload, value => {
    assert.equal(value, subject);
    return { modelId: 'unknown', modelRecognition: 'unrecognized', modelFingerprint: fingerprint };
  }), { modelId: 'unknown', modelRecognition: 'unrecognized', modelFingerprint: fingerprint });
  assert.equal(projectCodexModelDeclaration({ model: subject }, () => { throw new Error('must not project forged metadata'); }), undefined);
  assert.equal(projectCodexModelDeclaration(parseCodexFactLine(line('turn_context', {})).payload, () => null), undefined);
  assert.throws(() => projectCodexModelDeclaration(fact.payload, value => value), /codex_model_projection_invalid/);
});

test('quota projection preserves reviewed windows and rejects malformed observation shapes', () => {
  const limits = { plan_type: 'pro', primary: { used_percent: 61, window_minutes: 10080, resets_at: 1800000000 },
    private_body: 'PRIVATE_SENTINEL' };
  const fact = parseCodexFactLine(line('event_msg', { type: 'token_count', rate_limits: limits }));
  assert.deepEqual(canonicalRateLimitSnapshot(fact.payload.rate_limits), canonicalRateLimitSnapshot(limits));
  assert.doesNotMatch(JSON.stringify(fact), /PRIVATE_SENTINEL|private_body/);
  const invalid = parseCodexFactLine(line('event_msg', { type: 'token_count', rate_limits: { primary: { used_percent: 'bad' } } }));
  assert.equal(canonicalRateLimitSnapshot(invalid.payload.rate_limits), null);
  assert.throws(() => parseCodexFactLine('{"type":"token_usage_record",'), SyntaxError);
  assert.throws(() => parseCodexFactLine('{"PRIVATE_SENTINEL":'), error =>
    error instanceof SyntaxError && error.message === 'codex_rollout_record_invalid');
});

test('declarations and usage preserve absence without inventing observed zero', () => {
  const declaration = value => codexRolloutDeclaration(parseCodexFactLine(line('turn_context', value)));
  assert.equal(declaration({}).model.status, 'omitted');
  assert.equal(declaration({ model: null }).model.status, 'cleared');
  assert.equal(declaration({ model: false }).model.status, 'malformed');
  assert.equal(declaration({ service_tier: null }).tier.rawTier, null);
  const quantity = { input_tokens: 100, cached_input_tokens: 80,
    output_tokens: 10, reasoning_output_tokens: 4, total_tokens: 110 };
  assert.equal(codexReceiptUsage(quantity).cacheWriteAssumedZero, true);
  assert.equal(codexReceiptUsage({ ...quantity, cache_write_input_tokens: 0 }).cacheWriteAssumedZero, false);
  assert.equal(codexReceiptUsage({ ...quantity, total_tokens: 111 }).status, 'invalid');
  assert.equal(codexReceiptUsage({ output_tokens: 10 }).status, 'invalid');
});

test('legacy proof and response identity do not depend on a model label or display time', () => {
  assert.equal(codexLegacyUsageEligible({ inlineFork: true, ownContextSeen: true }), false);
  assert.equal(codexLegacyUsageEligible({ inlineFork: true, parentProof: true, ownContextSeen: true }), true);
  assert.equal(codexLegacyUsageEligible({ inlineFork: true, parentProof: true, ownContextSeen: true, replayed: true }), false);
  const thread = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', response = 'synthetic-response';
  const expected = createHash('sha256').update('codex-response-usage/v1\0')
    .update(JSON.stringify([thread, response])).digest('hex');
  assert.equal(codexResponseIdentity(thread, response), expected);
  assert.notEqual(codexResponseIdentity(thread.toLowerCase(), response), expected);
});
