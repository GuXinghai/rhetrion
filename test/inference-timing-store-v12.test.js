import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rename, rm, readFile, writeFile, appendFile } from 'node:fs/promises';
import { appendFileSync, mkdirSync, writeFileSync, openSync, readSync, fstatSync, closeSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createParser, createToolFreeParser, digest, METHOD, TOOL_FREE_METHOD, MAX_STATE_BYTES, INFERENCE_TIMING_PARSER_VERSION, codexSourceOwnerFromPath } from '../src/providers/codex/logs.js';
import { ingestTimingFile, ingestSshTimingSource, openTimingStore, readTimingRows,
  TIMING_STORE_SCHEMA_VERSIONS } from '../src/platform/inference-timing-store.js';
import { createTimingFilesystem } from '../src/platform/inference-timing-filesystem.js';

const BASE = Date.parse('2026-09-01T12:00:00Z');
const rec = (ms, type, payload) => ({ timestamp: new Date(BASE + ms).toISOString(), type, payload });
const fixture = () => [
  rec(0, 'session_meta', { id: 'synthetic-session' }),
  rec(0, 'event_msg', { type: 'task_started', turn_id: 'synthetic-turn' }),
  rec(0, 'turn_context', { turn_id: 'synthetic-turn', model: 'gpt-5.6-sol', effort: 'high' }),
  rec(1000, 'event_msg', { type: 'item_completed', thread_id: 'synthetic-session', turn_id: 'synthetic-turn',
    item: { type: 'Reasoning' }, started_at_ms: BASE, completed_at_ms: BASE + 1000 }),
  rec(1000, 'token_usage_record', { thread_id: 'synthetic-session', turn_id: 'synthetic-turn', response_id: 'synthetic-response',
    usage: { output_tokens: 100, reasoning_output_tokens: 50 },
    turn_token_usage: { output_tokens: 100, reasoning_output_tokens: 50 } }),
  rec(1000, 'event_msg', { type: 'task_complete', turn_id: 'synthetic-turn', duration_ms: 1000, time_to_first_token_ms: 200 }),
];
const namedFixture = (name, model = 'gpt-5.6-sol') => {
  const rows = JSON.parse(JSON.stringify(fixture())
    .replaceAll('synthetic-session', `synthetic-session-${name}`)
    .replaceAll('synthetic-turn', `synthetic-turn-${name}`)
    .replaceAll('synthetic-response', `synthetic-response-${name}`));
  Object.assign(rows.find(row => row.type === 'turn_context').payload, { model });
  return rows;
};
const lines = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
const syntheticNative = (() => {
  const guards = new Set(), sources = new Map();
  const identity = { volumeSerialNumber: '0000000000000001', fileId: '00000000000000000000000000000002', linkCount: 1 };
  return {
    credentialAuditFileGuardContractVersion: 'windows-credential-audit-file-guard-v1',
    credentialAuditFileGuardSafe: true,
    ensureDirectory: path => mkdirSync(path, { recursive: true, mode: 0o700 }),
    createFile: (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 }),
    inspectPath: path => lstatSync(path),
    acquireCredentialAuditFileGuard(path) { const guard = { path }; guards.add(guard); return { guard, identity }; },
    releaseCredentialAuditFileGuard(guard) { assert.ok(guards.delete(guard), 'only live guards are released'); },
    closeSourceFile(lease) { closeSync(sources.get(lease)); sources.delete(lease); },
    openSourceFile(path) { const lease = {}; sources.set(lease, openSync(path, 'r')); return lease; },
    statSourceFile(lease) { return fstatSync(sources.get(lease)); },
    readSourceFile(lease, position, length) {
      assert.ok(length <= 65_536);
      const data = Buffer.alloc(length);
      return data.subarray(0, readSync(sources.get(lease), data, 0, length, position));
    },
  };
})();
const syntheticFilesystem = createTimingFilesystem({ platform: 'win32', loadWindowsBinding: () => syntheticNative });
const options = { createParser, digest, METHOD, MAX_STATE_BYTES, filesystem: syntheticFilesystem };
const previousLocalParser = parse => (key, saved, onTurn) => parse(key, saved, ({ legacyKey, ...row }) => {
  onTurn({ ...row, key: legacyKey });
}, { legacyLocalKeys: true });

test('local replay can associate an exact historical timing key across a saved parser checkpoint', () => {
  const key = Buffer.alloc(32, 7);
  const rows = fixture();
  const received = [];
  const parse = (parser, records) => {
    for (const [index, record] of records.entries()) parser.line(Buffer.from(JSON.stringify(record)), index + 1, false);
  };
  const current = createParser(key, null, row => received.push(row), { legacyLocalKeys: true });
  parse(current, rows.slice(0, 3));
  const saved = JSON.parse(JSON.stringify(current.state()));
  const resumed = createParser(key, saved, row => received.push(row), { legacyLocalKeys: true });
  parse(resumed, rows.slice(3));
  const previousOwner = digest(key, 'session', 'synthetic-session');
  const previousTurn = digest(key, 'turn', `${previousOwner}/synthetic-turn`);
  assert.equal(received.length, 1);
  assert.equal(received[0].legacyKey, previousTurn);
  assert.notEqual(received[0].key, previousTurn);
  assert.ok(!JSON.stringify(saved).includes('synthetic-session'));
  assert.ok(!JSON.stringify(saved).includes('synthetic-turn'));
});

test('session_id-only timing sources ingest and resume without inventing a historical id alias', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-session-id-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rows = fixture();
  rows[0].payload = { session_id: 'synthetic-session' };
  const file = join(root, 'source.jsonl');
  await writeFile(file, lines(rows));
  for (const [name, factory, method] of [
    ['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD],
  ]) {
    const received = [], parser = factory(Buffer.alloc(32, 7), null, row => received.push(row), { legacyLocalKeys: true });
    for (const [index, record] of rows.entries()) parser.record(record, index);
    assert.equal(received.length, 1);
    assert.equal(Object.hasOwn(received[0], 'legacyKey'), false, 'v25 derived old aliases only from id');
    assert.equal(parser.state().legacyOwn, undefined);
    const config = { ...options, createParser: factory, METHOD: method, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
    const directory = join(root, name);
    let store = await openTimingStore(directory, config);
    try {
      await ingestTimingFile(store, file);
      const expected = readTimingRows(store);
      assert.equal(expected.length, 1);
      assert.equal(expected[0].tokens, 100);
      store.close(); store = await openTimingStore(directory, config);
      assert.deepEqual(await ingestTimingFile(store, file), { bytes: 0, unchanged: true });
      assert.deepEqual(readTimingRows(store), expected);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM timing_turn_alias').get().n, 0);
    } finally { store.close(); }
  }
});

test('a repeated bound owner header preserves a pending timing turn across restart while API and foreign headers refuse', () => {
  for (const factory of [createParser, createToolFreeParser]) {
    for (const fork of [false, true]) {
      const rows = fixture();
      if (fork) rows[0].payload.forked_from_id = 'synthetic-parent';
      const config = { sourceOwner: 'synthetic-session', legacyLocalKeys: true }, key = Buffer.alloc(32, 7);
      const received = [], before = factory(key, null, row => received.push(row), config);
      rows.slice(0, 4).forEach((record, index) => before.record(record, index));
      const state = structuredClone(before.state());
      const resumed = factory(key, state, row => received.push(row), config);
      resumed.record(rows[0], 4);
      assert.equal(resumed.state().blocked, false);
      rows.slice(4).forEach((record, index) => resumed.record(record, index + 5));
      assert.equal(received.length, 1);
      assert.equal(received[0].tokens, 100);
      assert.equal(received[0].ttft, 200);
      for (const payload of [{ id: 'synthetic-session', model_provider: 'synthetic-api' },
        { id: 'synthetic-foreign' }]) {
        const rejected = [], p = factory(key, structuredClone(before.state()), row => rejected.push(row), config);
        p.record(rec(0, 'session_meta', payload), 4);
        rows.slice(4).forEach((record, index) => p.record(record, index + 5));
        assert.equal(rejected.length, 0);
        if (!fork || payload.model_provider) assert.equal(p.state().blocked, true);
      }
    }
  }
});

test('explicit parent or conflicting context cannot relabel own receipts while anonymous own context remains supported', () => {
  for (const factory of [createParser, createToolFreeParser]) {
    for (const identity of [{ thread_id: 'synthetic-parent' },
      { thread_id: 'synthetic-session', thread_settings: { thread_id: 'synthetic-parent' } }]) {
      const rows = fixture();
      rows[0].payload.forked_from_id = 'synthetic-parent';
      rows.splice(3, 0, rec(0, 'turn_context', { turn_id: 'synthetic-turn',
        model: 'gpt-6.2-astra', effort: 'high', ...identity }));
      const received = [], parser = factory(Buffer.alloc(32, 7), null, row => received.push(row),
        { sourceOwner: 'synthetic-session', legacyLocalKeys: true });
      rows.forEach((record, index) => parser.record(record, index));
      assert.equal(received.length, 1);
      assert.equal(received[0].model, 'gpt-5.6-sol');
      assert.equal(received[0].tokens, 100);
      assert.equal(received[0].ttft, 200);
    }
  }
});

test('a future global context cannot attribute an earlier turn while its independent timing remains readable', () => {
  for (const contextAt of [-10, 50]) {
    const rows = [
      rec(0, 'session_meta', { id: 'synthetic-session' }),
      rec(contextAt, 'turn_context', { turn_id: 'synthetic-other-turn', model: 'gpt-5.6-sol', effort: 'high' }),
      rec(0, 'event_msg', { type: 'task_started', turn_id: 'synthetic-turn' }),
      rec(10, 'event_msg', { type: 'item_completed', thread_id: 'synthetic-session', turn_id: 'synthetic-turn',
        item: { type: 'Reasoning' }, started_at_ms: BASE, completed_at_ms: BASE + 10 }),
      rec(20, 'token_usage_record', { thread_id: 'synthetic-session', turn_id: 'synthetic-turn', response_id: 'synthetic-response',
        usage: { output_tokens: 100, reasoning_output_tokens: 50 },
        turn_token_usage: { output_tokens: 100, reasoning_output_tokens: 50 } }),
      rec(30, 'event_msg', { type: 'task_complete', turn_id: 'synthetic-turn', duration_ms: 30, time_to_first_token_ms: 8 }),
    ];
    const received = [], parser = createParser(Buffer.alloc(32, 7), null, row => received.push(row));
    rows.forEach((record, index) => parser.record(record, index));
    assert.equal(received.length, 1);
    assert.equal(received[0].model, contextAt <= 0 ? 'gpt-5.6-sol' : null);
    assert.equal(received[0].effort, contextAt <= 0 ? 'high' : null);
    assert.equal(received[0].tokens, 100);
    assert.equal(received[0].ttft, 8);
    assert.equal(received[0].sample_duration, 20);
    assert.equal(received[0].turn_duration, 30);
  }
});

test('unknown model context preserves independent own completion and latency across local and bound fork turns', () => {
  for (const factory of [createParser, createToolFreeParser]) {
    for (const fork of [false, true]) {
      const rows = fixture();
      if (fork) rows[0].payload.forked_from_id = 'synthetic-parent';
      rows[2].payload.model = null;
      const received = [], parser = factory(Buffer.alloc(32, 7), null, row => received.push(row),
        { sourceOwner: 'synthetic-session', legacyLocalKeys: true });
      rows.forEach((record, index) => parser.record(record, index));
      assert.equal(received.length, 1);
      assert.equal(received[0].model, null);
      assert.equal(received[0].effort, null);
      assert.equal(received[0].tokens, 100);
      assert.equal(received[0].ttft, 200);
      assert.equal(received[0].turn_duration, 1000);
    }
  }
});

test('replay recovers explicit Astra evidence across interruption without guessing unknowns', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-astra-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), missing = join(root, 'missing.jsonl');
  const filler = lines(Array.from({ length: 64 }, () => rec(0, 'synthetic_ignored', { count: 1 })));
  await writeFile(file, lines(namedFixture('astra', 'gpt-6.3-astra')) + filler);
  await writeFile(missing, lines(namedFixture('missing', null)));
  for (const [name, parser, method] of [['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD]]) {
    const directory = join(root, name);
    const current = { ...options, createParser: parser, METHOD: method, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
    // Simulate the null identity retained by v26 while preserving the actual input.
    const previous = { ...current, parserVersion: 26, createParser: (key, saved, onTurn, settings) =>
      parser(key, saved, row => onTurn({ ...row, model: null, effort: null }), settings) };
    let store = await openTimingStore(directory, previous);
    try {
      await ingestTimingFile(store, file);
      await ingestTimingFile(store, missing);
      assert.deepEqual(readTimingRows(store).map(r => r.model), [null, null]);
    } finally { store.close(); }
    store = await openTimingStore(directory, current);
    try {
      await ingestTimingFile(store, file, { maxBytes: 2048 });
      assert.deepEqual(readTimingRows(store).map(r => r.model), [null, null]);
    } finally { store.close(); }
    store = await openTimingStore(directory, current);
    try {
      await ingestTimingFile(store, file);
      await ingestTimingFile(store, missing);
      assert.equal((await ingestTimingFile(store, file)).unchanged, true);
      const rows = readTimingRows(store);
      assert.equal(rows.length, 2);
      assert.equal(rows.filter(r => r.model === 'gpt-6.3-astra').length, 1);
      assert.equal(rows.filter(r => r.model === null).length, 1);
    } finally { store.close(); }
    await assert.rejects(openTimingStore(directory, previous), /incompatible_parser_version/);
  }
});

test('revision 28 withholds old generation speed until a complete replay and preserves TTFT', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-speed-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), directory = join(root, 'timing');
  const input = fixture();
  Object.assign(input[3].payload, { item: { type: 'AgentMessage' },
    started_at_ms: BASE + 990, completed_at_ms: BASE + 993 });
  input[4].payload.usage.reasoning_output_tokens = 0;
  input[4].payload.turn_token_usage.reasoning_output_tokens = 0;
  await writeFile(file, lines(input));
  const prior = { ...options, parserVersion: 27, createParser: (key, saved, emit, settings) =>
    createParser(key, saved, row => emit({ ...row, duration: 10, sample_duration: 10 }), settings) };
  const old = await openTimingStore(directory, prior);
  try { await ingestTimingFile(old, file); } finally { old.close(); }
  const current = await openTimingStore(directory, { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION });
  const read = () => readTimingRows(current, { currentSpeedOnly: true });
  try {
    assert.equal(readTimingRows(current)[0].sample_duration, 10);
    assert.equal(read()[0].sample_duration, null);
    assert.equal(read()[0].ttft, 200);
    await ingestTimingFile(current, file);
    assert.equal((await ingestTimingFile(current, file)).unchanged, true);
    assert.deepEqual(read().map(r => [r.sample_duration, r.sample_tokens, r.ttft]), [[800, 100, 200]]);
  } finally { current.close(); }
  await assert.rejects(openTimingStore(directory, prior), /incompatible_parser_version/);
});

test('continued exact duplicate evidence survives replacement of either source and restart', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-duplicate-replacement-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [first, duplicate] = ['first.jsonl', 'duplicate.jsonl'].map(name => join(root, name));
  const directory = join(root, 'store');
  const config = { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
  await writeFile(first, lines(fixture()));
  await writeFile(duplicate, lines(fixture()));
  const store = await openTimingStore(directory, config);
  try {
    await ingestTimingFile(store, first);
    await ingestTimingFile(store, duplicate);
    assert.equal(readTimingRows(store).length, 1);
  } finally { await store.close(); }
  await writeFile(first, lines(fixture().slice(0, 1)));
  const resumed = await openTimingStore(directory, config);
  try {
    assert.equal((await ingestTimingFile(resumed, first)).replayed, true);
    assert.equal((await ingestTimingFile(resumed, duplicate)).unchanged, true);
    assert.equal(readTimingRows(resumed).length, 1, 'the other source still has the complete turn');
    await writeFile(duplicate, lines(fixture().slice(0, 1)));
    assert.equal((await ingestTimingFile(resumed, duplicate)).replayed, true);
    assert.deepEqual(readTimingRows(resumed), [], 'verified replacements both removed the turn');
  } finally { await resumed.close(); }
});

test('a renamed local rollout joins its retained pre-v23 timing identity during an upgrade', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-legacy-rename-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [before, after] = ['before.jsonl', 'after.jsonl'].map(name => join(root, name));
  const directory = join(root, 'store');
  await writeFile(before, lines(fixture()));
  const previous = await openTimingStore(directory, { ...options, createParser: previousLocalParser(createParser), parserVersion: 22 });
  let original;
  try {
    await ingestTimingFile(previous, before);
    original = readTimingRows(previous);
    assert.equal(original.length, 1);
  } finally { await previous.close(); }
  await rename(before, after);
  const current = await openTimingStore(directory, { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION });
  try {
    await ingestTimingFile(current, after);
    assert.deepEqual(readTimingRows(current), original, 'the unavailable old source is evidence for the same turn');
    assert.equal(current.db.prepare('SELECT COUNT(*) AS count FROM turn').get().count, 2);
    assert.equal(current.db.prepare('SELECT COUNT(*) AS count FROM timing_turn_alias').get().count, 1);
    await writeFile(before, lines(fixture().slice(0, 1)));
    await ingestTimingFile(current, before);
    assert.deepEqual(readTimingRows(current), original, 'removing the historical source preserves the renamed source');
    await writeFile(after, lines(fixture().slice(0, 1)));
    await ingestTimingFile(current, after);
    assert.deepEqual(readTimingRows(current), []);
  } finally { await current.close(); }
});

test('a proved alias from either paired timing store can join a still-historical measurement', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-complementary-alias-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const migrated of ['primary', 'supplement']) {
    const [oldPath, newPath] = [`${migrated}-old.jsonl`, `${migrated}-new.jsonl`].map(name => join(root, name));
    const source = fixture();
    source.splice(3, 0, rec(500, 'response_item', { type: 'message', role: 'assistant' }));
    await writeFile(oldPath, lines(source));
    const stores = [['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD]];
    const correlationKey = Buffer.alloc(32, 7);
    for (const [role, parse, method] of stores) {
      const dir = join(root, `${migrated}-${role}`);
      const previous = await openTimingStore(dir, { ...options, correlationKey, METHOD: method,
        createParser: previousLocalParser(parse), parserVersion: 22 });
      try { await ingestTimingFile(previous, oldPath); }
      finally { await previous.close(); }
    }
    await rename(oldPath, newPath);
    const now = await Promise.all(stores.map(([role, parse, method]) => openTimingStore(join(root, `${migrated}-${role}`), {
      ...options, correlationKey, METHOD: method, createParser: parse, parserVersion: INFERENCE_TIMING_PARSER_VERSION,
    })));
    const [primary, supplement] = now;
    try {
      const current = migrated === 'primary' ? primary : supplement;
      const historical = migrated === 'primary' ? supplement : primary;
      await ingestTimingFile(current, newPath);
      const rows = readTimingRows(primary, { supplement });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].tool_free_tokens, 100);
      assert.equal(rows[0].tool_free_duration, 1000);
      const { legacy_key } = current.db.prepare('SELECT legacy_key FROM timing_turn_alias').get();
      historical.db.prepare('INSERT INTO timing_turn_alias VALUES (?,?)').run(legacy_key, Buffer.alloc(32, 123));
      assert.equal(readTimingRows(primary, { supplement })[0].tool_free_tokens, undefined,
        'two incompatible aliases do not transfer a measurement');
    } finally { for (const store of now) await store.close(); }
  }
});

test('cross-source conflicts remain explicit until a replacement removes the conflicting observation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-source-conflict-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [first, other] = ['first.jsonl', 'other.jsonl'].map(name => join(root, name));
  const config = { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
  await writeFile(first, lines(fixture()));
  const conflicting = fixture();
  conflicting.at(-1).payload.time_to_first_token_ms = 500;
  await writeFile(other, lines(conflicting));
  const store = await openTimingStore(join(root, 'store'), config);
  try {
    await ingestTimingFile(store, first);
    await ingestTimingFile(store, other);
    const rows = readTimingRows(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].quality, 'conflicting_duplicate');
    assert.equal(rows[0].ttft, null);
    assert.equal(rows[0].model, null);
    await writeFile(first, lines(fixture().slice(0, 1)));
    await ingestTimingFile(store, first);
    assert.equal((await ingestTimingFile(store, other)).unchanged, true);
    assert.deepEqual(readTimingRows(store).map(({ model, ttft }) => ({ model, ttft })),
      [{ model: 'gpt-5.6-sol', ttft: 500 }]);
  } finally { await store.close(); }
});

test('two staged replacements for the same logical turn resume independently', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-staging-same-turn-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [first, other] = ['first.jsonl', 'other.jsonl'].map(name => join(root, name));
  const config = { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
  await writeFile(first, lines(fixture()));
  await writeFile(other, lines(fixture()));
  const directory = join(root, 'store');
  const initial = await openTimingStore(directory, config);
  try {
    await ingestTimingFile(initial, first);
    await ingestTimingFile(initial, other);
    const updated = fixture();
    updated.at(-1).payload.time_to_first_token_ms = 600;
    const completedPrefix = lines(updated);
    const padding = lines(Array.from({ length: 80 }, () => rec(1000, 'synthetic_ignored', {})));
    for (const path of [first, other]) {
      await writeFile(path, completedPrefix + padding);
      const staged = await ingestTimingFile(initial, path, { maxBytes: Buffer.byteLength(completedPrefix) });
      assert.equal(staged.replayed, true);
      assert.ok(staged.remaining > 0);
    }
    assert.equal(initial.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 2);
    assert.equal(readTimingRows(initial)[0].ttft, 200);
  } finally { await initial.close(); }
  const resumed = await openTimingStore(directory, config);
  try {
    await ingestTimingFile(resumed, first);
    assert.equal(readTimingRows(resumed)[0].quality, 'conflicting_duplicate');
    await ingestTimingFile(resumed, other);
    const rows = readTimingRows(resumed);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ttft, 600);
    assert.equal(resumed.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 0);
  } finally { await resumed.close(); }
});

test('SSH projected turns survive empty and partial local copies and an exact turn counts once', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ssh-timing-pages-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = await openTimingStore(join(root,'store'),{ ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION });
  try {
    const projectId = (type, id) => createHash('sha256').update(`codex-ssh-${type}/v1\0${id}`).digest('hex');
    const threadKey=projectId('thread', 'synthetic-session-1'), key='b'.repeat(64);
    const before={device:'1',inode:'2',ctime:'1',mtime:'1',size:500};
    const after={...before,mtime:'2',size:900};
    const events=n => {
      const rows=namedFixture(String(n),'gpt-6.2-astra');
      if(n===1) rows.splice(1,0,rec(0,'event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'default'}}));
      else rows.shift();
      for(const row of rows) {
        if(n===2)row.timestamp=new Date(Date.parse(row.timestamp)+2000).toISOString();
        if(row.payload.id)row.payload.id=threadKey;
        if(row.payload.thread_id)row.payload.thread_id=threadKey;
        if(row.payload.turn_id)row.payload.turn_id=projectId('turn', row.payload.turn_id);
        if(n===2&&row.payload.item){row.payload.started_at_ms+=2000;row.payload.completed_at_ms+=2000;}
      }
      return rows.map((record,index)=>({end:(n===1?0:500)+(index+1)*50,record}));
    };
    const requests=[];
    const reader={readTiming:async request=>{
      requests.push(request);
      const n=request.offset===undefined?1:2, stat=n===1?before:after;
      return {status:'page',stat,offset:stat.size,bytesRead:n===1?500:400,
        anchor:'c'.repeat(64),deferred:false,threadKey,observations:events(n)};
    }};
    const ingest=stat=>ingestSshTimingSource(store,{reader,namespace:'synthetic-host',source:{key,stat}});
    assert.equal((await ingest(before)).bytes,500);
    const first=readTimingRows(store)[0];
    assert.equal(first.model,'gpt-6.2-astra');assert.equal(first.speed_mode,'standard');
    assert.equal(first.sample_tokens,100);assert.equal(first.ttft,200);
    assert.deepEqual(await ingest(before),{bytes:0,unchanged:true});
    assert.equal(requests.length,1);
    assert.equal((await ingest(after)).bytes,400);
    assert.equal(requests.at(-1).offset,500);
    assert.equal(readTimingRows(store).length,2);
    const local = join(root, 'copy.jsonl');
    await writeFile(local, '');
    await ingestTimingFile(store, local);
    assert.equal(readTimingRows(store).length,2);
    const localRows=namedFixture('1','gpt-6.2-astra');
    localRows.splice(1,0,rec(0,'event_msg',{type:'thread_settings_applied',thread_settings:{service_tier:'default'}}));
    await writeFile(local, lines(localRows));
    await ingestTimingFile(store, local);
    assert.equal(readTimingRows(store).length,2);
    assert.ok(readTimingRows(store).every(row=>row.model==='gpt-6.2-astra'));
  } finally { store.close(); }
});

test('terminal API timing sources skip unread bodies and long appends without advancing cursors or revisions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-api-marginal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl');
  const rows = fixture(); rows[0].payload.model_provider = 'synthetic-api';
  const filler = lines(Array.from({ length: 2048 }, () => rec(0, 'synthetic_ignored', { count: 1 })));
  for (const [name, parser, method] of [['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD]]) {
    await writeFile(file, lines(rows) + filler, { mode: 0o600 });
    const directory = join(root, name);
    const config = { ...options, createParser: parser, METHOD: method, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
    let store = await openTimingStore(directory, config);
    try {
      await ingestTimingFile(store, file, { maxBytes: 4096 });
      const baseline = store.db.prepare('SELECT * FROM source').get();
      assert.equal(JSON.parse(baseline.state).blocked, true);
      assert.equal(JSON.parse(baseline.snapshot).exhausted, false);
      assert.deepEqual(readTimingRows(store), []);
      for (const append of ['', filler + filler, filler]) {
        if (append) await appendFile(file, append);
        let linesRead = 0;
        assert.deepEqual(await ingestTimingFile(store, file, { onReadLine: () => linesRead++ }), { bytes: 0, unchanged: true });
        assert.equal(linesRead, 0);
        assert.deepEqual(store.db.prepare('SELECT * FROM source').get(), baseline);
        store.close(); store = await openTimingStore(directory, config);
        assert.deepEqual(readTimingRows(store), []);
      }
      const aborted = new AbortController(); aborted.abort();
      await assert.rejects(ingestTimingFile(store, file, { signal: aborted.signal }));
      assert.deepEqual(store.db.prepare('SELECT * FROM source').get(), baseline);
      await writeFile(file, lines(fixture()), { mode: 0o600 });
      await ingestTimingFile(store, file);
      assert.equal(readTimingRows(store).length, 1, 'a changed authenticated prefix must be replayed and can become eligible');
    } finally { store.close(); }
  }
});

test('blocked timing sources still complete parser upgrades and staged source recovery', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-blocked-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl');
  const excluded = fixture(); excluded[0].payload.model_provider = 'synthetic-api';
  const filler = lines(Array.from({ length: 128 }, () => rec(0, 'synthetic_ignored', { count: 1 })));
  for (const [name, parser, method] of [['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD]]) {
    const directory = join(root, name);
    const config = { ...options, createParser: parser, METHOD: method };
    await writeFile(file, lines(excluded) + filler);
    let store = await openTimingStore(directory, { ...config, parserVersion: INFERENCE_TIMING_PARSER_VERSION - 1 });
    await ingestTimingFile(store, file);
    assert.equal(JSON.parse(store.db.prepare('SELECT state FROM source').get().state).blocked, true);
    store.close();
    store = await openTimingStore(directory, { ...config, parserVersion: INFERENCE_TIMING_PARSER_VERSION });
    try {
      let parsed = 0;
      const upgrade = await ingestTimingFile(store, file, { maxBytes: 1024, onReadLine: () => parsed++ });
      assert.ok(upgrade.bytes > 0 && parsed > 0, 'a terminal old parser must not suppress a new parser replay');
      assert.equal(store.db.prepare('SELECT replay_parser_version FROM source').get().replay_parser_version, INFERENCE_TIMING_PARSER_VERSION);
      await ingestTimingFile(store, file);
      assert.equal(store.db.prepare('SELECT parser_version FROM source').get().parser_version, INFERENCE_TIMING_PARSER_VERSION);
      assert.deepEqual(readTimingRows(store), []);
      await writeFile(file, lines(fixture()));
      await ingestTimingFile(store, file);
      const validRows = readTimingRows(store);
      assert.equal(validRows.length, 1);
      await writeFile(file, lines(excluded) + filler);
      await ingestTimingFile(store, file, { maxBytes: 1024 });
      assert.deepEqual(readTimingRows(store), validRows, 'blocked staged replay keeps last-good rows until EOF');
      const pending = store.db.prepare('SELECT * FROM source').get();
      assert.equal(pending.rebuild_kind, 'source');
      assert.equal(JSON.parse(pending.state).blocked, true);
      const cancelled = new AbortController();
      await assert.rejects(ingestTimingFile(store, file, { signal: cancelled.signal, onReadLine: () => cancelled.abort() }));
      assert.deepEqual(store.db.prepare('SELECT * FROM source').get(), pending);
      await ingestTimingFile(store, file);
      assert.deepEqual(readTimingRows(store), []);
      assert.equal(store.db.prepare('SELECT rebuild_kind FROM source').get().rebuild_kind, 'none');
    } finally { store.close(); }
  }
});

test('a locally bound fork previously blocked by the old parser recovers atomically and only once', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-fork-parser-repair-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = '00000000-0000-4000-8000-000000000001';
  const file = join(root, `rollout-2026-09-01T12-00-00-${owner}.jsonl`);
  const rows = JSON.parse(JSON.stringify(fixture()).replaceAll('synthetic-session', owner));
  rows[0].payload.forked_from_id = 'synthetic-parent';
  const filler = lines(Array.from({ length: 128 }, () => rec(0, 'synthetic_ignored', { count: 1 })));
  await writeFile(file, lines(rows) + filler);
  const oldBlockedParser = (key, saved, onTurn) => createParser(key, saved, onTurn);
  for (const [name, parser, method] of [
    ['primary', createParser, METHOD], ['supplement', createToolFreeParser, TOOL_FREE_METHOD],
  ]) {
    const directory = join(root, name);
    const config = { ...options, createParser: oldBlockedParser, METHOD: method,
      parserVersion: INFERENCE_TIMING_PARSER_VERSION - 1 };
    let store = await openTimingStore(directory, config);
    await ingestTimingFile(store, file);
    assert.equal(JSON.parse(store.db.prepare('SELECT state FROM source').get().state).blocked, true);
    assert.deepEqual(readTimingRows(store), []);
    const priorSource = store.db.prepare('SELECT * FROM source').get();
    store.close();
    const current = { ...config, createParser: parser, parserVersion: INFERENCE_TIMING_PARSER_VERSION,
      sourceOwnerFromPath: codexSourceOwnerFromPath };
    store = await openTimingStore(directory, current);
    try {
      const partial = await ingestTimingFile(store, file, { maxBytes: Buffer.byteLength(lines(rows)) });
      assert.equal(partial.replayed, true);
      assert.equal(partial.invalidated, false);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM parser_replay_turn').get().n, 1);
      assert.deepEqual(readTimingRows(store), []);
      const staged = store.db.prepare('SELECT * FROM source').get();
      assert.equal(staged.parser_version, priorSource.parser_version);
      assert.equal(staged.replay_parser_version, INFERENCE_TIMING_PARSER_VERSION);
      const abort = new AbortController();
      await assert.rejects(ingestTimingFile(store, file, { signal: abort.signal, onReadLine: () => abort.abort() }));
      assert.deepEqual(store.db.prepare('SELECT * FROM source').get(), staged);
      store.close(); store = await openTimingStore(directory, current);
      const complete = await ingestTimingFile(store, file);
      assert.equal(complete.invalidated, true);
      const result = readTimingRows(store);
      assert.equal(result.length, 1);
      assert.equal(result[0].tokens, 100);
      assert.equal(result[0].ttft, 200);
      assert.equal(result[0].turn_duration, 1000);
      assert.deepEqual(await ingestTimingFile(store, file), { bytes: 0, unchanged: true });
      assert.deepEqual(readTimingRows(store), result);
      assert.equal(store.db.prepare('SELECT COUNT(*) n FROM parser_replay_turn').get().n, 0);
      assert.equal(store.db.prepare('SELECT parser_version FROM source').get().parser_version, INFERENCE_TIMING_PARSER_VERSION);
    } finally { store.close(); }
  }
});

test('rejects unconverted and foreign timing stores without writing their original bytes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-v12-schema-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'timing'); await mkdir(directory, { mode: 0o700 });
  const file = join(directory, 'timing-experiment.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE metadata (key BLOB NOT NULL CHECK(length(key)=32));
    CREATE TABLE source (id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL,
      fingerprint TEXT NOT NULL, cursor INTEGER NOT NULL, snapshot TEXT NOT NULL,
      state TEXT NOT NULL CHECK(length(state)<=${MAX_STATE_BYTES}));
    CREATE TABLE turn (key BLOB PRIMARY KEY, source INTEGER NOT NULL, offset INTEGER NOT NULL,
      at INTEGER NOT NULL, model TEXT, effort TEXT, tokens INTEGER, reasoning INTEGER,
      duration INTEGER, ttft INTEGER, responses INTEGER NOT NULL, covered INTEGER NOT NULL,
      quality TEXT NOT NULL, sample_tokens INTEGER, sample_reasoning INTEGER,
      sample_duration INTEGER, sample_responses INTEGER NOT NULL,
      sample_total_responses INTEGER NOT NULL, sample_method TEXT) WITHOUT ROWID;
    CREATE INDEX turn_time ON turn(at);
    INSERT INTO metadata VALUES (X'0707070707070707070707070707070707070707070707070707070707070707');
    INSERT INTO turn VALUES (X'0909090909090909090909090909090909090909090909090909090909090909', 1, 4,
      ${BASE}, 'gpt-5.6-sol', 'high', 100, 50, 1000, 200, 1, 1, 'complete',
      100, 50, 1000, 1, 1, 'receipt');
    PRAGMA application_id=0x54425450;
    PRAGMA user_version=${METHOD};
  `);
  db.close();
  await chmod(file, 0o600);
  for (const version of [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
    const setup = new DatabaseSync(file);
    setup.exec(`PRAGMA user_version=${version}`);
    setup.close();
    const before = await readFile(file);
    const calls = [];
    await assert.rejects(openTimingStore(directory, {
      ...options,
      databaseFactory(path, connectionOptions) {
        assert.equal(connectionOptions.readOnly, true);
        const connection = new DatabaseSync(path, connectionOptions);
        return {
          prepare: connection.prepare.bind(connection),
          exec(sql) { calls.push(sql); return connection.exec(sql); },
          close: connection.close.bind(connection),
          get isOpen() { return connection.isOpen; },
        };
      },
    }), version === TIMING_STORE_SCHEMA_VERSIONS[METHOD] ? /incompatible_timing_identity/u : /incompatible_database/u);
    assert.deepEqual(calls, [], 'refusal runs no DDL or write pragmas');
    assert.deepEqual(await readFile(file), before, 'unconverted evidence is preserved byte for byte');
  }
});

test('foreign identity markers and duplicate correlation metadata are refused before writable reopening', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-identity-refusal-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const malformed of ['foreign-namespace', 'duplicate-metadata']) {
    const directory = join(root, malformed);
    const store = await openTimingStore(directory, options);
    const file = store.file;
    store.close();
    const setup = new DatabaseSync(file);
    setup.exec('ALTER TABLE metadata RENAME TO original_metadata; CREATE TABLE metadata (key BLOB, identity_version TEXT)');
    setup.exec('INSERT INTO metadata SELECT key,identity_version FROM original_metadata');
    if (malformed === 'foreign-namespace') setup.exec("UPDATE metadata SET identity_version='synthetic-foreign-v1'");
    else setup.exec('INSERT INTO metadata SELECT key,identity_version FROM original_metadata');
    setup.exec('DROP TABLE original_metadata');
    setup.close();
    const before = await readFile(file);
    let connections = 0;
    await assert.rejects(openTimingStore(directory, {
      ...options,
      databaseFactory(path, connectionOptions) {
        connections += 1;
        assert.equal(connectionOptions.readOnly, true);
        return new DatabaseSync(path, connectionOptions);
      },
    }), /incompatible_timing_identity/u);
    assert.equal(connections, 1, 'no writable connection is opened for an unknown identity');
    assert.deepEqual(await readFile(file), before);
  }
});

test('parser upgrades replay unchanged verified sources once without changing stable turn identities', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-parser-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl');
  const rows = fixture();
  Object.assign(rows.find(row => row.type === 'turn_context').payload, { model: 'gpt-6.1-sol', service_tier: 'ultrafast' });
  await writeFile(file, lines(rows), { mode: 0o600 });
  for (const [name, parser, method, newSchema] of [
    ['primary', createParser, METHOD, TIMING_STORE_SCHEMA_VERSIONS[METHOD]],
    ['supplement', createToolFreeParser, TOOL_FREE_METHOD, TIMING_STORE_SCHEMA_VERSIONS[TOOL_FREE_METHOD]],
  ]) {
    const directory = join(root, name);
    const config = { ...options, createParser: parser, METHOD: method };
    const old = await openTimingStore(directory, config);
    await ingestTimingFile(old, file);
    old.db.prepare("UPDATE turn SET speed_mode='other',model=NULL").run();
    const oldKey = Buffer.from(old.db.prepare('SELECT key FROM turn').get().key);
    const oldRows = readTimingRows(old);
    old.close();
    const current = await openTimingStore(directory, { ...config, parserVersion: INFERENCE_TIMING_PARSER_VERSION });
    try {
      assert.equal(current.db.prepare('PRAGMA user_version').get().user_version, newSchema);
      assert.deepEqual(readTimingRows(current), oldRows, 'opening only adds provenance; it does not relabel old evidence');
      assert.equal(readTimingRows(current, { withRevision: true }).sources[0].parserVersion, 0);
      const before = current.db.prepare('SELECT * FROM source').get();
      const cancel = new AbortController();
      await assert.rejects(ingestTimingFile(current, file, { signal: cancel.signal, onReadLine: () => cancel.abort() }), /cancelled/u);
      assert.deepEqual(current.db.prepare('SELECT * FROM source').get(), before);
      assert.deepEqual(readTimingRows(current), oldRows, 'cancelled replay preserves earlier measurements');
      const replay = await ingestTimingFile(current, file);
      assert.equal(replay.replayed, true);
      assert.equal(replay.invalidated, true);
      assert.equal(replay.revision, 1);
      assert.deepEqual(Buffer.from(current.db.prepare('SELECT key FROM turn').get().key), oldKey);
      const after = readTimingRows(current, { withRevision: true });
      assert.equal(after.rows.length, 1);
      assert.equal(after.rows[0].model, 'gpt-6.1-sol');
      assert.equal(after.rows[0].speed_mode, 'ultrafast');
      assert.equal(after.rows[0].api_service_tier, 'unknown');
      assert.equal(after.sources[0].parserVersion, INFERENCE_TIMING_PARSER_VERSION);
      assert.equal(after.sources[0].telemetryRevision, 2);
      assert.deepEqual(await ingestTimingFile(current, file), { bytes: 0, unchanged: true });
      await assert.rejects(openTimingStore(directory, { ...config, parserVersion: INFERENCE_TIMING_PARSER_VERSION - 1 }), /incompatible_parser_version/u);
    } finally { current.close(); }
  }
});

test('bounded parser repair keeps last-good rows until the complete replay commits after restart', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-parser-staging-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), directory = join(root, 'timing');
  const first = fixture();
  Object.assign(first.find(row => row.type === 'turn_context').payload, { model: 'gpt-6.1-sol', service_tier: 'ultrafast' });
  const second = JSON.parse(JSON.stringify(first.slice(1)).replaceAll('synthetic-turn', 'synthetic-next-turn')
    .replaceAll('synthetic-response', 'synthetic-next-response'));
  for (const row of second) {
    row.timestamp = new Date(Date.parse(row.timestamp) + 2000).toISOString();
    for (const key of ['started_at_ms', 'completed_at_ms']) if (Object.hasOwn(row.payload, key)) row.payload[key] += 2000;
  }
  await writeFile(file, lines([...first, ...second]), { mode: 0o600 });
  const priorVersion = INFERENCE_TIMING_PARSER_VERSION - 1;
  const old = await openTimingStore(directory, { ...options, parserVersion: priorVersion });
  await ingestTimingFile(old, file);
  old.db.exec("UPDATE turn SET model=NULL,speed_mode='other'");
  const before = readTimingRows(old);
  assert.equal(before.length, 2);
  old.close();
  const currentOptions = { ...options, parserVersion: INFERENCE_TIMING_PARSER_VERSION };
  let current = await openTimingStore(directory, currentOptions);
  try {
    const partial = await ingestTimingFile(current, file, { maxBytes: Buffer.byteLength(lines(first)) });
    assert.equal(partial.replayed, true);
    assert.equal(partial.invalidated, false);
    assert.equal(partial.revision, 0);
    assert.deepEqual(readTimingRows(current), before);
    assert.equal(current.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 1);
    const source = current.db.prepare('SELECT * FROM source').get();
    assert.equal(source.parser_version, priorVersion);
    assert.equal(source.replay_parser_version, INFERENCE_TIMING_PARSER_VERSION);
    const cancel = new AbortController();
    await assert.rejects(ingestTimingFile(current, file, { signal: cancel.signal, onReadLine: () => cancel.abort() }), /cancelled/u);
    assert.deepEqual(current.db.prepare('SELECT * FROM source').get(), source);
    assert.deepEqual(readTimingRows(current), before);
    current.close();
    await assert.rejects(openTimingStore(directory, { ...options, parserVersion: priorVersion }), /incompatible_parser_version/u);
    current = await openTimingStore(directory, currentOptions);
    assert.deepEqual(readTimingRows(current), before);
    const complete = await ingestTimingFile(current, file);
    assert.equal(complete.replayed, true);
    assert.equal(complete.invalidated, true);
    assert.equal(complete.revision, 1);
    const after = readTimingRows(current, { withRevision: true });
    assert.equal(after.rows.length, 2);
    assert.ok(after.rows.every(row => row.model === 'gpt-6.1-sol' && row.speed_mode === 'ultrafast'));
    assert.equal(after.sources[0].parserVersion, INFERENCE_TIMING_PARSER_VERSION);
    assert.equal(after.sources[0].replayParserVersion, 0);
    assert.equal(current.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 0);
    assert.deepEqual(await ingestTimingFile(current, file), { bytes: 0, unchanged: true });
  } finally { current.close(); }
});

test('single-source recovery preserves live rows across replacement, restart, disappearance, and retry', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-source-rebuild-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), otherFile = join(root, 'other.jsonl'), directory = join(root, 'timing');
  const oldRows = [...namedFixture('old'), ...namedFixture('old-second').slice(1)];
  const otherRows = namedFixture('unaffected', 'gpt-6-sol');
  await writeFile(file, lines(oldRows), { mode: 0o600 });
  await writeFile(otherFile, lines(otherRows), { mode: 0o600 });
  let store = await openTimingStore(directory, options);
  await ingestTimingFile(store, file);
  await ingestTimingFile(store, otherFile);
  const before = readTimingRows(store, { withRevision: true });
  assert.equal(before.rows.length, 3);
  const replacement = [...namedFixture('new-first', 'gpt-6-astra'), ...namedFixture('new-second', 'gpt-6-astra').slice(1)];
  const replacementFirstTurnBytes = Buffer.byteLength(lines(replacement.slice(0, 6)));
  await rm(file);
  await writeFile(file, lines(replacement), { mode: 0o600 });
  let partial;
  try {
    partial = await ingestTimingFile(store, file, { maxBytes: replacementFirstTurnBytes });
    assert.equal(partial.replayed, true);
    assert.equal(partial.invalidated, false);
    assert.deepEqual(readTimingRows(store), before.rows, 'old live measurements remain available during the staged rebuild');
    assert.equal(store.db.prepare("SELECT rebuild_kind FROM source WHERE digest=?").get(
      Buffer.from(store.digest(store.key, 'source-path', file), 'hex')).rebuild_kind, 'source');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 1);
    assert.equal(readTimingRows(store, { withRevision: true }).sources.find(source => source.digest === store.digest(store.key, 'source-path', file)).rebuilding, true);
    store.close();
    store = await openTimingStore(directory, options);
    assert.deepEqual(readTimingRows(store), before.rows, 'reopening leaves last-good rows readable');
    await rm(file);
    await assert.rejects(ingestTimingFile(store, file), /source_recovery_failed/u);
    assert.deepEqual(readTimingRows(store), before.rows, 'a missing active source cannot clear saved rows');
    await writeFile(file, lines(replacement), { mode: 0o600 });
    await ingestTimingFile(store, file, { maxBytes: replacementFirstTurnBytes });
    assert.deepEqual(readTimingRows(store), before.rows);
    const complete = await ingestTimingFile(store, file);
    assert.equal(complete.invalidated, true);
    assert.equal(complete.revision, 1);
    const after = readTimingRows(store, { withRevision: true });
    assert.equal(after.rows.length, 3);
    assert.deepEqual(after.rows.filter(row => row.model === 'gpt-6-astra').map(row => row.model), ['gpt-6-astra', 'gpt-6-astra']);
    assert.equal(after.rows.find(row => row.model === 'gpt-6-sol').model, 'gpt-6-sol');
    assert.equal(after.sources.length, 2, 'the independent source stays present');
    assert.equal(after.sources.find(source => source.digest === store.digest(store.key, 'source-path', file)).revision, 1);
    assert.equal(after.sources.find(source => source.digest === store.digest(store.key, 'source-path', otherFile)).revision, 0);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM parser_replay_turn').get().count, 0);
    assert.deepEqual(await ingestTimingFile(store, file), { bytes: 0, unchanged: true }, 'a repeated pass does not duplicate rows');
    assert.equal(readTimingRows(store).length, 3);
  } finally { store.close(); }
});

test('a second replacement during one staged read rolls back and restarts that source from zero', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-source-replace-twice-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), directory = join(root, 'timing');
  await writeFile(file, lines([...namedFixture('old'), ...namedFixture('old-second').slice(1)]), { mode: 0o600 });
  const store = await openTimingStore(directory, options);
  try {
    await ingestTimingFile(store, file);
    const liveBefore = readTimingRows(store);
    const firstGeneration = [...namedFixture('gen-one', 'gpt-6-sol'), ...namedFixture('gen-one-second', 'gpt-6-sol').slice(1)];
    const bytesToFirstTurn = Buffer.byteLength(lines(firstGeneration.slice(0, 6))) + 512;
    await rm(file);
    await writeFile(file, lines(firstGeneration), { mode: 0o600 });
    await ingestTimingFile(store, file, { maxBytes: bytesToFirstTurn });
    const stageBefore = store.db.prepare('SELECT key FROM parser_replay_turn ORDER BY offset').all().map(row => Buffer.from(row.key).toString('hex'));
    assert.equal(stageBefore.length, 1, 'the first source generation has exactly one staged turn');

    const secondGeneration = [...namedFixture('gen-two', 'gpt-6-astra'), ...namedFixture('gen-two-second', 'gpt-6-astra').slice(1)];
    await rm(file);
    await writeFile(file, lines(secondGeneration), { mode: 0o600 });
    const cancel = new AbortController();
    await assert.rejects(ingestTimingFile(store, file, { maxBytes: bytesToFirstTurn, signal: cancel.signal,
      onReadLine: () => cancel.abort() }), /cancelled/u);
    assert.deepEqual(store.db.prepare('SELECT key FROM parser_replay_turn ORDER BY offset').all().map(row => Buffer.from(row.key).toString('hex')), stageBefore,
      'rollback retains the previous committed stage and drops partial work');
    assert.deepEqual(readTimingRows(store), liveBefore);
    const restarted = await ingestTimingFile(store, file, { maxBytes: bytesToFirstTurn });
    assert.equal(restarted.replayed, true);
    assert.equal(restarted.invalidated, false);
    const stagedModels = store.db.prepare('SELECT model FROM parser_replay_turn ORDER BY offset').all().map(row => row.model);
    assert.deepEqual(stagedModels, ['gpt-6-astra'], JSON.stringify({ restarted,
      source: store.db.prepare('SELECT cursor,snapshot,rebuild_kind,state FROM source').get() }));
    assert.deepEqual(readTimingRows(store), liveBefore);
    const complete = await ingestTimingFile(store, file);
    assert.equal(complete.invalidated, true);
    assert.ok(readTimingRows(store).every(row => row.model === 'gpt-6-astra'));
  } finally { store.close(); }
});

test('a mutation during one bounded read fails closed while a stable EOF with an incomplete tail can resume after append', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-source-stable-read-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl'), directory = join(root, 'timing');
  await writeFile(file, lines(fixture()), { mode: 0o600 });
  const store = await openTimingStore(directory, options);
  try {
    await ingestTimingFile(store, file);
    const before = readTimingRows(store);
    await rm(file);
    const incomplete = lines(namedFixture('incomplete', 'gpt-6-astra')).slice(0, -1);
    await writeFile(file, incomplete, { mode: 0o600 });
    await assert.rejects(ingestTimingFile(store, file, { maxBytes: Buffer.byteLength(incomplete),
      onReadLine: () => appendFileSync(file, '\n') }), /source_recovery_failed/u);
    assert.deepEqual(readTimingRows(store), before, 'mid-read source mutation rolls back the staged transaction');

    // Restore stable content with an incomplete last record and rebuild it.
    await writeFile(file, incomplete, { mode: 0o600 });
    const completeScan = await ingestTimingFile(store, file, { maxBytes: Buffer.byteLength(incomplete) });
    assert.equal(completeScan.invalidated, true);
    assert.equal(readTimingRows(store).length, 0, 'the incomplete final JSONL line is deferred, not parsed as a turn');
    assert.deepEqual(await ingestTimingFile(store, file), { bytes: 0, unchanged: true }, 'stable incomplete EOF does not stay pending');
    await appendFile(file, '\n');
    await ingestTimingFile(store, file);
    assert.equal(readTimingRows(store).length, 1, 'a later newline triggers a bounded replay that includes the deferred line');

    const oversized = join(root, 'oversized.jsonl');
    await writeFile(oversized, 'x'.repeat(600 * 1024), { mode: 0o600 });
    await ingestTimingFile(store, oversized);
    const oversizedState = store.db.prepare('SELECT cursor,snapshot FROM source WHERE digest=?').get(
      Buffer.from(store.digest(store.key, 'source-path', oversized), 'hex'));
    assert.equal(oversizedState.cursor, 600 * 1024);
    assert.equal(JSON.parse(oversizedState.snapshot).exhausted, true);
    assert.deepEqual(await ingestTimingFile(store, oversized), { bytes: 0, unchanged: true },
      'an oversized unterminated line at stable EOF does not remain pending');
  } finally { store.close(); }
});

test('replays an exhausted source after append and advances a content-free revision fence', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-v12-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'timing'), file = join(root, 'source.jsonl');
  await writeFile(file, lines(fixture()), { mode: 0o600 });
  const store = await openTimingStore(directory, options);
  try {
    const initial = await ingestTimingFile(store, file);
    assert.equal(initial.replayed, false);
    assert.equal(readTimingRows(store, { withRevision: true }).revision, '0');
    const before = readTimingRows(store);
    const beforeWithSources = readTimingRows(store, { withRevision: true });
    assert.equal(before.length, 1);
    assert.equal(beforeWithSources.sources[0].telemetryRevision, 1);
    assert.equal(before[0].turn_duration, 1000);
    await appendFile(file, JSON.stringify(rec(1100, 'event_msg', { type: 'task_started', turn_id: 'late-turn' })) + '\n');
    const replay = await ingestTimingFile(store, file);
    assert.equal(replay.replayed, true);
    assert.equal(replay.invalidated, true);
    assert.equal(replay.revision, 1);
    const after = readTimingRows(store, { withRevision: true });
    assert.equal(after.revision, '1');
    assert.equal(after.sources.length, 1);
    assert.equal(after.sources[0].revision, 1);
    assert.equal(after.sources[0].telemetryRevision, 2);
    assert.match(after.sources[0].digest, /^[0-9a-f]{64}$/u);
    assert.match(after.sources[0].fingerprint, /^[0-9a-f]{64}$/u);
    assert.equal(Object.hasOwn(after.sources[0], 'path'), false);
    assert.deepEqual(after.rows, before, 'stable logical turn remains after a conservative replay');
  } finally { store.close(); }
});

test('advances the telemetry counter on an ordinary append without changing cache revision', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-v12-append-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'timing'), file = join(root, 'source.jsonl');
  const initialRows = fixture().slice(0, 3);
  await writeFile(file, lines(initialRows), { mode: 0o600 });
  const store = await openTimingStore(directory, options);
  try {
    const partial = await ingestTimingFile(store, file, { maxBytes: 1 });
    assert.equal(partial.replayed, false);
    const before = readTimingRows(store, { withRevision: true });
    assert.equal(before.revision, '0');
    assert.equal(before.sources[0].telemetryRevision, 1);

    await appendFile(file, lines(fixture().slice(3)));
    const append = await ingestTimingFile(store, file);
    assert.equal(append.replayed, false, 'an incomplete source resumes from its cursor');
    assert.equal(append.revision, 0, 'the cache/replay revision remains unchanged');
    const after = readTimingRows(store, { withRevision: true });
    assert.equal(after.revision, '0');
    assert.equal(after.sources[0].telemetryRevision, 2);
    assert.equal(after.rows.length, 1);
  } finally { store.close(); }
});

test('daily reads bound primary and supplemental history before the retained export limit', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'timing-v12-day-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'source.jsonl');
  await writeFile(file, lines(fixture()), { mode: 0o600 });
  const store = await openTimingStore(join(root, 'timing'), options);
  try {
    await ingestTimingFile(store, file);
    const initial = readTimingRows(store, { withRevision: true });
    const originalKey = store.db.prepare('SELECT key FROM turn').get().key;
    const columns = store.db.prepare('PRAGMA table_info(turn)').all().map(row => row.name);
    const dayStart = Date.parse('2026-09-01T00:00:00.000Z');
    // Synthetic retained history exceeds both primary and supplement ceilings.
    // A day selector must reach SQLite, not filter the already bounded export.
    const priorSelection = columns.map(column => column === 'key' ? "CAST(printf('%032x',n.x) AS BLOB)"
      : column === 'offset' ? 'n.x' : column === 'at' ? String(dayStart - 1)
      : column === 'sample_method' ? "'tool_free'" : `t.${column}`).join(',');
    store.db.prepare(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100001)
      INSERT INTO turn (${columns.join(',')}) SELECT ${priorSelection}
      FROM n CROSS JOIN turn t WHERE t.key=?`).run(originalKey);
    const edgeSelection = columns.map(column => ['key', 'at'].includes(column) ? '?' : `t.${column}`).join(',');
    const edge = store.db.prepare(`INSERT INTO turn (${columns.join(',')})
      SELECT ${edgeSelection} FROM turn t WHERE t.key=?`);
    edge.run(Buffer.alloc(32, 0xf1), dayStart, originalKey);
    edge.run(Buffer.alloc(32, 0xf2), dayStart + 86_400_000, originalKey);
    store.db.exec('INSERT OR IGNORE INTO turn_projection(key,source,at) SELECT key,source,at FROM turn');
    assert.throws(() => readTimingRows(store), /export_limit/u);
    assert.throws(() => readTimingRows(store, { supplement: store }), /export_limit/u);
    const daily = readTimingRows(store, { day: '2026-09-01', supplement: store, withRevision: true });
    assert.equal(daily.rows.length, 2);
    assert.deepEqual(daily.rows.map(row => row.at), [dayStart, initial.rows[0].at]);
    assert.deepEqual(daily.sources, initial.sources.map(source => ({ ...source, role: 'primary' }))
      .concat(initial.sources.map(source => ({ ...source, role: 'supplement' }))));
    assert.equal(readTimingRows(store, { day: '2026-09-02' }).length, 1,
      'the UTC upper endpoint belongs only to the next day');
    assert.equal(readTimingRows(store, { day: '2026-09-03' }).length, 0);
    const recent = readTimingRows(store, { range: [initial.rows[0].at, initial.rows[0].at], supplement: store });
    assert.deepEqual(recent, initial.rows);
    for (const day of ['2026-02-30', '2026-9-01', '', null, true]) {
      assert.throws(() => readTimingRows(store, { day }), /invalid_day/u);
    }
  } finally { store.close(); }
});
