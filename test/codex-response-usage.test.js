import { mkdtemp, mkdir, writeFile } from "./helpers/windows-source-fixture.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile, appendFile, copyFile, rename, stat, rm } from "node:fs/promises";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResponseUsagePlan, RESPONSE_MODEL_RECOVERY_VERSION } from '../src/providers/codex/logs.js';
import { extractRolloutUsage } from '../src/local-index-extract.js';
import { localCodexLogScanner } from '../src/local-codex-runtime.js';
import { refreshCodexHome, withReadOnlyStore } from './helpers/local-index-rollout-store.js';
import {
  openLocalIndexStore, createLocalIndexWriter, EVENT_FLAG_RESPONSE_USAGE,
  LOCAL_INDEX_PARSER_VERSION, reasoningEffortOrdinal,
} from '../src/local-index-store.js';
import { assertSameFacts, v2Facts } from './helpers/local-index-facts.js';

const at = n => new Date(Date.UTC(2026, 8, 3, 12, 0, n)).toISOString();
const raw = (n = 1) => ({ input_tokens: 100 * n, cached_input_tokens: 80 * n,
  cache_write_input_tokens: 0, output_tokens: 10 * n, reasoning_output_tokens: 4 * n, total_tokens: 110 * n });
const rec = (n, type, payload) => ({ timestamp: at(n), type, payload });
const meta = rec(0, 'session_meta', { id: '10000000-0000-4000-8000-000000000001' });
const context = rec(0, 'turn_context', { turn_id: 'synthetic-turn', model: 'gpt-6.1-sol', service_tier: 'default' });
const response = (n, id, count) => rec(n, 'token_usage_record', {
  thread_id: meta.payload.id, turn_id: context.payload.turn_id, response_id: id,
  usage: raw(), turn_token_usage: raw(count), thread_token_usage: raw(count) });
const legacy = (n, count) => rec(n, 'event_msg', { type: 'token_count',
  info: { last_token_usage: raw(), total_token_usage: raw(count) } });
const plan = records => {
  const p = createResponseUsagePlan({ identityKey: s => createHash('sha256').update(s).digest('hex') });
  records.forEach((r, i) => p.observe(r, i));return p.finish();
};
async function fixture(records) {
  const root = await mkdtemp(join(tmpdir(), 'codex-response-'));
  await mkdir(join(root, 'sessions'));
  const path = join(root, 'sessions', 'rollout-2026-09-03T12-00-00-10000000-0000-4000-8000-000000000001.jsonl');
  await writeFile(path, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return { root, path };
}

test('response identities distinguish identical calls and suppress both legacy spend and repeated copies', () => {
  const a = response(2, 'synthetic-a', 1), b = response(4, 'synthetic-b', 2);
  const r = plan([meta, context, legacy(1, 1), a, legacy(3, 2), b, a,
    rec(5, 'compacted', { latest_token_usage_record: b.payload })]);
  assert.equal(r.diagnostics.responses, 2);assert.equal(r.diagnostics.duplicateResponses, 1);
  assert(r.suppressLegacyAt(2));assert(r.suppressLegacyAt(4));
  assert.notEqual(r.responseAt(3).key, r.responseAt(5).key);
  assert.equal(r.responseAt(6), null);
  assert(!JSON.stringify(r.responseAt(3)).includes('synthetic-'));
});

test('foreign context cannot label an own response while anonymous legacy context remains usable', () => {
  const foreign = { ...context, payload: { ...context.payload,
    thread_id: '20000000-0000-4000-8000-000000000002', model: 'gpt-6.2-astra' } };
  const ownResponse = response(2, 'synthetic-own-response', 1);
  const selection = plan([meta, foreign, ownResponse]);
  assert.equal(selection.responseAt(2).model, null);
  assert.deepEqual(selection.responseAt(2).raw, raw());
  assert.equal(selection.threadOwnership(foreign), 'foreign');
  assert.equal(selection.declaration(foreign), null);
  assert.equal(plan([meta, context, ownResponse]).responseAt(2).model, context.payload.model);
});

test('same-turn sparse declarations retain independent model and tier evidence', () => {
  const sparse = rec(1, 'turn_context', { turn_id: context.payload.turn_id, service_tier: 'fast' });
  const receipt = response(3, 'synthetic-sparse-response', 1);
  const result = plan([meta, context, sparse, receipt]).responseAt(3);
  assert.equal(result.model, context.payload.model);
  assert.equal(result.requestTier.rawTier, 'fast');
  const modelOnly = rec(2, 'turn_context', { turn_id: context.payload.turn_id, model: context.payload.model });
  assert.equal(plan([meta, context, sparse, modelOnly, receipt]).responseAt(4).requestTier.rawTier, 'fast');
  const older = { ...modelOnly, timestamp: at(0), payload: { ...modelOnly.payload, model: 'gpt-6.2-astra' } };
  const conflict = plan([meta, context, older, receipt]).responseAt(3);
  assert.equal(conflict.model, null);
  assert.deepEqual(conflict.raw, raw());
  assert.equal(conflict.requestTier.rawTier, 'default', 'a model conflict leaves independently captured tier usable');
  const unknown = rec(1, 'turn_context', { turn_id: context.payload.turn_id, model: null, service_tier: 'fast' });
  const independent = plan([meta, unknown, receipt]).responseAt(2);
  assert.equal(independent.model, null);
  assert.equal(independent.requestTier.rawTier, 'fast');
});

test('foreign legacy events cannot change the response turn or its reconciliation baseline', () => {
  const ownResponse = response(3, 'synthetic-after-foreign', 1);
  const copiedCount = legacy(1, 50);
  copiedCount.payload.thread_id = 'synthetic-parent';
  const copiedStart = rec(2, 'event_msg', { type: 'task_started', thread_id: 'synthetic-parent', turn_id: 'foreign-turn' });
  const selection = plan([meta, context, copiedCount, copiedStart, ownResponse, legacy(4, 1)]);
  assert.equal(selection.responseAt(4).model, context.payload.model);
  assert.deepEqual(selection.responseAt(4).raw, raw());
  assert.equal(selection.suppressLegacyAt(5), true);
});

test('a copied parent header cannot replace the child that owns the source', () => {
  const parentId = '20000000-0000-4000-8000-000000000002';
  const child = { ...meta, payload: { ...meta.payload, forked_from_id: parentId } };
  const copiedParent = rec(0, 'session_meta', { id: parentId, auth_mode: 'apikey' });
  const parentContext = rec(0, 'turn_context', { turn_id: 'synthetic-parent-turn', model: 'gpt-6.1-terra' });
  const parentResponse = response(1, 'synthetic-parent-response', 1);
  parentResponse.payload.thread_id = parentId;
  parentResponse.payload.turn_id = parentContext.payload.turn_id;
  const childContext = { ...context, payload: { ...context.payload, model: 'gpt-6.2-sol', effort: 'ultra' } };
  const childResponse = response(3, 'synthetic-child-response', 1);
  const selection = plan([child, copiedParent, parentContext, parentResponse, legacy(1, 1),
    childContext, childResponse, legacy(3, 2), childResponse]);

  assert.equal(selection.excludedApiSession, false);
  assert.equal(selection.diagnostics.foreignResponses, 1);
  assert.equal(selection.diagnostics.responses, 1);
  assert.equal(selection.diagnostics.duplicateResponses, 1);
  assert.equal(selection.responseAt(3), null);
  assert.equal(selection.responseAt(6).model, 'gpt-6.2-sol');
  assert.equal(selection.responseAt(8), null);
  assert.equal(selection.suppressLegacyAt(4), true);
  assert.equal(selection.suppressLegacyAt(7), true);
});

test('an ordinary index refresh recovers copied-header child usage once from unchanged bytes', async () => {
  const parentId = '20000000-0000-4000-8000-000000000002';
  const child = { ...meta, payload: { ...meta.payload, forked_from_id: parentId,
    source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } } };
  const copiedParent = rec(0, 'session_meta', { id: parentId, source: 'cli' });
  const childContext = { ...context, payload: { ...context.payload, model: 'gpt-6.2-sol', effort: 'ultra' } };
  const childResponse = response(2, 'synthetic-child-response', 1);
  const oldLegacy = legacy(2, 1);
  oldLegacy.payload.rate_limits = { plan_type: 'plus', secondary: {
    used_percent: 10, window_minutes: 10080, resets_at: Math.floor(Date.parse(at(0)) / 1000) + 604800,
  } };
  const f = await fixture([child, copiedParent, childContext, childResponse, oldLegacy]);
  const indexFile = join(f.root, 'index.sqlite');
  const refresh = () => refreshCodexHome(f.root, { indexFile });
  try {
    // Establish a version-1 retained index with the same zero-spend quota row
    // and diagnostic that the former parser published for this byte range.
    await refresh();
    const db = openLocalIndexStore(indexFile);
    try {
      const writer = createLocalIndexWriter(db);
      writer.begin();
      db.prepare('DELETE FROM usage_event WHERE (flags & ?) <> 0').run(EVENT_FLAG_RESPONSE_USAGE);
      db.prepare("UPDATE source_diagnostic SET count=0 WHERE code='responseUsageEvents'").run();
      db.prepare("UPDATE source_diagnostic SET count=1 WHERE code='responseModelRecoveryVersion'").run();
      db.prepare("INSERT INTO source_diagnostic(source_id,code,count) SELECT id,'responseForeignThreadRecords',1 FROM source WHERE 1 ON CONFLICT(source_id,code) DO UPDATE SET count=1").run();
      writer.commit({ kind: 'refresh' });
    } finally { db.close(); }

    const quotaRows = () => withReadOnlyStore(indexFile, store => store.prepare(
      'SELECT observed_at_ms,used_percent,resets_at_ms FROM quota_occurrence ORDER BY observed_at_ms',
    ).all());
    const quotaBefore = quotaRows();
    const sourceBytes = await readFile(f.path);
    assert.equal(quotaBefore.length, 1);
    assert.equal(withReadOnlyStore(indexFile, store => store.prepare(
      'SELECT COUNT(*) AS n FROM usage_event WHERE (flags & ?) <> 0',
    ).get(EVENT_FLAG_RESPONSE_USAGE).n), 0);
    const repaired = await refresh();
    assert.equal(repaired.sourcesRescanned, 1);
    assert.deepEqual(quotaRows(), quotaBefore);
    assert.deepEqual(await readFile(f.path), sourceBytes);
    withReadOnlyStore(indexFile, store => {
      const usage = store.prepare(`SELECT m.model_id AS model, u.reasoning_effort AS effort,
          u.tokens_in_uncached + u.tokens_in_cache_read + u.tokens_out_combined AS tokens
        FROM usage_event u JOIN model m ON m.id=u.model_id WHERE (u.flags & ?) <> 0`).all(EVENT_FLAG_RESPONSE_USAGE);
      assert.deepEqual(usage.map(row => ({ ...row })), [
        { model: 'gpt-6.2-sol', effort: reasoningEffortOrdinal('ultra'), tokens: 110 },
      ]);
      assert.equal(store.prepare("SELECT count FROM source_diagnostic WHERE code='responseModelRecoveryVersion'").get().count,
        RESPONSE_MODEL_RECOVERY_VERSION);
    });
    const afterRepair = v2Facts(indexFile);
    const unchanged = await refresh();
    assert.equal(unchanged.sourcesRescanned, 0);
    assert.equal(unchanged.bytesScanned, 0);
    assertSameFacts(v2Facts(indexFile), afterRepair);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('v25 reparses static orphan evidence atomically and retains missing v24 history until it returns', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const rows = [
    { ...meta, payload: { ...meta.payload, forked_from_id: parent } },
    rec(0, 'session_meta', { id: parent, auth_mode: 'apikey' }),
    rec(1, 'turn_context', { turn_id: 'synthetic-copied-turn', model: 'gpt-6.1-sol' }),
    legacy(2, 1), context, response(3, 'synthetic-orphan-own', 1),
  ];
  const f = await fixture(rows);
  const indexFile = join(f.root, 'index.sqlite');
  const version24 = 'local-index-rollout-typed-v4+unified-rollout-typed-v24';
  const snapshot = () => withReadOnlyStore(indexFile, db => ({
    schema: db.prepare('PRAGMA user_version').get().user_version,
    state: { ...db.prepare('SELECT * FROM store_state').get() },
    parser: db.prepare('SELECT parser_version FROM source').get().parser_version,
    tokens: db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n,
  }));
  try {
    await refreshCodexHome(f.root);
    const sourceBytes = await readFile(f.path), originalStat = await stat(f.path);
    // Reproduce only the former parser's derived rows and source provenance,
    // never relabel the SQLite schema or change the static input bytes.
    const db = openLocalIndexStore(indexFile);
    try {
      const writer = createLocalIndexWriter(db);
      writer.begin();
      const source = db.prepare('SELECT id,scanned_bytes FROM source').get();
      const own = db.prepare('SELECT * FROM usage_event WHERE (flags & 16)<>0').get();
      assert(own);
      db.prepare('UPDATE source SET scanned_bytes=0 WHERE id=?').run(source.id);
      const phantom = { ...own, source_offset: Buffer.byteLength(rows.slice(0, 4).map(row => JSON.stringify(row)).join('\n') + '\n'),
        observed_at_ms: Date.parse(at(2)), event_key: Buffer.alloc(32, 93), flags: 0 };
      const columns = Object.keys(phantom);
      db.prepare(`INSERT INTO usage_event(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
        .run(...columns.map(column => phantom[column]));
      db.prepare('UPDATE source SET scanned_bytes=?,parser_version=? WHERE id=?')
        .run(source.scanned_bytes, version24, source.id);
      writer.commit({ kind: 'refresh' });
    } finally { db.close(); }
    const old = snapshot(), oldFacts = v2Facts(indexFile);
    assert.equal(old.tokens, 200);
    const retiredPath = join(f.root, 'retained-source.jsonl');
    await rename(f.path, retiredPath);
    await refreshCodexHome(f.root);
    assert.equal(snapshot().parser, version24);
    assert.equal(snapshot().tokens, old.tokens);
    assertSameFacts(v2Facts(indexFile), oldFacts);
    await rename(retiredPath, f.path);

    const beforeReplay = snapshot();
    const controller = new AbortController();
    let observedOldPublication = false;
    await assert.rejects(refreshCodexHome(f.root, { signal: controller.signal,
      onTiming(event) {
        if (event.stage === 'index_extract' && event.outcome === 'completed') {
          assert.equal(snapshot().tokens, old.tokens);
          observedOldPublication = true;
          controller.abort();
        }
      } }), { code: 'local_index_aborted' });
    assert(observedOldPublication, 'cancel after extraction while old publication is still readable');
    assert.deepEqual(snapshot(), beforeReplay);
    assertSameFacts(v2Facts(indexFile), oldFacts);

    const refreshed = await refreshCodexHome(f.root);
    assert.equal(refreshed.sourcesRescanned, 1);
    assert.equal(snapshot().parser, LOCAL_INDEX_PARSER_VERSION);
    assert.equal(snapshot().schema, old.schema);
    assert.equal(snapshot().tokens, 100);
    assert.deepEqual(await readFile(f.path), sourceBytes);
    assert.equal((await stat(f.path)).mtimeMs, originalStat.mtimeMs);
    assert.equal((await refreshCodexHome(f.root)).bytesScanned, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('restored parent proof repairs static children in bounded batches without replaying known prefixes again', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const parentContext = rec(1, 'turn_context', { turn_id: 'synthetic-copied-turn', model: 'gpt-6.1-sol' });
  const childRows = id => {
    const own = response(4, 'synthetic-own-before-parent-return', 1);
    own.payload.thread_id = id;
    return [rec(0, 'session_meta', { id, forked_from_id: parent }),
      parentContext, legacy(2, 1), { ...context, timestamp: at(3) }, own, legacy(4, 2),
      rec(5, 'turn_context', { turn_id: 'synthetic-new-legacy-turn', model: 'gpt-6.1-sol' }), legacy(6, 3)];
  };
  const f = await fixture(childRows(meta.payload.id));
  const indexFile = join(f.root, 'index.sqlite');
  const childBytes = new Map([[f.path, await readFile(f.path)]]);
  const summary = () => withReadOnlyStore(indexFile, db => ({
    tokens: db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n,
    proofGaps: db.prepare("SELECT COUNT(*) n FROM source_diagnostic WHERE code='parentReplayProofUnavailable' AND count>0").get().n,
  }));
  try {
    for (let index = 2; index <= 9; index++) {
      const id = `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      const path = join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${id}.jsonl`);
      const bytes = Buffer.from(childRows(id).map(row => JSON.stringify(row)).join('\n') + '\n');
      await writeFile(path, bytes);
      childBytes.set(path, bytes);
    }
    await refreshCodexHome(f.root, { workerCount: 2 });
    assert.deepEqual(summary(), { tokens: 900, proofGaps: 9 });
    const stillMissing = await refreshCodexHome(f.root);
    assert.equal(stillMissing.bytesScanned, 0);
    assert.equal(stillMissing.sourcesRescanned, 0);
    const parentPath = join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${parent}.jsonl`);
    await writeFile(parentPath, [rec(0, 'session_meta', { id: parent }), parentContext, legacy(2, 1)]
      .map(row => JSON.stringify(row)).join('\n') + '\n');
    const controller = new AbortController();
    let cancelledDuringExtraction = false;
    await assert.rejects(refreshCodexHome(f.root, { signal: controller.signal,
      onTiming(event) {
        if (event.stage === 'index_extract' && event.outcome === 'completed') {
          assert.deepEqual(summary(), { tokens: 900, proofGaps: 9 });
          cancelledDuringExtraction = true;
          controller.abort();
        }
      } }), { code: 'local_index_aborted' });
    assert(cancelledDuringExtraction);
    assert.deepEqual(summary(), { tokens: 900, proofGaps: 9 });
    const parentValidated = await refreshCodexHome(f.root);
    assert.equal(parentValidated.deferred.reason, 'parent_replay_proof_recovery');
    assert.equal(parentValidated.deferred.pendingSources, 9);
    assert.equal(parentValidated.sourcesRescanned, 0);
    assert.deepEqual(summary(), { tokens: 1000, proofGaps: 9 });
    const first = await refreshCodexHome(f.root);
    assert.equal(first.status, 'deferred');
    assert.equal(first.deferred.reason, 'parent_replay_proof_recovery');
    assert.equal(first.deferred.pendingSources, 1);
    assert.equal(first.sourcesRescanned, 8);
    assert.deepEqual(summary(), { tokens: 1800, proofGaps: 1 });
    const second = await refreshCodexHome(f.root);
    assert.equal(second.sourcesRescanned, 1);
    assert.deepEqual(summary(), { tokens: 1900, proofGaps: 0 });
    const unchanged = await refreshCodexHome(f.root);
    assert.equal(unchanged.bytesScanned, 0);
    assert.equal(unchanged.sourcesRescanned, 0);
    assert.deepEqual(summary(), { tokens: 1900, proofGaps: 0 });
    for (const [path, bytes] of childBytes) assert.deepEqual(await readFile(path), bytes);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a malformed restored parent never becomes a drainable proof queue or freezes unrelated receipts', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const childOwnRows = id => {
    const own = response(2, 'synthetic-child-independent', 1);
    own.payload.thread_id = id;
    return [rec(0, 'session_meta', { id, forked_from_id: parent }), context, own, legacy(2, 1),
      rec(3, 'turn_context', { turn_id: 'synthetic-held-legacy-turn', model: 'gpt-6.1-sol' }), legacy(4, 2)];
  };
  const f = await fixture(childOwnRows(meta.payload.id));
  const indexFile = join(f.root, 'index.sqlite');
  const independent = '30000000-0000-4000-8000-000000000003';
  const ownResponse = (second, id, count) => {
    const row = response(second, id, count);
    row.payload.thread_id = independent;
    return row;
  };
  const independentPath = join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${independent}.jsonl`);
  const readIndependent = () => withReadOnlyStore(indexFile, db => db.prepare(`
    SELECT COUNT(*) events,SUM(u.total_input_context) tokens FROM usage_event u
      JOIN source s ON s.id=u.source_id WHERE s.path=?`).get(independentPath));
  try {
    for (let index = 2; index <= 9; index++) {
      const id = `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
      await writeFile(join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${id}.jsonl`),
        childOwnRows(id)
          .map(row => JSON.stringify(row)).join('\n') + '\n');
    }
    await refreshCodexHome(f.root, { workerCount: 2 });
    assert.equal(withReadOnlyStore(indexFile, db => db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n), 900);
    await writeFile(join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${parent}.jsonl`),
      JSON.stringify(rec(0, 'session_meta', { id: parent })) + '\n'
      + '{"timestamp":"2026-09-03T12:00:01.000Z","type":"event_msg","payload":{"type":"token_count"\n');
    await writeFile(independentPath,
      [rec(0, 'session_meta', { id: independent }), context, ownResponse(3, 'synthetic-independent-first', 1)]
        .map(row => JSON.stringify(row)).join('\n') + '\n');
    const first = await refreshCodexHome(f.root);
    assert.equal(first.status, 'refreshed');
    assert.equal(first.deferred, null);
    assert.deepEqual({ ...readIndependent() }, { events: 1, tokens: 100 });
    assert.equal(withReadOnlyStore(indexFile, db => db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n), 1000,
      'bad inline-parent history cannot erase the children\'s own exact receipts');
    await appendFile(independentPath, JSON.stringify(ownResponse(4, 'synthetic-independent-next', 2)) + '\n');
    const second = await refreshCodexHome(f.root);
    assert.equal(second.status, 'refreshed');
    assert.equal(second.deferred, null);
    assert.deepEqual({ ...readIndependent() }, { events: 2, tokens: 200 });
    const unchanged = await refreshCodexHome(f.root);
    assert.equal(unchanged.deferred, null);
    assert.equal(unchanged.bytesScanned, 0);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('API exclusion uses explicit session declarations and keeps unknown subscription history', () => {
  for (const [fields, excluded] of [
    [{model_provider:'synthetic-relay'},true],
    [{model_provider:'openai',auth_mode:'apikey'},true],
    [{auth_mode:'api_key'},true],
    [{billing_surface:'openai_api'},true],
    [{model_provider:'openai',auth_mode:'chatgpt'},false],
    [{model_provider:'openai'},false],
    [{source:'cli'},false],
    [{source:'vscode'},false],
    [{model_provider:''},false],
    [{model_provider:null},false],
    [{model_provider:7,auth_mode:'unknown'},false],
    [{},false],
  ]) {
    const header={...meta,payload:{...meta.payload,...fields}};
    const p=plan([header,context,response(2,'synthetic-response',1)]);
    assert.equal(p.excludedApiSession,excluded);
    assert.equal(p.diagnostics.responses,1,'selection preserves response validation');
  }
});

test('scanner and extractor exclude API usage, quota, tools and work but preserve CLI subscriptions', async () => {
  for(const [fields,excluded] of [
    [{source:'cli',model_provider:'synthetic-relay'},true],
    [{source:'vscode',model_provider:'openai',auth_mode:'apikey'},true],
    [{source:'cli',model_provider:'openai',auth_mode:'chatgpt'},false],
    [{source:'cli'},false],
  ]) {
    const header={...meta,payload:{...meta.payload,...fields}};
    const quota={plan_type:'plus',primary:{used_percent:10,window_minutes:10080,resets_at:Math.floor(Date.parse(at(0))/1000)+604800}};
    const old=legacy(4,1);old.payload.rate_limits=quota;
    const rows=[header,context,rec(1,'event_msg',{type:'task_started',turn_id:context.payload.turn_id}),
      rec(2,'response_item',{type:'function_call',name:'shell_command',call_id:'synthetic-call',arguments:'{}'}),
      response(4,'synthetic-response',1),old,rec(5,'event_msg',{type:'task_complete',turn_id:context.payload.turn_id,duration_ms:4000})];
    const f=await fixture(rows);
    try{
      const events=[],tools=[],work=[];
      const outcome=await extractRolloutUsage(f.path,{size:(await stat(f.path)).size,onEvent:e=>events.push(e),onTool:e=>tools.push(e),onWork:e=>work.push(e)});
      assert.equal(outcome.read.nextOffset,(await stat(f.path)).size);
      assert.equal(events.length===0,excluded);assert.equal(tools.length===0,excluded);assert.equal(work.length===0,excluded);
      const usage=[],quotas=[],calls=[];
      await localCodexLogScanner.scanCodexLogEvents({codexHome:f.root,startAt:at(0),endAt:at(20),
        onUsage:e=>usage.push(e),onRateLimitSnapshot:e=>quotas.push(e),onToolCall:e=>calls.push(e)});
      assert.equal(usage.length===0,excluded);assert.equal(quotas.length===0,excluded);assert.equal(calls.length===0,excluded);
      await refreshCodexHome(f.root);
      withReadOnlyStore(join(f.root,'index.sqlite'),db=>{
        for(const table of ['usage_event','quota_occurrence','tool_class_fact','work_lifecycle_fact'])
          assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n===0,excluded,table);
        if(excluded){
          assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source').get().n,0);
          assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session').get().n,0);
        }else assert.equal(db.prepare('SELECT scanned_bytes FROM source').get().scanned_bytes,(outcome.read.nextOffset));
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM integrity_gap').get().n,0);
      });
      const facts=v2Facts(join(f.root,'index.sqlite'));
      await refreshCodexHome(f.root);assertSameFacts(v2Facts(join(f.root,'index.sqlite')),facts);
    }finally{await rm(f.root,{recursive:true,force:true});}
  }
});

test('API exclusion is exact across worker builds, legacy-parser correction, restart and append', async () => {
  const apiHeader={...meta,payload:{...meta.payload,source:'cli',model_provider:'synthetic-relay'}};
  const rows=[{...apiHeader,payload:{...apiHeader.payload,model_provider:'openai'}},context,response(2,'synthetic-api-response',1)];
  const f=await fixture(rows),indexFile=join(f.root,'index.sqlite'),secretFile=join(f.root,'salt');
  const subscriptionId='20000000-0000-4000-8000-000000000002';
  const subscriptionPath=join(f.root,'sessions',`rollout-2026-09-03T12-00-00-${subscriptionId}.jsonl`);
  const subscriptionRows=[{...meta,payload:{id:subscriptionId,source:'cli',model_provider:'openai'}},context,
    rec(3,'token_usage_record',{...response(3,'synthetic-subscription-response',1).payload,thread_id:subscriptionId})];
  const bytes=rs=>rs.map(r=>JSON.stringify(r)).join('\n')+'\n';
  await writeFile(subscriptionPath,bytes(subscriptionRows));
  try{
    const refresh=options=>refreshCodexHome(f.root,{indexFile,secretFile,...options});
    const cold=await refresh({workerCount:2});assert.equal(cold.mode,'lanes');
    const prior=v2Facts(indexFile);assert.equal(prior.events.size,2);
    rows[0]=apiHeader;
    await writeFile(f.path,bytes(rows));
    const originalApi=await readFile(f.path),originalSubscription=await readFile(subscriptionPath);
    // Reproduce a retained old parser catalog/fact, then correct it from its
    // explicit API header without creating a new API source or cursor.
    const db=openLocalIndexStore(indexFile);
    try{
      db.prepare('UPDATE source SET parser_version=?').run('local-index-rollout-typed-v3+unified-rollout-typed-v22');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n,2);
      assert.equal(db.prepare('SELECT SUM(events) AS n FROM usage_rollup').get().n,2);
    }finally{db.close();}
    const corrected=await refresh({workerCount:1});assert.equal(corrected.sourcesRescanned,1);
    const before=v2Facts(indexFile);assert.equal(before.events.size,1);
    assert.ok([...before.events.keys()].every(key=>prior.events.has(key)));
    withReadOnlyStore(indexFile,db=>{
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source WHERE parser_version=?').get(LOCAL_INDEX_PARSER_VERSION).n,2);
      for(const table of ['usage_rollup','work_rollup','workload_bucket'])
        assert.equal(db.prepare(`SELECT SUM(events) AS n FROM ${table} WHERE events>0`).get().n,1,table);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM integrity_gap').get().n,0);
      assert.deepEqual({...db.prepare('SELECT presence,scanned_bytes FROM source WHERE path=?').get(f.path)},
        {presence:'absent',scanned_bytes:0});
    });
    assert.deepEqual(await readFile(f.path),originalApi);assert.deepEqual(await readFile(subscriptionPath),originalSubscription);
    const append=response(4,'synthetic-api-response-next',2);
    await appendFile(f.path,bytes([append]));
    const generation=withReadOnlyStore(indexFile,db=>db.prepare('SELECT commit_seq,calculation_revision FROM store_state WHERE id=1').get());
    const apiRefresh=await refresh();const afterApi=v2Facts(indexFile);
    assert.equal(apiRefresh.unchanged,true);assert.equal(apiRefresh.bytesScanned,0);
    assert.deepEqual(withReadOnlyStore(indexFile,db=>db.prepare('SELECT commit_seq,calculation_revision FROM store_state WHERE id=1').get()),generation);
    assertSameFacts(afterApi,before,'API append leaves the retired catalog/cursor and facts untouched');
    await refresh();assertSameFacts(v2Facts(indexFile),afterApi,'restart/retry remains excluded');
    const next=rec(5,'token_usage_record',{...response(5,'synthetic-subscription-next',2).payload,thread_id:subscriptionId});
    await appendFile(subscriptionPath,bytes([next]));await refresh();
    assert.equal(v2Facts(indexFile).events.size,2,'subscription append remains counted exactly once');
    const after=v2Facts(indexFile);await refresh();assertSameFacts(v2Facts(indexFile),after);
    const coldIndex=join(f.root,'cold-copy.sqlite');await refreshCodexHome(f.root,{indexFile:coldIndex,secretFile,workerCount:2});
    const fresh=v2Facts(coldIndex);
    // A cold index has no retired API tombstone, and stable source ordinals
    // remain carried history in the corrected index.
    assert.deepEqual([...fresh.events.keys()],[...after.events.keys()]);
    assert.equal(fresh.provisional,0);
    withReadOnlyStore(coldIndex,db=>assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source').get().n,1));
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('excluding an API parent preserves replay proof for its subscription fork', async () => {
  const parentHeader={...meta,payload:{...meta.payload,model_provider:'synthetic-relay'}};
  const f=await fixture([parentHeader,context,legacy(1,1)]);
  const childId='30000000-0000-4000-8000-000000000003';
  const childPath=join(f.root,'sessions',`rollout-2026-09-03T12-00-00-${childId}.jsonl`);
  const rows=[{...meta,payload:{id:childId,forked_from_id:meta.payload.id,model_provider:'openai'}},context,legacy(1,1),legacy(2,2)];
  await writeFile(childPath,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  try{
    const usage=[];
    await localCodexLogScanner.scanCodexLogEvents({codexHome:f.root,startAt:at(0),endAt:at(20),onUsage:e=>usage.push(e)});
    assert.equal(usage.length,1,'copied parent usage is still suppressed');
    assert.equal(usage[0].raw.total_tokens,raw().total_tokens);
    for(const workerCount of [1,2]){
      const indexFile=join(f.root,`fork-${workerCount}.sqlite`);
      await refreshCodexHome(f.root,{indexFile,secretFile:join(f.root,'salt'),workerCount});
      withReadOnlyStore(indexFile,db=>{
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source').get().n,1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session').get().n,1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lineage_snapshot').get().n,0);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n,1);
        assert.equal(db.prepare('SELECT SUM(tokens_in_uncached+tokens_in_cache_read+tokens_out_combined) AS n FROM usage_event').get().n,raw().total_tokens);
      });
    }
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('API-only additions and long appends leave publication, revision, catalogs and facts unchanged', async () => {
  const f=await fixture([meta,context,response(2,'synthetic-subscription-response',1)]);
  const apiId='40000000-0000-4000-8000-000000000004';
  const apiPath=join(f.root,'sessions',`rollout-2026-09-03T12-00-00-${apiId}.jsonl`);
  const indexFile=join(f.root,'index.sqlite');
  const bytes=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
  const snapshot=()=>withReadOnlyStore(indexFile,db=>({
    state:{...db.prepare('SELECT * FROM store_state').get()},
    sources:db.prepare('SELECT * FROM source').all().map(row=>({...row})),
    sessions:db.prepare('SELECT * FROM session').all().map(row=>({...row})),
    changes:db.prepare('SELECT * FROM source_change').all().map(row=>({...row})),
  }));
  try{
    await refreshCodexHome(f.root);const before=snapshot(),facts=v2Facts(indexFile);
    await writeFile(apiPath,bytes([{...meta,payload:{id:apiId,model_provider:'synthetic-relay'}},context]));
    for(const append of [false,true]){
      if(append)await appendFile(apiPath,bytes([rec(3,'response_item',{type:'message',content:'x'.repeat(2*1024*1024)})]));
      const result=await refreshCodexHome(f.root,{workerCount:2});
      assert.equal(result.unchanged,true);assert.equal(result.bytesScanned,0);
      assert.deepEqual(snapshot(),before);
      assertSameFacts(v2Facts(indexFile),facts);
    }
    await rm(apiPath);await refreshCodexHome(f.root);
    assert.deepEqual(snapshot(),before,'removing excluded evidence does not mutate the subscription index');
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('an API dependency remains transient across restart and preserves appended subscription replay', async () => {
  const apiHeader={...meta,payload:{...meta.payload,model_provider:'synthetic-relay'}};
  const f=await fixture([apiHeader,context,legacy(1,1)]);
  const childId='50000000-0000-4000-8000-000000000005';
  const childPath=join(f.root,'sessions',`rollout-2026-09-03T12-00-00-${childId}.jsonl`);
  const bytes=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
  try{
    const rows=[{...meta,payload:{id:childId,forked_from_id:meta.payload.id,model_provider:'openai'}},context,legacy(1,1),legacy(2,2)];
    await writeFile(childPath,bytes(rows));await refreshCodexHome(f.root);
    await appendFile(childPath,bytes([legacy(3,3)]));await refreshCodexHome(f.root);
    withReadOnlyStore(join(f.root,'index.sqlite'),db=>{
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n,2);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM integrity_gap').get().n,0);
    });
    const after=v2Facts(join(f.root,'index.sqlite'));await refreshCodexHome(f.root);
    assertSameFacts(v2Facts(join(f.root,'index.sqlite')),after);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('a paginated subscription continuation reads its exact API base without indexing it', async () => {
  const apiHeader={...meta,ordinal:0,payload:{...meta.payload,history_mode:'paginated',model_provider:'synthetic-relay'}};
  const parentRows=[apiHeader,{...context,ordinal:1},{...legacy(1,1),ordinal:2}];
  const f=await fixture(parentRows),replacementId='60000000-0000-4000-8000-000000000006';
  const childPath=join(f.root,'sessions',`rollout-2026-09-03T12-00-00-${meta.payload.id}_${replacementId}.jsonl`);
  const bytes=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
  const replacementMeta={...meta,ordinal:3,payload:{id:meta.payload.id,history_mode:'paginated',model_provider:'openai',
    history_base:{thread_id:meta.payload.id,end_ordinal_exclusive:3,end_byte_offset:Buffer.byteLength(bytes(parentRows))}}};
  try{
    await writeFile(childPath,bytes([replacementMeta,{...context,ordinal:4},{...legacy(2,2),ordinal:5}]));
    for(const workerCount of [1,2]){
      const indexFile=join(f.root,`paginated-api-${workerCount}.sqlite`);
      await refreshCodexHome(f.root,{indexFile,secretFile:join(f.root,'salt'),workerCount});
      withReadOnlyStore(indexFile,db=>{
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source').get().n,1);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM usage_event').get().n,1);
        assert.equal(db.prepare('SELECT SUM(total_input_context) AS n FROM usage_event').get().n,raw().input_tokens);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM integrity_gap').get().n,0);
      });
    }
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('API catalog correction is cancellable and later subscription readmission remains exact', async () => {
  const f=await fixture([meta,context,response(2,'synthetic-correction-response',1)]);
  const bytes=rows=>rows.map(row=>JSON.stringify(row)).join('\n')+'\n';
  const indexFile=join(f.root,'index.sqlite');
  try{
    await refreshCodexHome(f.root);
    const before=v2Facts(indexFile);
    const state=()=>withReadOnlyStore(indexFile,db=>({...db.prepare('SELECT * FROM store_state').get()}));
    const prior=state();
    await writeFile(f.path,bytes([{...meta,payload:{...meta.payload,auth_mode:'apikey'}},context,response(2,'synthetic-correction-response',1)]));
    const controller=new AbortController();
    await assert.rejects(refreshCodexHome(f.root,{signal:controller.signal,discover:async options=>{
      const infos=await localCodexLogScanner.discoverCodexRolloutInfos(options);
      controller.abort();return infos;
    }}));
    assert.deepEqual(state(),prior);assertSameFacts(v2Facts(indexFile),before);
    const corrected=await refreshCodexHome(f.root);assert.equal(corrected.unchanged,false);
    assert.equal(v2Facts(indexFile).events.size,0);
    const retired=state();await appendFile(f.path,bytes([response(3,'synthetic-api-later',2)]));
    assert.equal((await refreshCodexHome(f.root)).unchanged,true);assert.deepEqual(state(),retired);
    await writeFile(f.path,bytes([meta,context,response(2,'synthetic-correction-response',1)]));
    await refreshCodexHome(f.root);assertSameFacts(v2Facts(indexFile),before);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('invalid identities, conflicting copies, missing responses and resource limits fail explicitly', () => {
  const invalidPrefix = response(1, 'a', 1);invalidPrefix.payload.usage = raw(2);
  assert.throws(() => plan([meta, context, invalidPrefix]), /chain_incomplete/);
  const first = response(1, 'a', 1), changed = structuredClone(first);changed.payload.usage = raw(2);
  assert.throws(() => plan([meta, context, first, changed]), /identity_conflict/);
  const bad = response(1, 'a', 1);bad.payload.usage.reasoning_output_tokens = 999;
  assert.throws(() => plan([meta, context, bad]), /usage_invalid/);
  const p = createResponseUsagePlan({ identityKey: s => createHash('sha256').update(s).digest('hex'), maximumResponses: 0 });p.observe(meta, 0);p.observe(context, 1);
  assert.throws(() => p.observe(first, 2), /resource_limit/);
});

test('first response raw usage survives an unknown nonnegative prefix while later gaps still fail', () => {
  const first = response(2, 'first-after-prefix', 3);
  const next = response(3, 'next', 4);
  const reconciled = plan([meta, context, first, next]);
  assert.equal(reconciled.diagnostics.unverifiedPrefixTurns, 1);
  assert.deepEqual(reconciled.responseAt(2).raw, raw());
  assert.deepEqual(reconciled.responseAt(3).raw, raw());

  const midChainGap = response(3, 'mid-chain-gap', 4);
  assert.throws(() => plan([meta, context, response(2, 'first', 2), midChainGap]),
    { code: 'codex_response_usage_chain_incomplete' });

  const impossiblePrefix = response(2, 'negative-prefix', 1);
  impossiblePrefix.payload.usage = raw(2);
  assert.throws(() => plan([meta, context, impossiblePrefix]),
    { code: 'codex_response_usage_chain_incomplete' });
});

test('legacy overlap needs known component agreement and handles only absent zero cache-write evidence', () => {
  for (const [label, omitModernCacheWrite] of [['assumed', true], ['explicit', false]]) {
    const old = legacy(1, 1);
    delete old.payload.info.last_token_usage.cache_write_input_tokens;
    const current = response(2, `response-${label}-cache-write`, 1);
    if (omitModernCacheWrite) delete current.payload.usage.cache_write_input_tokens;
    const reconciled = plan([meta, context, old, current]);
    assert(reconciled.suppressLegacyAt(2));
    assert.equal(reconciled.diagnostics.unverifiedPrefixTurns, 0);
  }

  const explicitConflict = legacy(1, 1);
  explicitConflict.payload.info.last_token_usage.cache_write_input_tokens = 1;
  assert.throws(() => plan([meta, context, explicitConflict,
    response(2, 'response-cache-write-conflict', 1)]),
  { code: 'codex_response_usage_legacy_conflict' });

  const unmatched = legacy(1, 1);
  unmatched.payload.info.last_token_usage = raw(2);
  assert.throws(() => plan([meta, context, unmatched, response(2, 'only-one-response', 1)]),
    { code: 'codex_response_usage_legacy_conflict' });
});

test('legacy reconciliation requires complete modern coverage and distinct matching occurrences', () => {
  // Two independently advancing legacy snapshots cannot both refer to one
  // response merely because their per-response token vectors are equal.
  assert.throws(() => plan([meta, context, legacy(1, 1), legacy(2, 2),
    response(3, 'only-first-response', 1)]),
  { code: 'codex_response_usage_legacy_conflict' });
  assert.throws(() => plan([meta, context, legacy(1, 1), legacy(2, 2),
    response(3, 'only-second-response', 2)]),
  { code: 'codex_response_usage_legacy_conflict' });
  assert.throws(() => plan([meta, context, legacy(1, 3),
    response(2, 'unknown-prefix-overlap', 3)]),
  { code: 'codex_response_usage_legacy_conflict' });

  const complete = plan([meta, context, legacy(1, 1), response(2, 'first-call', 1),
    legacy(3, 2), response(4, 'second-call', 2), legacy(5, 2)]);
  assert.equal(complete.diagnostics.responses, 2);
  assert(complete.suppressLegacyAt(2));assert(complete.suppressLegacyAt(4));
  assert(!complete.suppressLegacyAt(6), 'unchanged cumulative status is not another occurrence');
  assert.notEqual(complete.responseAt(3).key, complete.responseAt(5).key);

  const modernOnly = plan([meta, context, response(1, 'known-after-prefix', 3)]);
  assert.equal(modernOnly.diagnostics.unverifiedPrefixTurns, 1);
  assert.deepEqual(modernOnly.responseAt(2).raw, raw());
});

function checkpointContinuation() {
  const before = response(1, 'synthetic-compactor', 2);
  before.payload.usage = raw(2);
  const baseline = legacy(1, 20);baseline.payload.info.last_token_usage = raw(0);
  return [meta, rec(1, 'compacted', {
    compaction_response_id: before.payload.response_id, latest_token_usage_record: before.payload,
  }), baseline, rec(2, 'event_msg', { type: 'task_started', turn_id: context.payload.turn_id }),
  legacy(3, 21), response(3, 'synthetic-resumed-a', 3),
  legacy(4, 22), response(4, 'synthetic-resumed-b', 4)];
}

test('exact preceding checkpoint permits only the paired new usage, without pricing or charging its prefix', () => {
  const result = plan(checkpointContinuation());
  assert.equal(result.diagnostics.responses, 2);
  assert.equal(result.diagnostics.unverifiedPrefixTurns, 1, 'historical prefix is still not new spend');
  assert(result.suppressLegacyAt(4));assert(result.suppressLegacyAt(6));
  assert.equal(result.responseAt(1), null, 'checkpoint is a baseline, not an extra response');
  assert.equal(result.responseAt(5).model, null);
  assert.equal(result.responseAt(5).requestTier, null);
  assert.deepEqual(result.responseAt(5).raw, raw());
});

test('checkpoint continuation rejects absent, conflicting, late, duplicate and incomplete evidence', () => {
  const variants = [
    rows => rows.splice(1, 1),
    rows => { rows[1].payload.compaction_response_id = 'synthetic-unrelated'; },
    rows => { rows[1].payload.latest_token_usage_record.thread_id = 'synthetic-foreign'; },
    rows => { rows[1].payload.latest_token_usage_record.turn_id = 'synthetic-other-turn'; },
    rows => { rows[1].timestamp = at(5); },
    rows => { rows.splice(6, 0, rows.splice(1, 1)[0]); },
    rows => { rows.splice(2, 0, structuredClone(rows[1])); },
    rows => { rows[1].payload.latest_token_usage_record.turn_token_usage = raw(3); },
    rows => { rows[1].payload.latest_token_usage_record.usage = raw(1); },
    rows => { delete rows[1].payload.latest_token_usage_record.usage.cache_write_input_tokens; },
    rows => { rows[4].payload.info.total_token_usage = raw(23); },
    rows => { delete rows[4].payload.info.total_token_usage.cached_input_tokens; },
    rows => { rows[4].payload.info.last_token_usage.cached_input_tokens--; },
    rows => { rows[4].timestamp = at(2); },
    rows => { rows[6].payload.info.total_token_usage.cached_input_tokens--; },
    rows => { rows.splice(6, 0, legacy(3, 22)); },
    rows => { rows.splice(2, 1); },
  ];
  for (const [index, change] of variants.entries()) {
    const rows = checkpointContinuation();change(rows);
    assert.throws(() => plan(rows), { code: 'codex_response_usage_legacy_conflict' }, `variant ${index}`);
  }
  for (const component of Object.keys(raw())) {
    const rows=checkpointContinuation();rows[4].payload.info.total_token_usage[component]++;
    assert.throws(() => plan(rows), {code:'codex_response_usage_legacy_conflict'}, component);
  }
});

test('checkpoint overlap has scanner/index parity, atomic append and replay-safe rollback', async () => {
  const rows = checkpointContinuation();
  const f = await fixture(rows.slice(0, 4)), indexFile = join(f.root, 'index.sqlite'), secretFile = join(f.root, 'salt');
  try {
    await refreshCodexHome(f.root, { indexFile, secretFile });
    await appendFile(f.path, rows.slice(4).map(r => JSON.stringify(r)).join('\n') + '\n');
    await refreshCodexHome(f.root, { indexFile, secretFile });
    const events = [];
    await extractRolloutUsage(f.path, { size: (await stat(f.path)).size, onEvent: e => events.push(e) });
    const scanned = [];
    await localCodexLogScanner.scanCodexLogEvents({ codexHome: f.root, startAt: at(0), endAt: at(20),
      onUsage: e => scanned.push(e) });
    assert.equal(events.length, 2, 'only the two exact responses are new spend');
    assert.deepEqual(events.map(e => [e.totalInputContextTokens, e.outputCombinedTokens]),
      scanned.map(e => [e.raw.input_tokens, e.raw.output_tokens]));
    const facts = v2Facts(indexFile);
    const cursor = () => withReadOnlyStore(indexFile, db => db.prepare('SELECT scanned_bytes FROM source').get().scanned_bytes);
    const priorCursor = cursor();
    await refreshCodexHome(f.root, { indexFile, secretFile });
    assertSameFacts(v2Facts(indexFile), facts);
    const coldIndex = join(f.root, 'cold.sqlite');
    await refreshCodexHome(f.root, { indexFile: coldIndex, secretFile });
    assertSameFacts(v2Facts(coldIndex), facts);
    const invalid = structuredClone(rows[6]);invalid.payload.info.total_token_usage = raw(23);
    await appendFile(f.path, JSON.stringify(invalid) + '\n');
    for (let i = 0; i < 2; i++) {
      await assert.rejects(refreshCodexHome(f.root, { indexFile, secretFile }), { code: 'codex_response_usage_legacy_conflict' });
      assertSameFacts(v2Facts(indexFile), facts);
      assert.equal(cursor(), priorCursor);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('malformed modern JSON retains the fixed parser error code', async () => {
  const f = await fixture([meta]);
  try {
    await appendFile(f.path, '{"type":"token_usage_record","payload":\n');
    await assert.rejects(localCodexLogScanner.scanCodexLogEvents({ codexHome: f.root,
      startAt: at(0), endAt: at(20) }), { code: 'codex_response_usage_invalid' });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('fork replay never charges the child and an in-flight setting change retains the captured request model', () => {
  const foreign = response(1, 'foreign', 1);foreign.payload.thread_id = 'synthetic-ancestor';
  const foreignOnly = plan([meta, context, foreign]);
  assert.equal(foreignOnly.modern, false);
  assert.equal(foreignOnly.diagnostics.foreignResponses, 1);
  const r = plan([meta, context, foreign, rec(2, 'event_msg', { type: 'thread_settings_applied',
    thread_settings: { model: 'gpt-6-astra' } }), response(3, 'own', 1)]);
  assert.equal(r.diagnostics.foreignResponses, 1);assert.equal(r.responseAt(2), null);
  assert.equal(r.modern, true);
  assert.equal(r.responseAt(4).model, 'gpt-6.1-sol');
});

test('oversized ignored lines keep response locators and legacy suppression aligned', async () => {
  const ignored = rec(1, 'ignored', { padding: 'x'.repeat(4_096) });
  const second = response(4, 'after-second-ignored-line', 3);
  second.payload.usage = raw(2);
  const secondLegacy = legacy(5, 3);
  secondLegacy.payload.info.last_token_usage = raw(2);
  const f = await fixture([meta, context, ignored, response(2, 'after-ignored-line', 1),
    legacy(3, 1), ignored, second, secondLegacy]);
  const resourceGuard = { limits: { maximumLineBytes: 1_024 }, observeSourceFile() {},
    observeSourcePlan() {}, observeDirectoryEntry() {}, observeLine() {}, checkRuntime() {} };
  try {
    const scanned = [];
    await localCodexLogScanner.scanCodexLogEvents({ codexHome: f.root,
      startAt: at(0), endAt: at(59), resourceGuard, onUsage: event => scanned.push(event) });
    assert.deepEqual(scanned.map(event => [event.timestamp, event.raw.input_tokens,
      event.sourceRecordOrdinal]), [[at(2), 100, 4], [at(4), 200, 7]]);
    const indexed = [];
    await extractRolloutUsage(f.path, { size: (await stat(f.path)).size,
      maximumLineBytes: 1_024, onEvent: event => indexed.push(event) });
    assert.deepEqual(indexed.map(event => event.totalInputContextTokens), [100, 200]);
  } finally { await rm(f.root, { recursive: true }); }
});

test('foreign response prefixes permit legacy appends and healthy sources progress with cold parity', async () => {
  const foreign = response(1, 'copied-ancestor-response', 1);
  foreign.payload.thread_id = 'synthetic-ancestor';
  foreign.payload.turn_id = 'synthetic-ancestor-turn';
  const ownContext = rec(0, 'turn_context', { turn_id: context.payload.turn_id, model: 'gpt-6.1-sol' });
  const foreignContext = rec(0, 'turn_context', { ...ownContext.payload,
    turn_id: foreign.payload.turn_id });
  const f = await fixture([meta, foreignContext, foreign, legacy(2, 1), ownContext, legacy(3, 2)]);
  const healthyId = '20000000-0000-4000-8000-000000000002';
  const healthyPath = join(f.root, 'sessions', `rollout-2026-09-03T12-00-00-${healthyId}.jsonl`);
  const indexFile = join(f.root, 'index.sqlite');
  const secretFile = join(f.root, 'salt');
  try {
    await writeFile(healthyPath, [rec(0, 'session_meta', { id: healthyId }), ownContext,
      legacy(1, 1)].map(record => JSON.stringify(record)).join('\n') + '\n');
    await refreshCodexHome(f.root, { indexFile, secretFile });
    await appendFile(f.path, JSON.stringify(legacy(4, 3)) + '\n');
    await appendFile(healthyPath, JSON.stringify(legacy(4, 2)) + '\n');
    const refreshed = await refreshCodexHome(f.root, { indexFile, secretFile });
    assert.equal(refreshed.sourcesResumed, 2);
    assert.equal(withReadOnlyStore(indexFile, db => db.prepare(
      'SELECT SUM(total_input_context) n FROM usage_event').get().n), 400);
    const coldFile = join(f.root, 'cold.sqlite');
    await refreshCodexHome(f.root, { indexFile: coldFile, secretFile });
    assertSameFacts(v2Facts(indexFile), v2Facts(coldFile), 'foreign-prefix append vs cold');
    const repeated = await refreshCodexHome(f.root, { indexFile, secretFile });
    assert.equal(repeated.writeTransactions, 0);
  } finally { await rm(f.root, { recursive: true }); }
});

test('a missed modern append hint retries one full transaction and replaces source segments', async () => {
  const f = await fixture([meta, context, legacy(1, 1), response(2, 'fallback-own-response', 1)]);
  const indexFile = join(f.root, 'index.sqlite'), secretFile = join(f.root, 'salt');
  try {
    await refreshCodexHome(f.root, { indexFile, secretFile });
    const prior = withReadOnlyStore(indexFile, db => db.prepare(
      'SELECT id, scanned_bytes, source_ordinal, hex(source_local) local FROM source').get());
    const commitSeq = () => withReadOnlyStore(indexFile, db => db.prepare(
      'SELECT commit_seq FROM store_state WHERE id = 1').get().commit_seq);
    const previousCommit = commitSeq();
    // Simulate a missing classification hint. The extractor must still be the
    // correctness boundary, and must request replay before emitting any facts.
    const db = openLocalIndexStore(indexFile);
    try { db.exec('UPDATE usage_event SET flags = flags & ~16'); } finally { db.close(); }
    await appendFile(f.path, JSON.stringify(legacy(3, 1)) + '\n');
    await assert.rejects(extractRolloutUsage(f.path, { size: (await stat(f.path)).size,
      startOffset: prior.scanned_bytes, onEvent() { assert.fail('append replay must precede writes'); } }),
    { code: 'codex_response_usage_rescan_required' });
    const cancellation = new AbortController();
    cancellation.abort();
    await assert.rejects(refreshCodexHome(f.root, { indexFile, secretFile, signal: cancellation.signal }));
    assert.equal(commitSeq(), previousCommit);
    assert.equal(withReadOnlyStore(indexFile, db => db.prepare(
      'SELECT scanned_bytes FROM source').get().scanned_bytes), prior.scanned_bytes);
    const refreshed = await refreshCodexHome(f.root, { indexFile, secretFile });
    assert.equal(refreshed.sourcesRescanned, 1);
    assert.equal(refreshed.sourcesResumed, 0);
    assert.equal(refreshed.writeTransactions, 2);
    assert.equal(commitSeq(), previousCommit + 1);
    const current = withReadOnlyStore(indexFile, db => db.prepare(
      'SELECT id, scanned_bytes, source_ordinal, hex(source_local) local FROM source').get());
    assert.equal(current.id, prior.id);
    assert.equal(current.source_ordinal, prior.source_ordinal);
    assert.equal(current.local, prior.local);
    assert.equal(current.scanned_bytes, (await stat(f.path)).size);
    const coldFile = join(f.root, 'cold.sqlite');
    await refreshCodexHome(f.root, { indexFile: coldFile, secretFile });
    assertSameFacts(v2Facts(indexFile), v2Facts(coldFile), 'fallback rescan vs cold');
    const segments = file => withReadOnlyStore(file, store => store.prepare(
      'SELECT segment, hex(digest) digest FROM source_segment ORDER BY segment').all());
    assert.deepEqual(segments(indexFile), segments(coldFile));
    const repeated = await refreshCodexHome(f.root, { indexFile, secretFile });
    assert.equal(repeated.writeTransactions, 0);
  } finally { await rm(f.root, { recursive: true }); }
});

test('index and provider count compaction and missing ordinary responses once; legacy-only turns survive', async () => {
  const cp = response(3, 'synthetic-compaction', 2);
  const records = [meta, context, legacy(1, 1), response(2, 'synthetic-normal', 1), cp,
    rec(4, 'compacted', { compaction_response_id: cp.payload.response_id, latest_token_usage_record: cp.payload }),
    response(5, 'synthetic-missing-ordinary', 3), cp,
    rec(6, 'turn_context', { turn_id: 'synthetic-legacy', model: 'gpt-6.1-sol' }), legacy(7, 2)];
  const f = await fixture(records);
  try {
    const events=[];await extractRolloutUsage(f.path,{size:(await stat(f.path)).size,onEvent:e=>events.push(e)});
    assert.equal(events.length,4);assert.equal(events.reduce((n,e)=>n+e.totalInputContextTokens,0),400);
    assert.equal(events.reduce((n,e)=>n+e.outputCombinedTokens,0),40);
    const scanned=[];await localCodexLogScanner.scanCodexLogEvents({codexHome:f.root,startAt:at(0),endAt:at(59),onUsage:e=>scanned.push(e)});
    assert.equal(scanned.length,4);assert.equal(scanned.reduce((n,e)=>n+e.raw.input_tokens,0),400);
  } finally { await rm(f.root,{recursive:true}); }
});

test('task_started establishes the legacy overlap turn before a response without turn_context', () => {
  const started = rec(1, 'event_msg', { type: 'task_started', turn_id: context.payload.turn_id });
  const planWithTaskStart = plan([meta, started, legacy(2, 1), response(3, 'task-started-response', 1)]);
  assert.equal(planWithTaskStart.diagnostics.responses, 1);
  assert.equal(planWithTaskStart.suppressLegacyAt(2), true);
});

test('first modern append atomically replaces prior legacy overlap and repeat refresh is idempotent', async () => {
  const started = rec(0, 'event_msg', { type: 'task_started', turn_id: context.payload.turn_id });
  const f=await fixture([meta,started,legacy(1,1)]),indexFile=join(f.root,'index.sqlite');
  const totals=()=>withReadOnlyStore(indexFile,db=>db.prepare('SELECT count(*) n,sum(total_input_context) input,sum(tokens_out_combined) output FROM usage_event').get());
  try {
    await refreshCodexHome(f.root,{indexFile});assert.equal(totals().input,100);
    await appendFile(f.path,JSON.stringify(response(2,'synthetic-a',1))+'\n'+JSON.stringify(response(3,'synthetic-b',2))+'\n');
    await refreshCodexHome(f.root,{indexFile});assert.equal(totals().input,200);assert.equal(totals().output,20);
    await refreshCodexHome(f.root,{indexFile});assert.equal(totals().input,200);
    await appendFile(f.path,JSON.stringify(response(4,'synthetic-c',3))+'\n');
    await refreshCodexHome(f.root,{indexFile});assert.equal(totals().input,300);
  } finally { await rm(f.root,{recursive:true}); }
});

test('ambiguous modern append preserves last committed legacy facts and cursor across retries', async () => {
  const f = await fixture([meta, context, legacy(1, 1), legacy(2, 2)]);
  const indexFile = join(f.root, 'index.sqlite');
  const state = () => withReadOnlyStore(indexFile, db => ({
    facts: db.prepare('SELECT event_key,total_input_context,tokens_out_combined FROM usage_event ORDER BY source_offset').all(),
    cursor: db.prepare('SELECT scanned_bytes,size_bytes,verified_bytes,head_digest,boundary_digest,tail_digest,parser_version FROM source').get(),
    sequence: db.prepare('SELECT commit_seq FROM store_state').get(),
  }));
  try {
    await refreshCodexHome(f.root, { indexFile });
    const before = state();
    assert.equal(before.facts.length, 2);
    assert.equal(before.facts.reduce((n, row) => n + row.total_input_context, 0), 200);
    await appendFile(f.path, JSON.stringify(response(3, 'only-second-modern-response', 2)) + '\n');
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(refreshCodexHome(f.root, { indexFile }),
        { code: 'codex_response_usage_legacy_conflict' });
      assert.deepEqual(state(), before);
    }
  } finally { await rm(f.root, { recursive: true }); }
});

test('duplicate response ownership survives rescan, owner replacement, pruning, and replay', async () => {
  const shared = response(2, 'synthetic-shared-owner', 1);
  const prefix = [meta, context, shared];
  const prefixText = prefix.map(record => JSON.stringify(record)).join('\n') + '\n';
  const f = await fixture([...prefix, rec(3, 'event_msg', { type: 'task_complete' })]);
  const survivingCopy = join(f.root, 'sessions',
    'rollout-2026-09-03T12-00-01-10000000-0000-4000-8000-000000000001_20000000-0000-4000-8000-000000000002.jsonl');
  const indexFile = join(f.root, 'index.sqlite');
  const replacementMeta = rec(3, 'session_meta', { id: meta.payload.id,
    history_mode: 'paginated', history_base: { thread_id: meta.payload.id,
      end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(prefixText) } });
  replacementMeta.ordinal = 3;
  // A physical copy keeps the response's timestamp and request attribution.
  // Conflicting dates/settings under an identity must not choose its price by
  // source order; those are negative cases in the ledger parity tests.
  const replacementContext = { ...context, ordinal: 4 };
  const replacementResponse = { ...shared, ordinal: 5 };
  const copyRecords = [replacementMeta, replacementContext, replacementResponse];
  const copyText = copyRecords.map(record => JSON.stringify(record)).join('\n') + '\n';
  const writeCopy = async (records) => writeFile(
    survivingCopy, records.map(record => JSON.stringify(record)).join('\n') + '\n',
  );
  const totals = () => withReadOnlyStore(indexFile, db => db.prepare(`
    SELECT COUNT(*) AS events, COALESCE(SUM(total_input_context), 0) AS input,
           COALESCE(SUM(tokens_out_combined), 0) AS output
    FROM usage_event`).get());
  try {
    await writeCopy(copyRecords);
    await refreshCodexHome(f.root, { indexFile });
    const sourceCounts = withReadOnlyStore(indexFile, db => ({
      sources: db.prepare('SELECT COUNT(*) n FROM source').get().n,
      usage: db.prepare('SELECT COUNT(*) n FROM usage_event').get().n,
      quarantine: db.prepare('SELECT COALESCE(quarantine_code, \'none\') code, COUNT(*) n FROM source GROUP BY quarantine_code').all(),
    }));
    assert.equal(totals().events, 1, JSON.stringify(sourceCounts));
    assert.equal(totals().input, 100);

    // Replacing one source replays the same owner response while its physical
    // duplicate remains. It must stay one event after the session rescan.
    // Shrinking the parent suffix leaves the exact history_base prefix valid.
    // The replacement source must be replayed in the same session; it carries
    // the same response identity as the source whose facts are being replaced.
    await writeFile(f.path, prefixText);
    const replaced = await refreshCodexHome(f.root, { indexFile });
    assert.ok(replaced.sourcesRescanned > 0);
    assert.equal(totals().events, 1);
    assert.equal(totals().input, 100);
    assert.equal(totals().output, 10);

    // A changed quantity under that same response identity still fails while
    // preserving the last committed physical copy.
    const changed = response(4, 'synthetic-shared-owner', 2);
    changed.payload.usage = raw(2);
    changed.ordinal = 4;
    await writeCopy([replacementMeta, changed]);
    const directEvents = [];
    await extractRolloutUsage(survivingCopy, { size: (await stat(survivingCopy)).size,
      onEvent: event => directEvents.push(event) });
    let refreshError = null;
    let changedResult = null;
    try { changedResult = await refreshCodexHome(f.root, { indexFile }); }
    catch (error) { refreshError = error.code ?? 'unknown'; }
    const sourceFacts = withReadOnlyStore(indexFile, db => ({
      sources: db.prepare('SELECT COUNT(*) n FROM source').get().n,
      sourceStates: db.prepare('SELECT COALESCE(quarantine_code, \'none\') code, COUNT(*) n FROM source GROUP BY quarantine_code').all(),
      usage: db.prepare('SELECT COUNT(*) n FROM usage_event').get().n,
      sourceUsage: db.prepare('SELECT s.source_ordinal ordinal, s.scanned_bytes scanned, s.size_bytes size, COUNT(u.source_offset) events FROM source s LEFT JOIN usage_event u ON u.source_id=s.id GROUP BY s.id ORDER BY s.source_ordinal').all(),
      sourceResponseDiagnostics: db.prepare("SELECT s.source_ordinal ordinal, COALESCE(SUM(CASE WHEN d.code = 'responseUsageEvents' THEN d.count ELSE 0 END), 0) events, COALESCE(SUM(CASE WHEN d.code = 'responseUnverifiedPrefixTurns' THEN d.count ELSE 0 END), 0) prefixes FROM source s LEFT JOIN source_diagnostic d ON d.source_id = s.id GROUP BY s.id ORDER BY s.source_ordinal").all(),
    }));
    assert.equal(refreshError, 'codex_response_usage_identity_conflict', JSON.stringify({ direct: directEvents.map(event => [event.responseUsage, event.totalInputContextTokens, event.outputCombinedTokens]), sourceFacts,
      changedRescanned: changedResult?.sourcesRescanned, changedSkipped: changedResult?.sourcesSkipped }));
    assert.equal(totals().events, 1);
    assert.equal(totals().input, 100);

    await writeCopy(copyRecords);
    await refreshCodexHome(f.root, { indexFile });
    await rm(f.path);
    await refreshCodexHome(f.root, { indexFile });
    await appendFile(survivingCopy, JSON.stringify(rec(4, 'event_msg', { type: 'task_complete' })) + '\n');
    await refreshCodexHome(f.root, { indexFile });
    assert.equal(totals().events, 1);
    assert.equal(totals().input, 100);
    assert.equal(totals().output, 10);
  } finally {
    await rm(f.root, { recursive: true });
  }
});

test('unknown model attribution stays separate and conflicting response updates preserve last committed facts', async () => {
  const a=response(2,'synthetic-a',1),settings=rec(1,'event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6-astra'}});
  settings.timestamp=at(0);
  const conflictingContext=rec(1,'turn_context',context.payload);
  const records=[meta,settings,conflictingContext,a],f=await fixture(records),indexFile=join(f.root,'index.sqlite');
  try {
    await refreshCodexHome(f.root,{indexFile});
    const row=withReadOnlyStore(indexFile,db=>db.prepare('SELECT m.model_id,m.recognition,u.total_input_context FROM usage_event u JOIN model m ON m.id=u.model_id').get());
    assert.equal(row.model_id,'unknown');assert.equal(row.recognition,'missing');assert.equal(row.total_input_context,100);
    const bad=structuredClone(a);bad.payload.usage=raw(2);bad.payload.turn_token_usage=raw(2);
    await appendFile(f.path,JSON.stringify(bad)+'\n');
    await assert.rejects(refreshCodexHome(f.root,{indexFile}),{code:'codex_response_usage_identity_conflict'});
    assert.equal(withReadOnlyStore(indexFile,db=>db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n),100);
    await writeFile(f.path,[...records.slice(0,-1),bad].map(r=>JSON.stringify(r)).join('\n')+'\n');
    await assert.rejects(refreshCodexHome(f.root,{indexFile}),{code:'codex_response_usage_identity_conflict'});
    assert.equal(withReadOnlyStore(indexFile,db=>db.prepare('SELECT SUM(total_input_context) n FROM usage_event').get().n),100);
  } finally {await rm(f.root,{recursive:true});}
});

test('persistent response identity suppresses physical copies and rejects changed quantities',async()=>{
  const f=await fixture([meta,context,response(1,'synthetic-a',1)]),indexFile=join(f.root,'index.sqlite');
  try{
    await refreshCodexHome(f.root,{indexFile});const db=openLocalIndexStore(indexFile);
    try{
      const r=db.prepare('SELECT * FROM usage_event LIMIT 1').get(),writer=createLocalIndexWriter(db);writer.begin();
      const source=writer.registerSource({sourceLocal:Buffer.alloc(32,91),sessionId:r.session_id,surfaceId:r.surface_id,path:join(f.root,'synthetic-copy.jsonl'),rolloutKey:'synthetic-copy',sizeBytes:0,mtimeMs:0});
      const e={sourceId:source.id,sourceOffset:1,observedAtMs:r.observed_at_ms,eventKey:r.event_key,sessionId:r.session_id,accountScopeId:r.account_scope_id,modelId:r.model_id,tierId:r.tier_id,surfaceId:r.surface_id,reasoningEffort:r.reasoning_effort,responseUsage:true,tokensInUncached:r.tokens_in_uncached,tokensInCacheRead:r.tokens_in_cache_read,tokensInCacheWrite:r.tokens_in_cache_write,tokensOutText:r.tokens_out_text,tokensOutReasoning:r.tokens_out_reasoning,tokensOutCombined:r.tokens_out_combined,totalInputContext:r.total_input_context};
      e.tierObservedAtMs=r.tier_observed_at_ms;
      e.cacheWriteAssumedZero=(r.flags&4)!==0;
      assert.equal(writer.writeUsageEvent(e),0);
      assert.throws(()=>writer.writeUsageEvent({...e,tokensInUncached:e.tokensInUncached+1}),{code:'codex_response_usage_identity_conflict'});
      assert.throws(()=>writer.writeUsageEvent({...e,observedAtMs:e.observedAtMs+1}),{code:'codex_response_usage_identity_conflict'});
      const changedModel=writer.internModel('gpt-6-astra','recognized');
      assert.throws(()=>writer.writeUsageEvent({...e,modelId:changedModel}),{code:'codex_response_usage_identity_conflict'});
      assert.throws(()=>writer.writeUsageEvent({...e,cacheWriteAssumedZero:!e.cacheWriteAssumedZero}),{code:'codex_response_usage_identity_conflict'});
      writer.rollback();assert.equal(db.prepare('SELECT COUNT(*) n FROM usage_event').get().n,1);
    }finally{db.close();}
  }finally{await rm(f.root,{recursive:true});}
});


test('deferred modern response tails preserve reconciled history through rescan, copies and rotation', async () => {
  const f = await fixture([meta, context, legacy(1, 1), response(2, 'synthetic-first', 1)]);
  const options = { indexFile: join(f.root, 'index.sqlite'), workerCount: 1 };
  const facts = () => withReadOnlyStore(options.indexFile, db => db.prepare('SELECT hex(event_key) AS id,tokens_in_uncached,tokens_in_cache_read,tokens_out_combined FROM usage_event ORDER BY event_key').all());
  try {
    await refreshCodexHome(f.root, options); const before = facts(); assert.equal(before.length, 1);
    const next = JSON.stringify(response(3, 'synthetic-next', 2)); await appendFile(f.path, next);
    await refreshCodexHome(f.root, options); assert.deepEqual(facts(), before); await refreshCodexHome(f.root, options); assert.deepEqual(facts(), before);
    await appendFile(f.path, '\n'); await refreshCodexHome(f.root, options); const completed = facts(); assert.equal(completed.length, 2);
    const archive = join(f.root, 'archived_sessions'); await mkdir(archive);
    const copy = join(archive, f.path.split(/[\\/]/).at(-1)); await copyFile(f.path, copy);
    await refreshCodexHome(f.root, options); assert.deepEqual(facts(), completed);
    await rename(f.path, join(f.root, 'retained-source')); await refreshCodexHome(f.root, options); assert.deepEqual(facts(), completed);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});


test('ignored and duplicate modern appends publish metadata without rewriting unchanged usage facts', async () => {
  const first = response(2, 'stable-response', 1);
  const f = await fixture([meta, context, first]);
  let db;
  try {
    await refreshCodexHome(f.root);
    db = openLocalIndexStore(join(f.root, 'index.sqlite'));
    const revision = () => Number(db.prepare('SELECT calculation_revision n FROM store_state').get().n);
    const baseline = revision();
    const scopeRows = db.prepare("SELECT COUNT(*) n FROM account_scope").get().n;
    const sequence = db.prepare('SELECT commit_seq n FROM store_state').get().n;
    db.exec(`CREATE TABLE candidate_write_audit(n INTEGER);
      CREATE TRIGGER candidate_usage_insert AFTER INSERT ON usage_event BEGIN INSERT INTO candidate_write_audit VALUES(1); END;
      CREATE TRIGGER candidate_usage_delete AFTER DELETE ON usage_event BEGIN INSERT INTO candidate_write_audit VALUES(1); END;`);
    db.close();
    for (const record of [rec(3, 'ignored', {}), first]) {
      await appendFile(f.path, JSON.stringify(record) + '\n');
      const refreshed = await refreshCodexHome(f.root);
      assert.equal(refreshed.usageEventsRemoved, 0);
      assert.equal(refreshed.usageEvents, 0);
      assert.equal(refreshed.sourcesSemanticNoop, 1);
      db = openLocalIndexStore(join(f.root, 'index.sqlite'));
      assert.equal(revision(), baseline);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM account_scope").get().n, scopeRows);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM candidate_write_audit').get().n, 0);
      assert.ok(db.prepare('SELECT commit_seq n FROM store_state').get().n > sequence);
      const source = db.prepare('SELECT scanned_bytes,size_bytes FROM source').get();
      assert.equal(source.scanned_bytes, source.size_bytes);
      db.close();
    }
    // Same quantities but genuinely different model evidence must invalidate.
    const changedContext = structuredClone(context); changedContext.payload.model = 'gpt-6-astra';
    await writeFile(f.path, [meta, changedContext, first].map(r => JSON.stringify(r)).join('\n') + '\n');
    await refreshCodexHome(f.root);
    db = openLocalIndexStore(join(f.root, 'index.sqlite'));
    assert.ok(revision() > baseline);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM usage_event').get().n, 1);
    db.close();
  } finally { if (db?.isOpen) db.close(); await rm(f.root, { recursive: true, force: true }); }
});
