import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import test from 'node:test';
import { createCodexLogScanner, cumulativeSnapshotKey } from '../src/providers/codex/logs.js';
import { extractRolloutUsage } from '../src/local-index-extract.js';

const THREAD = '10000000-0000-4000-8000-000000000001';
const at = n => new Date(Date.UTC(2026, 9, 1, 0, 0, n)).toISOString();
const raw = (n = 1) => ({ input_tokens: 100 * n, cached_input_tokens: 80 * n,
  cache_write_input_tokens: 0, output_tokens: 10 * n, reasoning_output_tokens: 4 * n,
  total_tokens: 110 * n });
const record = (n, type, payload) => ({ timestamp: at(n), type, payload });
const meta = record(0, 'session_meta', { id: THREAD });
const context = (n = 1, tier) => record(n, 'turn_context', { turn_id: 'synthetic-turn',
  model: 'gpt-6.1-sol', ...(tier === undefined ? {} : { service_tier: tier }) });
const setting = n => record(n, 'event_msg', { type: 'thread_settings_applied',
  thread_settings: { service_tier: 'priority' } });
const legacy = (n, total, last = 1) => record(n, 'event_msg', { type: 'token_count',
  info: { total_token_usage: raw(total), last_token_usage: last === null ? null : raw(last) } });
const response = (n, id, total, value = 1) => record(n, 'token_usage_record', {
  thread_id: THREAD, turn_id: 'synthetic-turn', response_id: id,
  usage: raw(value), turn_token_usage: raw(total), thread_token_usage: raw(total) });

// Every byte and filesystem port is synthetic and held in memory. These tests
// call both public entrypoints without discovering a real Codex home or files.
function fixture(groups, { lineage = {}, mtimeMs = 100 } = {}) {
  const sources = new Map();
  const infos = groups.map((rows, index) => {
    const path = `/virtual/ledger-${index}.jsonl`;
    const lines = rows.map(row => JSON.stringify(row));
    const bytes = Buffer.from(lines.join('\n') + '\n');
    const stats = { dev: 81, ino: index + 82, size: bytes.length, mtimeMs,
      ctimeMs: 100, birthtimeMs: 100, uid: 501, nlink: 1,
      isFile: () => true, isSymbolicLink: () => false };
    const handle = { async read(target, offset, length, position) {
      const part = bytes.subarray(position, position + length);
      target.set(part, offset); return { bytesRead: part.length, buffer: target };
    }, stat: async () => stats, close: async () => {} };
    sources.set(path, { lines, handle, stats, bytes });
    return { path, rolloutKey: `ledger-${index}.jsonl`, location: 'archive', ...stats,
      lineage: { sessionId: THREAD, parentId: null, isFork: false,
        surfaceClassification: { surface: 'unknown', threadSource: 'unknown', agentScope: 'unknown' }, ...lineage } };
  });
  const filesystem = { defaultCodexHome: () => '/virtual', joinPath: (...p) => posix.join(...p),
    currentUid: () => 501, readSelectedRolloutNames: async () => null,
    openDirectory: async () => (async function* () {})(),
    statPath: async p => sources.get(p).stats, lstatPath: async p => sources.get(p).stats,
    openReadOnlyNoFollow: async p => sources.get(p).handle,
    createSha256: () => createHash('sha256'),
    readUtf8Range: async function* (p) { yield sources.get(p).bytes.toString(); },
    readUtf8LinesRange: async function* (p) { yield* sources.get(p).lines; } };
  const scanner = createCodexLogScanner({ filesystem,
    lineReader: { readBoundedUtf8Lines: async function* (p) { yield* sources.get(p).lines; } } });
  return {
    async scan(order = infos) {
      const events = [], quota = [], tools = [];
      const result = await scanner.scanCodexLogEvents({ startAt: at(0), endAt: at(59),
        rolloutInfos: order, onUsage: event => events.push(event),
        onRateLimitSnapshot: event => quota.push(event), onToolCall: event => tools.push(event) });
      return { events, quota, tools, diagnostics: result.diagnostics };
    },
    async extract(index = 0) {
      const events = [], work = [], tools = [], snapshots = new Set(), info = infos[index];
      const result = await extractRolloutUsage(sources.get(info.path).handle,
        { size: info.size, isFork: info.lineage.isInlineFork === true,
          onEvent: event => events.push(event), onWork: event => work.push(event),
          onTool: event => tools.push(event), collectSnapshots: snapshots });
      return { events, work, tools, snapshots, outcome: result, diagnostics: result.diagnostics };
    },
    infos,
  };
}

function quantities(result, scanner) {
  return result.events.map(event => scanner
    ? [event.raw.input_tokens, event.raw.output_tokens]
    : [event.totalInputContextTokens, event.outputCombinedTokens]);
}

test('ambiguous legacy overlap fails before either entrypoint emits a partial total', async () => {
  const value = fixture([[meta, context(), legacy(2, 1), legacy(3, 2), response(4, 'b', 2)]]);
  for (const method of ['scan', 'extract']) {
    await assert.rejects(value[method](), { code: 'codex_response_usage_legacy_conflict' });
  }
});

test('complete equal-vector response occurrences conserve legacy quantities in both entrypoints', async () => {
  const value = fixture([[meta, context(), legacy(2, 1), response(3, 'a', 1),
    legacy(4, 2), response(5, 'b', 2)]]);
  assert.deepEqual(quantities(await value.scan(), true), [[100, 10], [100, 10]]);
  assert.deepEqual(quantities(await value.extract(), false), [[100, 10], [100, 10]]);
});

test('unknown modern prefix retains only exact raw response and explicit prefix diagnostic', async () => {
  const value = fixture([[meta, context(), response(3, 'after-prefix', 3)]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.deepEqual(quantities(scanned, true), [[100, 10]]);
  assert.deepEqual(quantities(indexed, false), [[100, 10]]);
  assert.equal(scanned.diagnostics.responseUnverifiedPrefixTurns, 1);
  assert.equal(indexed.diagnostics.responseUnverifiedPrefixTurns, 1);
});

test('first total-only snapshot anchors without assigning its prefix to the current request', async () => {
  const value = fixture([[meta, context(), legacy(2, 10, null), legacy(3, 11, null)]]);
  for (const [method, scanner] of [['scan', true], ['extract', false]]) {
    const result = await value[method]();
    assert.deepEqual(quantities(result, scanner), [[100, 10]]);
    assert.equal(result.diagnostics.cumulativePrefixUnattributed, 1);
  }
});

test('same-timestamp later speed cannot backfill preceding legacy usage', async () => {
  const value = fixture([[meta, context(), legacy(2, 1), setting(2), legacy(3, 2)]]);
  assert.deepEqual((await value.scan()).events.map(e => e.tierSemantics.codexSpeedMode), ['unknown', 'fast']);
  assert.deepEqual((await value.extract()).events.map(e => e.tier?.providerTierRaw ?? null), [null, 'priority']);
});

test('future preceding speed does not authorize falling back to an older setting', async () => {
  const value = fixture([[meta, context(1, 'default'), setting(5), legacy(3, 1)]]);
  assert.deepEqual((await value.scan()).events.map(e => e.tierSemantics.codexSpeedMode), ['unknown']);
  assert.deepEqual((await value.extract()).events.map(e => e.tier?.providerTierRaw ?? null), [null]);
});

for (const [captured, expected] of [['default', 'standard'], [undefined, 'unknown']]) {
  test(`modern captured ${expected} speed survives in-flight change and stale context stays unknown`, async () => {
    const value = fixture([[meta, context(1, captured), setting(2), response(3, 'a', 1),
      response(4, 'b', 2), context(5), response(6, 'c', 3)]]);
    assert.deepEqual((await value.scan()).events.map(e => e.tierSemantics.codexSpeedMode), [expected, 'unknown', 'fast']);
    assert.deepEqual((await value.extract()).events.map(e => e.tier?.providerTierRaw ?? null),
      [captured ?? null, null, 'priority']);
  });
}

test('identical cross-source response copies deduplicate independent of enumeration order', async () => {
  const records = [meta, context(1, 'default'), response(2, 'same', 1)];
  const value = fixture([records, records]);
  for (const order of [value.infos, [...value.infos].reverse()]) {
    assert.deepEqual(quantities(await value.scan(order), true), [[100, 10]]);
  }
});

test('equivalent ISO encodings of captured tier time have the same private proof', async () => {
  const rows = [meta, context(1, 'default'), response(2, 'same', 1)];
  const equivalent = structuredClone(rows);
  equivalent[1].timestamp = '2026-10-01T09:00:01+09:00';
  const value = fixture([rows, equivalent]);
  for (const order of [value.infos, [...value.infos].reverse()]) {
    assert.deepEqual(quantities(await value.scan(order), true), [[100, 10]]);
  }
});

test('cross-source identity conflicts fail regardless of source order, including price attribution', async () => {
  for (const other of [response(2, 'same', 2, 2), response(3, 'same', 1), response(60, 'same', 1)]) {
    const value = fixture([[meta, context(1, 'default'), response(2, 'same', 1)],
      [meta, context(1, 'default'), other]]);
    for (const order of [value.infos, [...value.infos].reverse()]) {
      await assert.rejects(value.scan(order), { code: 'codex_response_usage_identity_conflict' });
    }
  }
  const differentTier = fixture([[meta, context(1, 'default'), response(2, 'same', 1)],
    [meta, context(1, 'priority'), response(2, 'same', 1)]]);
  for (const order of [differentTier.infos, [...differentTier.infos].reverse()]) {
    await assert.rejects(differentTier.scan(order), { code: 'codex_response_usage_identity_conflict' });
  }
});

test('same-source identity copies reject changed timestamp or component availability', async () => {
  const first = response(2, 'same', 1);
  const missingWrite = structuredClone(first);
  delete missingWrite.payload.usage.cache_write_input_tokens;
  for (const changed of [response(3, 'same', 1), missingWrite]) {
    for (const pair of [[first, changed], [changed, first]]) {
      const value = fixture([[meta, context(1, 'default'), ...pair]]);
      for (const method of ['scan', 'extract']) {
        await assert.rejects(value[method](), { code: 'codex_response_usage_identity_conflict' });
      }
    }
  }
});

test('an orphan fork retains its exact own response despite copied API history', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const parentResponse = response(2, 'synthetic-parent-response', 1);
  parentResponse.payload.thread_id = parent;
  parentResponse.payload.turn_id = 'synthetic-parent-turn';
  const value = fixture([[
    record(0, 'session_meta', { id: THREAD, forked_from_id: parent }),
    record(0, 'session_meta', { id: parent, auth_mode: 'apikey' }),
    record(1, 'turn_context', { turn_id: 'synthetic-parent-turn', model: 'gpt-6.1-terra' }),
    parentResponse, legacy(2, 1), context(3, 'default'),
    response(4, 'synthetic-own-response', 1), legacy(4, 2),
  ]], { lineage: { parentId: parent, isFork: true, isInlineFork: true },
    mtimeMs: Date.parse(at(50)) });
  for (const [method, scanner] of [['scan', true], ['extract', false]]) {
    const result = await value[method]();
    assert.deepEqual(quantities(result, scanner), [[100, 10]]);
    assert.equal(result.events[0].model, 'gpt-6.1-sol');
    if (scanner) {
      assert.equal(result.diagnostics.lineageParentsMissing, 1);
      // Missing replay proof remains possibly busy even without a task marker.
      assert.equal(result.diagnostics.activeTaskRolloutsAtEnd, 1);
    } else {
      assert.equal(result.diagnostics.responseForeignThreadRecords, 1);
    }
  }
});

test('an orphan fork cannot turn a copied context into legacy spend proof', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const value = fixture([[
    record(0, 'session_meta', { id: THREAD, forked_from_id: parent }),
    context(), legacy(2, 100, 100), legacy(3, 160, 60),
  ]], { lineage: { parentId: parent, isFork: true, isInlineFork: true } });
  for (const [method, scanner] of [['scan', true], ['extract', false]]) {
    assert.deepEqual(quantities(await value[method](), scanner), []);
  }
});

test('explicit context clearing preserves legacy quantity without reviving model or effort', async () => {
  const value = fixture([[meta,
    record(1, 'turn_context', { model: 'gpt-6.1-sol', effort: 'high' }), legacy(2, 1),
    record(3, 'turn_context', { model: null, effort: null }), legacy(4, 2),
  ]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.deepEqual(quantities(scanned, true), [[100, 10], [100, 10]]);
  assert.deepEqual(quantities(indexed, false), [[100, 10], [100, 10]]);
  assert.deepEqual(scanned.events.map(event => event.model), ['gpt-6.1-sol', 'unknown']);
  assert.deepEqual(indexed.events.map(event => event.model), ['gpt-6.1-sol', 'unknown']);
  assert.deepEqual(indexed.events.map(event => event.reasoningEffort), ['high', 'unknown']);
});

test('an explicit foreign context cannot open a child work boundary', async () => {
  const parent = '20000000-0000-4000-8000-000000000002';
  const value = fixture([[
    record(0, 'session_meta', { id: THREAD, forked_from_id: parent }),
    record(0, 'session_meta', { id: parent }),
    record(1, 'turn_context', { thread_id: parent, turn_id: 'synthetic-parent-turn', model: 'gpt-6.1-sol' }),
    record(2, 'event_msg', { type: 'task_started', thread_id: parent, turn_id: 'synthetic-parent-turn' }),
  ]], { lineage: { parentId: parent, isFork: true, isInlineFork: true } });
  const indexed = await value.extract();
  assert.deepEqual(indexed.work, []);
  assert.equal(indexed.diagnostics.turnContexts, 0);
  assert.equal((await value.scan()).diagnostics.activeTaskRolloutsAtEnd, 0);
});

test('future own declarations cannot label an earlier legacy quantity', async () => {
  const value = fixture([[meta,
    record(50, 'turn_context', { turn_id: 'synthetic-later-turn', model: 'gpt-6.1-sol', effort: 'high', service_tier: 'priority' }),
    legacy(10, 1),
  ]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.deepEqual(quantities(scanned, true), [[100, 10]]);
  assert.deepEqual(quantities(indexed, false), [[100, 10]]);
  assert.equal(scanned.events[0].model, 'unknown');
  assert.equal(scanned.events[0].tierSemantics.codexSpeedMode, 'unknown');
  assert.equal(indexed.events[0].model, 'unknown');
  assert.equal(indexed.events[0].reasoningEffort, 'unknown');
  assert.equal(indexed.events[0].tier, null);
});

test('older declarations cannot overwrite a newer model, effort or tier', async () => {
  const value = fixture([[meta,
    record(10, 'turn_context', { model: 'gpt-6.1-sol', effort: 'high', service_tier: 'priority' }),
    record(5, 'turn_context', { model: 'gpt-6.1-terra', effort: 'low', service_tier: 'default' }),
    legacy(11, 1),
  ]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.equal(scanned.events[0].model, 'gpt-6.1-sol');
  assert.equal(scanned.events[0].tierSemantics.codexSpeedMode, 'fast');
  assert.equal(indexed.events[0].model, 'gpt-6.1-sol');
  assert.equal(indexed.events[0].reasoningEffort, 'high');
  assert.equal(indexed.events[0].tier.providerTierRaw, 'priority');
});

test('equal-time declaration conflicts stay unknown until a later complete declaration', async () => {
  const first = { model: 'gpt-6.1-sol', effort: 'high', service_tier: 'priority' };
  const value = fixture([[meta, record(1, 'turn_context', first),
    record(1, 'turn_context', { model: 'gpt-6.1-terra', effort: 'low', service_tier: 'default' }),
    legacy(2, 1), record(1, 'turn_context', first), legacy(3, 2),
    record(4, 'turn_context', first), legacy(5, 3),
  ]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.deepEqual(quantities(scanned, true), [[100, 10], [100, 10], [100, 10]]);
  assert.deepEqual(scanned.events.map(event => event.model), ['unknown', 'unknown', 'gpt-6.1-sol']);
  assert.deepEqual(scanned.events.map(event => event.tierSemantics.codexSpeedMode), ['unknown', 'unknown', 'fast']);
  assert.deepEqual(indexed.events.map(event => event.model), ['unknown', 'unknown', 'gpt-6.1-sol']);
  assert.deepEqual(indexed.events.map(event => event.reasoningEffort), ['unknown', 'unknown', 'high']);
  assert.deepEqual(indexed.events.map(event => event.tier?.providerTierRaw ?? null), [null, null, 'priority']);
});

test('foreign counters, quota and tools cannot alter own or anonymous accounting and replay proof', async () => {
  const foreign = legacy(3, 100, 100);
  Object.assign(foreign.payload, { thread_id: 'synthetic-parent', rate_limits: {
    primary: { used_percent: 61, window_minutes: 300, resets_at: Date.parse(at(59)) / 1000 + 3600 },
  } });
  const conflicted = legacy(4, 200, 200);
  Object.assign(conflicted.payload, { thread_id: THREAD, thread_settings: { thread_id: 'synthetic-parent' } });
  const own = legacy(5, 3, null); own.payload.thread_id = THREAD;
  own.payload.rate_limits = { primary: { used_percent: 20, window_minutes: 300,
    resets_at: Date.parse(at(59)) / 1000 + 3600 } };
  const value = fixture([[meta, context(), legacy(2, 1), foreign, conflicted,
    record(4, 'response_item', { type: 'function_call', name: 'web_search', thread_id: 'synthetic-parent' }),
    own, legacy(6, 4, null),
    record(7, 'response_item', { type: 'function_call', name: 'web_search', thread_id: THREAD }),
  ]]);
  const scanned = await value.scan(), indexed = await value.extract();
  assert.deepEqual(quantities(scanned, true), [[100, 10], [200, 20], [100, 10]]);
  assert.deepEqual(quantities(indexed, false), [[100, 10], [200, 20], [100, 10]]);
  assert.deepEqual(scanned.quota.map(event => event.window.usedPercent), [20]);
  assert.deepEqual(indexed.events.flatMap(event => event.quota).map(window => window.usedPercent), [20]);
  assert.equal(scanned.tools.length, 1);
  assert.equal(indexed.tools.length, 1);
  assert.equal(indexed.outcome.finalTotals.input_tokens, 400);
  assert.equal(indexed.snapshots.size, 3);
  for (const row of [foreign, conflicted]) assert.equal(indexed.snapshots.has(cumulativeSnapshotKey(
    row.payload.info.total_token_usage, row.payload.info.last_token_usage)), false);
});
