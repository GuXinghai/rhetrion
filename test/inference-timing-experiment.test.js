import { mkdtemp, writeFile } from "./helpers/windows-source-fixture.js";
import test from 'node:test';
import { appendFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { readFile, appendFile, symlink, rm, realpath } from "node:fs/promises";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createParser } from '../tools/reports/inference-timing/parser.mjs';
import { openStore, ingestFile, report } from '../tools/reports/inference-timing/store.mjs';
import { argumentsFor } from '../tools/reports/inference-timing/run.mjs';
import { createProtectedFixtureDirectory, grantSyntheticEveryoneRead } from './helpers/windows-owner-only-fixture.js';

const BASE = Date.parse('2026-09-01T12:00:00Z');
const key = Buffer.alloc(32, 7);
const rec = (ms, type, payload) => ({ timestamp: new Date(BASE + ms).toISOString(), type, payload });
const event = (ms, type, rest = {}) => rec(ms, 'event_msg', { type, turn_id: 'synthetic-turn', ...rest });
function fixture() {
  return [rec(0, 'session_meta', { id: 'synthetic-session' }),
    event(0, 'task_started'),
    rec(0, 'turn_context', { turn_id: 'synthetic-turn', model: 'gpt-6-astra', effort: 'high' }),
    event(1000, 'item_completed', { thread_id: 'synthetic-session', item: { type: 'Reasoning' }, started_at_ms: BASE, completed_at_ms: BASE + 1000 }),
    usage(1000, 'response-one', 100, 100),
    rec(201000, 'response_item', { type: 'function_call_output', output: 'synthetic tool result' }),
    event(202000, 'item_completed', { thread_id: 'synthetic-session', item: { type: 'AgentMessage' }, started_at_ms: BASE + 201000, completed_at_ms: BASE + 202000 }),
    usage(202000, 'response-two', 100, 200),
    event(202000, 'task_complete', { duration_ms: 202000, time_to_first_token_ms: 100 })];
}
function usage(ms, response, n, total) {
  return rec(ms, 'token_usage_record', { thread_id: 'synthetic-session', turn_id: 'synthetic-turn',
    response_id: response, usage: { output_tokens: n, reasoning_output_tokens: n / 2 },
    turn_token_usage: { output_tokens: total, reasoning_output_tokens: total / 2 } });
}
const lines = rows => rows.map(r => JSON.stringify(r) + '\n').join('');
const count = (ms, total, last) => rec(ms, 'event_msg', { type: 'token_count', info: {
  total_token_usage: { output_tokens: total, reasoning_output_tokens: total / 2 },
  last_token_usage: { output_tokens: last, reasoning_output_tokens: last / 2 },
} });
const output = (ms, type = 'function_call') => rec(ms, 'response_item', { type,
  internal_chat_message_metadata_passthrough: { turn_id: 'synthetic-turn', create_time: (BASE - 10000) / 1000 } });
function legacyFixture() {
  const x = fixture();
  return [x[0], count(0, 1000, 10), x[1], x[2], x[3], output(1000), x[5],
    count(201000, 1100, 100), x[6], output(202000), count(202000, 1200, 100), x[8]];
}
function parse(rows, options) {
  const result = []; const parser = createParser(key, null, t => result.push(t), options);
  rows.forEach((r, i) => parser.line(Buffer.from(JSON.stringify(r)), i + 1, false));
  return { result, parser };
}
test('excludes 200 seconds of tools and includes reasoning exactly once', () => {
  const t = parse(fixture()).result[0];
  assert.equal(t.tokens, 200); assert.equal(t.reasoning, 100);
  assert.equal(t.duration, 2000); assert.equal(t.tokens / (t.duration / 1000), 100);
  assert.equal(t.ttft, 100); assert.equal(t.responses, 2); assert.equal(t.quality, 'complete');
});
test('missing, overlapping, duplicate, conflicting and mixed evidence fails closed', () => {
  const cases = [
    x => x.splice(3, 1),
    x => { x[6].payload.started_at_ms = BASE + 500; },
    x => x.splice(5, 0, structuredClone(x[4])),
    x => { x[7].payload.turn_token_usage.output_tokens = 999; },
  ];
  for (const mutate of cases) { const x = fixture(); mutate(x); assert.equal(parse(x).result[0].duration, null); }
  const mixed = fixture();
  mixed.splice(6, 0, rec(201000, 'turn_context', { turn_id: 'synthetic-turn', model: 'gpt-5.6-luna', effort: 'high' }));
  const independent = parse(mixed).result[0];
  assert.equal(independent.model, null);
  assert.equal(independent.duration, 2000);
  assert.equal(independent.ttft, 100);
});
test('TTFT stays independent and missing TTFT does not become zero', () => {
  const x = fixture(); x.splice(3, 1); assert.equal(parse(x).result[0].ttft, 100);
  const y = fixture(); delete y.at(-1).payload.time_to_first_token_ms;
  assert.equal(parse(y).result[0].ttft, null); assert.equal(parse(y).result[0].duration, 2000);
});
test('a delayed task-complete log retains reconciled response measurements without validating full-turn duration', () => {
  const x=fixture();
  x.at(-1).timestamp=new Date(BASE+262000).toISOString();
  const [t]=parse(x).result;
  assert.equal(t.turn_duration,null);
  assert.equal(t.sample_duration,2000);
  assert.equal(t.sample_tokens,200);
  assert.equal(t.ttft,100);

  const impossible=structuredClone(x);
  impossible.at(-1).payload.time_to_first_token_ms=1200;
  assert.equal(parse(impossible).result[0].ttft,null);
  const wrongOrder=structuredClone(x);
  wrongOrder.at(-1).timestamp=new Date(BASE+200000).toISOString();
  assert.equal(parse(wrongOrder).result[0].sample_method,null);
  const duplicate=structuredClone(x);
  duplicate.splice(2,0,structuredClone(duplicate[1]));
  assert.equal(parse(duplicate).result[0].sample_method,null);
  assert.equal(parse(duplicate).result[0].ttft,null);
});
test('partial receipt coverage retains only the matching response numerator and duration', () => {
  const x = fixture(); x.splice(3, 1);
  const t = parse(x).result[0];
  assert.equal(t.duration, null); assert.equal(t.tokens, 200);
  assert.equal(t.sample_method, 'receipt'); assert.equal(t.sample_tokens, 100);
  assert.equal(t.sample_duration, 1000); assert.equal(t.sample_reasoning, 50);
  assert.equal(t.sample_responses, 1); assert.equal(t.sample_total_responses, 2);
});
test('unattributed model items cannot shorten a modern response window', () => {
  for (const turn_id of [undefined, 'orphan-turn']) {
    const x = fixture(); const orphan = structuredClone(x[3]); orphan.payload.turn_id = turn_id;
    x.splice(3, 0, orphan);
    const t = parse(x).result[0];
    assert.equal(t.duration, null); assert.equal(t.sample_tokens, 100);
    assert.equal(t.sample_duration, 1000);
  }
});
test('partial windows still require unique identities, reconciliation and stable attribution', () => {
  for (const mutate of [
    x => x.splice(5, 0, structuredClone(x[4])),
    x => { x[7].payload.turn_token_usage.output_tokens = 999; },
  ]) {
    const x = fixture(); mutate(x);
    assert.equal(parse(x).result[0].sample_duration, null);
  }
});
test('legacy endpoints exclude delayed tool waits and ignore create_time', () => {
  const t = parse(legacyFixture()).result[0];
  assert.equal(t.duration, null); assert.equal(t.sample_method, 'legacy');
  assert.equal(t.sample_tokens, 200); assert.equal(t.sample_reasoning, 100);
  assert.equal(t.sample_duration, 2000); assert.equal(t.sample_responses, 2);
  assert.equal(t.sample_total_responses, 2); assert.equal(t.ttft, 100);
});
test('legacy snapshots repeat without duplicating responses and unmatched windows exclude their tokens', () => {
  const x = legacyFixture(); x.splice(8, 0, count(201000, 1100, 100));
  assert.equal(parse(x).result[0].sample_tokens, 200);
  for (const mutate of [
    x => { x[7].payload.info.last_token_usage.output_tokens = 98; },
    x => { delete x[4].payload.started_at_ms; },
    x => { x[5].payload.internal_chat_message_metadata_passthrough.turn_id = 'different-turn'; },
    x => x.splice(6, 0, output(1500, 'unknown_model_output')),
    x => x.splice(1, 1), // Missing prior cumulative baseline excludes first response.
  ]) {
    const y = legacyFixture(); mutate(y); const t = parse(y).result[0];
    assert.equal(t.sample_tokens, 100); assert.equal(t.sample_duration, 1000);
    assert.equal(t.sample_responses, 1);
  }
});
test('legacy counter resets and model output after tool results cannot create false speed', () => {
  const x = legacyFixture(); x[7] = count(201000, 900, 100); x[10] = count(202000, 1000, 100);
  assert.equal(parse(x).result[0].sample_tokens, 100);
  const y = legacyFixture(); y.splice(7, 0, output(201000));
  assert.equal(parse(y).result[0].sample_tokens, 100);
});
test('legacy mirror never rescues rejected modern usage or double counts modern receipts', () => {
  const x = legacyFixture(); x.splice(6, 0, usage(1000, 'response-one', 100, 100));
  const t = parse(x).result[0];
  assert.equal(t.sample_method, 'receipt'); assert.equal(t.sample_tokens, 100);
  const y = legacyFixture(); const invalid = usage(1000, 'response-one', 100, 100);
  delete invalid.payload.response_id; y.splice(6, 0, invalid);
  assert.equal(parse(y).result[0].sample_duration, null);
});
test('legacy token counts with concurrent active turns stay unattributed', () => {
  const x = legacyFixture(); x.splice(4, 0, event(0, 'task_started', { turn_id: 'parallel-turn' }));
  assert.equal(parse(x).result[0].sample_duration, null);
});
test('legacy cannot absorb orphan modern usage or transient concurrent-turn windows', () => {
  const x = legacyFixture(); const orphan = usage(1000, 'orphan-response', 100, 100);
  orphan.payload.turn_id = 'orphan-turn'; x.splice(6, 0, orphan);
  assert.equal(parse(x).result[0].sample_duration, null);
  const y = legacyFixture();
  y.splice(6, 0, event(1100, 'task_started', { turn_id: 'parallel-turn' }),
    event(1200, 'turn_aborted', { turn_id: 'parallel-turn' }));
  assert.equal(parse(y).result[0].sample_tokens, 100);
});
test('unattributed model changes invalidate pending attribution and missing baseline counts as uncovered', () => {
  const x = legacyFixture();
  x.splice(6, 0, rec(1100, 'turn_context', { model: 'gpt-5.6-luna', effort: 'high' }));
  const t = parse(x).result[0];
  assert.equal(t.sample_duration, 2000); assert.equal(t.model, null);
  const y = legacyFixture(); y.splice(1, 1);
  const partial = parse(y).result[0];
  assert.equal(partial.sample_responses, 1); assert.equal(partial.sample_total_responses, 2);
});
test('oversized timing and malformed records invalidate timing; oversized tool content is ignored', () => {
  for (const type of ['timing', 'malformed', 'tool']) {
    const result = []; const p = createParser(key, null, t => result.push(t));
    fixture().forEach((r, i) => {
      p.line(Buffer.from(JSON.stringify(r)), i, false);
      if (i === 3) p.line(Buffer.from(type === 'tool' ? JSON.stringify(rec(1000, 'response_item', {}))
        : type === 'malformed' ? '{"type":"token_usage_record",' : '{'), 33, type !== 'malformed');
    });
    assert.equal(result[0].duration, type === 'tool' ? 2000 : null);
  }
});
test('forks are excluded and retained fields contain no raw identities or item content', () => {
  const x = fixture(); x[0].payload.forked_from_id = 'synthetic-parent'; assert.equal(parse(x).result.length, 0);
  const y = fixture(); y[3].payload.item.text = 'PRIVATE_SENTINEL';
  const { result, parser } = parse(y);
  assert.doesNotMatch(JSON.stringify({ result, state: parser.state() }), /PRIVATE_SENTINEL|synthetic-session|synthetic-turn|response-one/);
});
test('a bound SSH fork needs own response evidence, same-turn model and own speed settings', () => {
  const x=fixture();
  Object.assign(x[0].payload,{forked_from_id:'synthetic-parent',ssh_source_owner:true});
  x.splice(1,0,rec(0,'session_meta',{id:'synthetic-parent',ssh_source_owner:false}),
    event(0,'thread_settings_applied',{thread_id:'synthetic-parent',thread_settings:{service_tier:'fast'}}),
    event(0,'thread_settings_applied',{thread_id:'synthetic-session',thread_settings:{service_tier:'default'}}));
  const options={boundSshSource:true, sourceOwner:'synthetic-session'};
  assert.equal(parse(x).result.length,0,'raw local input cannot self-authorize a fork');
  const [verified]=parse(x,options).result;
  assert.equal(verified.sample_tokens,200);
  assert.equal(verified.speed_mode,'standard');
  assert.equal(verified.ttft,100);
  const unbound=structuredClone(x);
  unbound[0].payload.ssh_source_owner=false;
  assert.equal(parse(unbound,{boundSshSource:true}).result.length,0);
  assert.equal(parse(unbound,options).result.length,1,'payload flags cannot override adapter ownership');
  const inherited=structuredClone(x);
  inherited.splice(3,1);
  assert.equal(parse(inherited,options).result[0].speed_mode,'unknown');
  const mismatched=structuredClone(x);
  mismatched.find(record=>record.type==='token_usage_record').payload.thread_id='synthetic-parent';
  assert.equal(parse(mismatched,options).result.length,0);
  const noModel=x.filter(record=>record.type!=='turn_context');
  assert.equal(parse(noModel,options).result.length,0);
});

test('a locally bound fork accepts only its own receipts and context without trusting payload owner flags', () => {
  const rows = fixture();
  rows[0].payload.forked_from_id = 'synthetic-parent';
  const options = { sourceOwner: 'synthetic-session' };
  const [turn] = parse(rows, options).result;
  assert.equal(turn.tokens, 200);
  assert.equal(turn.sample_tokens, 200);
  assert.equal(turn.ttft, 100);
  assert.equal(turn.turn_duration, 202000);
  const copied = structuredClone(rows);
  copied[0].payload.ssh_source_owner = true;
  assert.equal(parse(copied).result.length, 0, 'payload cannot authorize local ownership');
  assert.equal(parse(copied, { sourceOwner: 'synthetic-parent' }).result.length, 0);
  const foreign = structuredClone(rows);
  foreign.find(record => record.type === 'token_usage_record').payload.thread_id = 'synthetic-parent';
  assert.equal(parse(foreign, options).result.length, 0);
  assert.equal(parse(rows.filter(record => record.type !== 'turn_context'), options).result.length, 0);
  const legacyOnly = legacyFixture();
  legacyOnly[0].payload.forked_from_id = 'synthetic-parent';
  assert.equal(parse(legacyOnly, options).result.length, 0, 'copied cumulative totals cannot prove fork usage');
  const inherited = structuredClone(rows);
  inherited.splice(1, 0, rec(0, 'session_meta', { id: 'synthetic-parent', model_provider: 'synthetic-api' }),
    event(0, 'thread_settings_applied', { thread_id: 'synthetic-parent', thread_settings: { service_tier: 'fast' } }));
  const [ownedAfterCopy] = parse(inherited, options).result;
  assert.equal(ownedAfterCopy.tokens, 200);
  assert.equal(ownedAfterCopy.speed_mode, 'unknown', 'copied settings cannot label the child');
  assert.equal(ownedAfterCopy.model, 'gpt-6-astra');
});

test('a bound fork retains independent latency and completed-turn duration when receipt windows are absent', () => {
  const rows = fixture().filter(record => record.payload.type !== 'item_completed');
  rows[0].payload.forked_from_id = 'synthetic-parent';
  const [turn] = parse(rows, { sourceOwner: 'synthetic-session' }).result;
  assert.equal(turn.tokens, 200);
  assert.equal(turn.responses, 2);
  assert.equal(turn.duration, null);
  assert.equal(turn.sample_method, null);
  assert.equal(turn.ttft, 100);
  assert.equal(turn.turn_duration, 202000);
  assert.equal(turn.quality, 'window_endpoint');
  const projected = structuredClone(rows);
  projected[0].payload.ssh_source_owner = true;
  const [remote] = parse(projected, { boundSshSource: true, sourceOwner: 'synthetic-session' }).result;
  for (const field of ['tokens', 'responses', 'duration', 'sample_method', 'ttft', 'turn_duration', 'quality'])
    assert.equal(remote[field], turn[field]);
});
async function setup(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'timing-test-'));
  let store;
  t.after(async () => { try { store?.close(); } finally { await rm(root, { recursive: true, force: true }); } });
  const dir = join(root, 'protected');
  createProtectedFixtureDirectory(dir);
  const file = join(dir, 'synthetic.jsonl'); await writeFile(file, lines(fixture()), { mode: 0o600 });
  store = await openStore(join(dir, 'out'));
  return { dir, file, store };
}
test('incremental restart equals cold scan; unchanged scan reads no rollout bytes', async t => {
  const { file, store } = await setup(t);
  const x = fixture(); await writeFile(file, lines(x.slice(0, 5)));
  await ingestFile(store, file); assert.equal(report(store).turns.length, 0);
  await appendFile(file, lines(x.slice(5))); await ingestFile(store, file);
  assert.equal(report(store).turns[0].duration, 2000);
  assert.equal((await ingestFile(store, file)).bytes, 0);
  const data = report(store); await ingestFile(store, file); assert.deepEqual(report(store), data);
});
test('partial trailing line is deferred, then read exactly once', async t => {
  const { file, store } = await setup(t); const text = lines(fixture());
  await writeFile(file, text.slice(0, -12)); await ingestFile(store, file);
  assert.equal(report(store).turns.length, 0);
  assert.equal((await ingestFile(store, file)).bytes, 0);
  await appendFile(file, text.slice(-12)); await ingestFile(store, file);
  assert.equal(report(store).turns.length, 1);
});
test('unfinished reconstruction survives closing and reopening the database', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'timing-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'protected');
  createProtectedFixtureDirectory(dir);
  const file = join(dir, 'synthetic.jsonl'), output = join(dir, 'out');
  const x = fixture(); await writeFile(file, lines(x.slice(0, 5)), { mode: 0o600 });
  const first = await openStore(output);
  try { await ingestFile(first, file); } finally { first.close(); }
  await appendFile(file, lines(x.slice(5)));
  const second = await openStore(output);
  try { await ingestFile(second, file); assert.equal(report(second).turns[0].duration, 2000); }
  finally { second.close(); }
});
test('unbounded active turns cannot grow pending state without limit', () => {
  const parser = createParser(key, null, () => {});
  parser.line(Buffer.from(JSON.stringify(fixture()[0])), 1, false);
  for (let i = 0; i < 1000; i++) parser.line(Buffer.from(JSON.stringify(event(i, 'task_started', { turn_id: `synthetic-${i}` }))), i + 2, false);
  assert.ok(Object.keys(parser.state().turns).length <= 8);
  assert.ok(Buffer.byteLength(JSON.stringify(parser.state())) <= 128 * 1024);
  assert.ok(parser.state().diagnostics.capacity > 0);
});
test('cancellation rolls back both rows and checkpoint and can retry', async t => {
  const { file, store } = await setup(t); const controller = new AbortController();
  await assert.rejects(ingestFile(store, file, { signal: controller.signal, onReadLine: () => controller.abort() }), /cancelled/);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM source').get().n, 0);
  assert.equal(report(store).turns.length, 0);
  await ingestFile(store, file); assert.equal(report(store).turns.length, 1);
});
test('source rewrites preserve the last good result until bounded replay completes', async t => {
  const { file, store } = await setup(t); await ingestFile(store, file);
  const before = report(store);
  const changed = fixture(); changed[4].payload.usage.output_tokens = 200;
  changed[4].payload.turn_token_usage.output_tokens = 200;
  changed[7].payload.turn_token_usage.output_tokens = 300;
  await writeFile(file, lines(changed));
  await ingestFile(store, file, { maxBytes: 128 });
  assert.deepEqual(report(store).turns, before.turns);
  assert.equal(store.db.prepare('SELECT rebuild_kind FROM source').get().rebuild_kind, 'source');
  await ingestFile(store, file);
  assert.equal(report(store).turns[0].tokens, 300);
});
test('duplicate physical source does not duplicate logical turn', async t => {
  const { dir, file, store } = await setup(t); await ingestFile(store, file);
  const copy = join(dir, 'copy.jsonl'); await writeFile(copy, await readFile(file), { mode: 0o600 });
  await ingestFile(store, copy); assert.equal(report(store).turns.length, 1);
});
test('conflicting duplicate invalidates the measurement', async t => {
  const { dir, file, store } = await setup(t); await ingestFile(store, file);
  const x = fixture(); x.at(-1).payload.time_to_first_token_ms = 200;
  const copy = join(dir, 'conflict.jsonl'); await writeFile(copy, lines(x), { mode: 0o600 });
  await ingestFile(store, copy);
  const rows = report(store).turns;
  assert.equal(rows.length, 1); assert.equal(rows[0].quality, 'conflicting_duplicate');
  assert.equal(rows[0].duration, null); assert.equal(rows[0].ttft, null);
  assert.equal(rows[0].sample_duration, null); assert.equal(rows[0].sample_method, null);
});
test('oversized lines resume across budgets and later turns remain readable', async t => {
  const { file, store } = await setup(t);
  const x = fixture(); const huge = JSON.stringify(rec(0, 'response_item', { text: 'x'.repeat(3 * 1024 ** 2) })) + '\n';
  await writeFile(file, lines(x.slice(0, 1)) + huge + lines(x.slice(1)));
  let calls = 0, receipt;
  do { receipt = await ingestFile(store, file, { maxBytes: 1024 ** 2 }); calls++; } while (receipt.remaining && calls < 10);
  assert.ok(calls < 10); assert.equal(report(store).turns[0].duration, 2000);
});
test('failed source validation charges the attempted range', async t => {
  const { file, store } = await setup(t); let changed = false;
  const size = Buffer.byteLength(lines(fixture()));
  await assert.rejects(ingestFile(store, file, { onReadLine: () => {
    if (!changed) { changed = true; appendFileSync(file, '\n'); }
  } }), e => e.message === 'source_changed' && e.attemptedBytes === size);
  assert.equal(report(store).turns.length, 0);
});
test('unknown schema, unsafe permissions and symlinks are refused', async t => {
  const { dir, file, store } = await setup(t);
  store.db.exec('PRAGMA user_version=999');
  await assert.rejects(openStore(join(dir, 'out')), /incompatible_database/);
  grantSyntheticEveryoneRead(join(dir, 'out'));
  await assert.rejects(openStore(join(dir, 'out')), { code: 'security_policy' });
  const link = join(dir, 'link.jsonl'); await symlink(file, link); await assert.rejects(ingestFile(store, link));
});
test('method-1 experiment database is preserved and refused by the new writer', async t => {
  const { dir, store } = await setup(t);
  store.db.exec('PRAGMA user_version=1');
  await assert.rejects(openStore(join(dir, 'out')), /incompatible_database/);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
});
test('legacy reconstruction persists scalar windows across close and reopen', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'timing-legacy-restart-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'protected');
  createProtectedFixtureDirectory(dir);
  const file = join(dir, 'synthetic.jsonl'), out = join(dir, 'out'), rows = legacyFixture();
  await writeFile(file, lines(rows.slice(0, 6)), { mode: 0o600 });
  const first = await openStore(out);
  try { await ingestFile(first, file); } finally { first.close(); }
  await appendFile(file, lines(rows.slice(6)));
  const second = await openStore(out);
  try {
    await ingestFile(second, file);
    const r = report(second).turns[0];
    assert.equal(r.sample_tokens, 200); assert.equal(r.sample_duration, 2000);
    assert.doesNotMatch(JSON.stringify(report(second)), /synthetic-turn|synthetic-session|create_time/);
  } finally { second.close(); }
});
test('busy database leaves prior result and cursor intact', async t => {
  const { file, store } = await setup(t); const other = new DatabaseSync(store.file);
  try {
    other.exec('BEGIN IMMEDIATE'); await assert.rejects(ingestFile(store, file), /locked/);
    assert.equal(report(store).turns.length, 0); other.exec('ROLLBACK');
    await ingestFile(store, file); assert.equal(report(store).turns.length, 1);
  } finally { other.close(); }
});
test('CLI refuses unknown options and unbounded budgets', () => {
  assert.throws(() => argumentsFor(['--unknown']));
  assert.throws(() => argumentsFor(['--root', '.', '--output', '.', '--since', '2026-09-01', '--max-bytes', '-1']));
});

test('expanded scan file limit remains explicitly bounded', () => {
  const base = ['--root', '.', '--output', '.', '--since', '2026-08-10'];
  assert.equal(argumentsFor([...base, '--max-files', '5000'])['max-files'], 5000);
  assert.equal(argumentsFor([...base, '--max-files', '50000'])['max-files'], 50000);
  assert.throws(() => argumentsFor([...base, '--max-files', '50001']));
});

test('all-history mode removes date filtering explicitly and rejects ambiguous dates', () => {
  const base = ['--root', '.', '--output', '.', '--all'];
  assert.equal(argumentsFor(base).all, true);
  assert.throws(() => argumentsFor([...base, '--since', '2026-08-10']));
  assert.throws(() => argumentsFor(['--root', '.', '--output', '.']));
});
