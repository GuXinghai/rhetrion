import { resolve } from 'node:path';
import { createTimingFilesystem } from './inference-timing-filesystem.js';
import { configureGuardedSqliteConnection } from './windows-protected-sqlite.js';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { forEachRolloutLine } from './rollout-line-reader.js';
import { createCompressedTimingReader, timingLogicalSourcePath } from './compressed-timing-reader.js';


const APPLICATION = 0x54425450;
const CHUNK = 16 * 1024 * 1024;
const PRIMARY_TURN_COLUMNS = Object.freeze([
  'at', 'model', 'effort', 'tokens', 'reasoning', 'duration', 'ttft',
  'responses', 'covered', 'quality', 'sample_tokens', 'sample_reasoning',
  'sample_duration', 'sample_responses', 'sample_total_responses', 'sample_method',
  'turn_duration', 'speed_mode', 'speed_mode_source', 'api_service_tier',
]);
const REQUIRED_TURN_COLUMNS = Object.freeze([
  'key', 'source', 'offset', ...PRIMARY_TURN_COLUMNS,
]);
const REQUIRED_SOURCE_COLUMNS = Object.freeze([
  'id', 'digest', 'fingerprint', 'cursor', 'snapshot', 'state', 'revision', 'telemetry_revision', 'parser_version', 'replay_parser_version', 'rebuild_kind',
]);
const TIMING_IDENTITY_EVIDENCE = ['at', 'model', 'effort', 'tokens', 'reasoning', 'speed_mode', 'api_service_tier'];
const turnSchema = staging => `(key BLOB NOT NULL, source INTEGER NOT NULL, offset INTEGER NOT NULL,
  at INTEGER NOT NULL, model TEXT, effort TEXT, tokens INTEGER, reasoning INTEGER,
  duration INTEGER, ttft INTEGER, responses INTEGER NOT NULL, covered INTEGER NOT NULL,
  quality TEXT NOT NULL, sample_tokens INTEGER, sample_reasoning INTEGER,
  sample_duration INTEGER, sample_responses INTEGER NOT NULL,
  sample_total_responses INTEGER NOT NULL, sample_method TEXT,
  turn_duration INTEGER, speed_mode TEXT, speed_mode_source TEXT,
  api_service_tier TEXT${staging ? ', legacy_key BLOB' : ''},
  PRIMARY KEY(source, key)) WITHOUT ROWID`;
const TURN_COLUMNS = REQUIRED_TURN_COLUMNS.join(',');
const INVALID_TIMING = Object.freeze({
  model: null, effort: null, tokens: null, reasoning: null, duration: null, ttft: null,
  responses: 0, covered: 0, sample_tokens: null, sample_reasoning: null,
  sample_duration: null, sample_responses: 0, sample_total_responses: 0,
  sample_method: null,
});
const safe = (ok, code) => { if (!ok) throw new Error(code); };
function timingSourceError(message, recoveryReason) {
  const error = new Error(message);
  Object.defineProperty(error, 'recoveryReason', { value: recoveryReason });
  return error;
}

// Measurement methods and persisted identity namespaces are independent.
// Older stores must be converted outside the application before a writer in
// this namespace can accept them; a schema number alone cannot prove keying.
export const TIMING_STORE_SCHEMA_VERSIONS = Object.freeze({ 2: 14, 3: 15 });
const IDENTITY_VERSION = 'usage-monitor-timing-identity-v1';

function schemaMethodFor(method) {
  safe(Object.hasOwn(TIMING_STORE_SCHEMA_VERSIONS, method), 'invalid_method');
  return TIMING_STORE_SCHEMA_VERSIONS[method];
}

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
}

function validateTimingSchema(db) {
  const contracts = [
    ['source', REQUIRED_SOURCE_COLUMNS, ['id']],
    ['turn', REQUIRED_TURN_COLUMNS, ['source', 'key']],
    ['parser_replay_turn', [...REQUIRED_TURN_COLUMNS, 'legacy_key'], ['source', 'key']],
    ['turn_projection', ['key', 'source', 'at', 'observation_key', 'conflicting'], ['key']],
    ['timing_turn_alias', ['legacy_key', 'key'], ['legacy_key']],
  ];
  for (const [table, expected, primary] of contracts) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    const keys = columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name);
    safe(columns.length === expected.length && columns.every(column => expected.includes(column.name))
      && keys.length === primary.length && keys.every((name, index) => name === primary[index]), 'incompatible_database');
  }
}

function validateTimingIdentity(db, { schemaMethod, correlationKey, parserVersion }) {
  safe(db.prepare('PRAGMA application_id').get().application_id === APPLICATION
    && db.prepare('PRAGMA user_version').get().user_version === schemaMethod, 'incompatible_database');
  const columns = tableColumns(db, 'metadata');
  safe(columns.size === 2 && columns.has('key') && columns.has('identity_version'), 'incompatible_timing_identity');
  const metadata = db.prepare('SELECT key,identity_version FROM metadata').all();
  safe(metadata.length === 1 && metadata[0].key instanceof Uint8Array
    && metadata[0].key.length === 32 && metadata[0].identity_version === IDENTITY_VERSION, 'incompatible_timing_identity');
  const key = Buffer.from(metadata[0].key);
  safe(correlationKey === undefined || key.equals(correlationKey), 'correlation_mismatch');
  validateTimingSchema(db);
  for (const column of ['parser_version', 'replay_parser_version']) {
    const newest = db.prepare(`SELECT COALESCE(MAX(${column}),0) AS version FROM source`).get().version;
    safe(Number.isSafeInteger(newest) && newest >= 0 && newest <= parserVersion, 'incompatible_parser_version');
  }
  return key;
}

function revisionToken(db, supplement = null) {
  const primary = Number(db.prepare('SELECT COALESCE(SUM(revision),0) AS revision FROM source').get().revision);
  safe(Number.isSafeInteger(primary) && primary >= 0, 'invalid_revision');
  if (!supplement) return String(primary);
  const secondary = Number(supplement.db.prepare('SELECT COALESCE(SUM(revision),0) AS revision FROM source').get().revision);
  safe(Number.isSafeInteger(secondary) && secondary >= 0, 'invalid_revision');
  return `${primary}:${secondary}`;
}

function sourceFacts(db) {
  return db.prepare('SELECT id,digest,fingerprint,revision,telemetry_revision,parser_version,replay_parser_version,rebuild_kind,snapshot FROM source ORDER BY id').all()
    .map(row => {
      let parsed;
      try { parsed = JSON.parse(row.snapshot); } catch { throw new Error('invalid_source_snapshot'); }
      const digest = Buffer.from(row.digest);
      safe(Number.isSafeInteger(row.id) && row.id > 0
        && digest.length === 32
        && typeof row.fingerprint === 'string' && /^[0-9a-f]{64}$/u.test(row.fingerprint)
        && Number.isSafeInteger(row.revision) && row.revision >= 0
        && Number.isSafeInteger(row.telemetry_revision) && row.telemetry_revision >= 0
        && Number.isSafeInteger(row.parser_version) && row.parser_version >= 0
        && Number.isSafeInteger(row.replay_parser_version) && row.replay_parser_version >= 0
        && ['none', 'source', 'late'].includes(row.rebuild_kind)
        && parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), 'invalid_source_snapshot');
      return {
        id: row.id,
        digest: digest.toString('hex'),
        fingerprint: row.fingerprint,
        revision: row.revision,
        telemetryRevision: row.telemetry_revision,
        parserVersion: row.parser_version,
        replayParserVersion: row.replay_parser_version,
        rebuilding: row.rebuild_kind !== 'none',
        exhausted: parsed.exhausted === true,
      };
    });
}

function databaseIsClosed(database) {
  if (database === undefined || database === null) return true;
  try { return database.isOpen === false; } catch { return false; }
}

function setAttemptedBytes(error, attemptedBytes) {
  try {
    if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
      Object.defineProperty(error, 'attemptedBytes', {
        configurable: true, enumerable: false, value: attemptedBytes, writable: true,
      });
    }
  } catch { /* Preserve arbitrary thrown values and frozen errors. */ }
}

export async function openTimingStore(directory, { createParser, digest, METHOD, MAX_STATE_BYTES, correlationKey, parserVersion = 0,
  compressedReader = null, sourceOwnerFromPath = null,
  requireNew = false,
  filesystem = createTimingFilesystem(),
  databaseFactory = (file, options) => new DatabaseSync(file, options) }) {
  const schemaMethod = schemaMethodFor(METHOD);
  safe(Number.isSafeInteger(parserVersion) && parserVersion >= 0, 'invalid_parser_version');
  safe(sourceOwnerFromPath === null || typeof sourceOwnerFromPath === 'function', 'invalid_source_owner_adapter');
  safe(correlationKey === undefined || Buffer.isBuffer(correlationKey) && correlationKey.length === 32, 'invalid_metadata');
  safe(typeof requireNew === 'boolean', 'invalid_timing_destination');
  const lease = await filesystem.prepare(directory, { requireNew });
  const { file, created } = lease;
  let db;
  let dbClosed = false;
  let leaseReleaseAttempted = false;
  let leaseReleaseError = null;
  let ownedCompressedReader = null;
  if (compressedReader !== null && ['slice', 'commit', 'detach', 'close', 'register', 'checkpoint'].some(k => typeof compressedReader[k] !== 'function')) {
    lease.release(); throw new TypeError('Invalid compressed timing reader');
  }

  // SQLite must be closed before its native file guards are released. If a
  // close failure leaves the database open, retain the lease and let a caller
  // retry close rather than allowing another owner to reach the file.
  function closeOwnedResources(primaryError = null) {
    let firstError = primaryError;
    if (!dbClosed && db !== undefined) {
      try {
        db.close();
        dbClosed = databaseIsClosed(db);
        if (!dbClosed && firstError === null) firstError = new Error('database_close_incomplete');
      } catch (error) {
        if (firstError === null) firstError = error;
        dbClosed = databaseIsClosed(db);
      }
    } else if (db === undefined) {
      dbClosed = true;
    }
    if (dbClosed && !leaseReleaseAttempted) {
      leaseReleaseAttempted = true;
      try {
        lease.release();
      } catch (error) {
        leaseReleaseError = error;
        if (firstError === null) firstError = error;
      }
    }
    if (firstError === null && leaseReleaseError !== null) firstError = leaseReleaseError;
    return firstError;
  }

  try {
    safe(!requireNew || created, 'timing_destination_exists');
    // Inspect existing stores through a read-only connection before any
    // journal/write pragma. The native lease remains held across reopening.
    db = databaseFactory(file, { timeout: 100, readOnly: !created });
    let key;
    if (!created) {
      try {
        key = validateTimingIdentity(db, { schemaMethod, correlationKey, parserVersion });
      } catch (error) {
        // A read-only connection cannot roll back a hot journal. Recover only
        // this exact SQLite category, on an isolated verified copy while native
        // byte locks hold the originals. No arbitrary admission failure retries.
        if (error?.code !== 'ERR_SQLITE_ERROR' || error.errcode !== 776
            || typeof lease.recoverJournal !== 'function') throw error;
        db.close();
        dbClosed = databaseIsClosed(db);
        safe(dbClosed, 'database_close_incomplete');
        key = await lease.recoverJournal({ databaseFactory,
          validate: copy => validateTimingIdentity(copy, { schemaMethod, correlationKey, parserVersion }) });
        db = databaseFactory(file, { timeout: 100, readOnly: true });
        dbClosed = false;
        safe(key.equals(validateTimingIdentity(db, { schemaMethod, correlationKey, parserVersion })), 'correlation_mismatch');
      }
      db.close();
      dbClosed = databaseIsClosed(db);
      safe(dbClosed, 'database_close_incomplete');
      db = databaseFactory(file, { timeout: 100 });
      dbClosed = false;
      const reopenedKey = validateTimingIdentity(db, { schemaMethod, correlationKey, parserVersion });
      safe(key.equals(reopenedKey), 'correlation_mismatch');
    }
    if (lease.persistentJournal) configureGuardedSqliteConnection(db);
    db.exec('PRAGMA busy_timeout=100; PRAGMA cache_size=-2048; PRAGMA synchronous=FULL; PRAGMA max_page_count=65536;');
    if (created) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE metadata (key BLOB NOT NULL CHECK(length(key)=32),
          identity_version TEXT NOT NULL CHECK(identity_version='${IDENTITY_VERSION}'));
        CREATE TABLE source (id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL,
          fingerprint TEXT NOT NULL, cursor INTEGER NOT NULL, snapshot TEXT NOT NULL,
          state TEXT NOT NULL CHECK(length(state)<=${MAX_STATE_BYTES}),
          revision INTEGER NOT NULL DEFAULT 0,
          telemetry_revision INTEGER NOT NULL DEFAULT 0,
          parser_version INTEGER NOT NULL DEFAULT 0,
          replay_parser_version INTEGER NOT NULL DEFAULT 0,
          rebuild_kind TEXT NOT NULL DEFAULT 'none' CHECK(rebuild_kind IN ('none','source','late')));
        CREATE TABLE turn ${turnSchema(false)};
        CREATE TABLE parser_replay_turn ${turnSchema(true)};
        CREATE INDEX turn_key ON turn(key);
        CREATE TABLE turn_projection (
          key BLOB PRIMARY KEY, source INTEGER NOT NULL, at INTEGER NOT NULL, observation_key BLOB,
          conflicting INTEGER NOT NULL DEFAULT 0 CHECK(conflicting IN (0,1)),
          FOREIGN KEY(source, observation_key) REFERENCES turn(source, key) DEFERRABLE INITIALLY DEFERRED
        ) WITHOUT ROWID;
        CREATE INDEX turn_projection_time ON turn_projection(at);
        CREATE TABLE timing_turn_alias (legacy_key BLOB PRIMARY KEY, key BLOB NOT NULL CHECK(key<>legacy_key)) WITHOUT ROWID;
        CREATE INDEX timing_turn_alias_key ON timing_turn_alias(key);
        PRAGMA application_id=${APPLICATION}; PRAGMA user_version=${schemaMethod};`);
      db.prepare('INSERT INTO metadata VALUES (?,?)').run(correlationKey ?? randomBytes(32), IDENTITY_VERSION);
      db.exec('COMMIT');
    }
    if (created) key = validateTimingIdentity(db, { schemaMethod, correlationKey, parserVersion });
    db.exec('CREATE TEMP TABLE timing_changed_keys (key BLOB PRIMARY KEY) WITHOUT ROWID');
    compressedReader?.register(file);
    return { db, key, file, createParser, digest, filesystem, method: METHOD, parserVersion, sourceOwnerFromPath,
      readCompressed: () => {
        if (compressedReader) return compressedReader;
        if (!ownedCompressedReader) { ownedCompressedReader = createCompressedTimingReader({ filesystem }); ownedCompressedReader.register(file); }
        return ownedCompressedReader;
      },
      close: () => {
      compressedReader?.detach(file);
      const error = closeOwnedResources();
      if (error !== null) throw error;
      return ownedCompressedReader?.close();
    } };
  } catch (e) {
    closeOwnedResources(e);
    throw e;
  }
}

const snapshot = s => ({ dev: s.dev, ino: s.ino, birth: s.birthtimeMs,
  size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs });
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birth === b.birth;
async function fingerprint(handle, cursor, key, digest) {
  const first = Buffer.alloc(Math.min(cursor, 4096));
  const tail = Buffer.alloc(Math.min(cursor, 4096));
  if (first.length) {
    safe((await handle.read(first, 0, first.length, 0)).bytesRead === first.length, 'source_changed');
    safe((await handle.read(tail, 0, tail.length, cursor - tail.length)).bytesRead === tail.length, 'source_changed');
  }
  return digest(key, 'prefix-tail', Buffer.concat([first, tail]));
}

export async function ingestTimingFile(store, path, { maxBytes = CHUNK, signal, onReadLine } = {}) {
  safe(Number.isSafeInteger(maxBytes) && maxBytes > 0 && maxBytes <= CHUNK, 'invalid_budget');
  const { db, key, createParser, digest } = store;
  const sourceKey = Buffer.from(digest(key, 'source-path', timingLogicalSourcePath(path)), 'hex');
  const old = db.prepare('SELECT * FROM source WHERE digest=?').get(sourceKey);
  if (path.endsWith('.jsonl.zst')) return ingestCompressedTimingFile(store, path, {
    sourceKey, old, maxBytes, signal, onReadLine,
  });
  let handle;
  try {
    handle = await store.filesystem.openSource(path);
  } catch (error) {
    if (old && (old.rebuild_kind !== 'none'
        || old.parser_version !== store.parserVersion && old.replay_parser_version === store.parserVersion)) {
      throw timingSourceError('source_recovery_failed',
        ['ENOENT', 'WINDOWS_FILESYSTEM_NOT_FOUND'].includes(error?.code)
          ? 'recovery_source_missing' : 'recovery_source_read_failed');
    }
    throw error;
  }
  let attemptedBytes = 0;
  let primaryError = null;
  let recoveryAttempt = false;
  try {
    const stat = await handle.stat();
    const before = snapshot(stat);
    const cursor = old?.cursor ?? 0;
    let previous = null;
    let upgradingParser = false;
    let rebuildKind = old?.rebuild_kind ?? 'none';
    let resetStaging = false;
    if (old) {
      previous = JSON.parse(old.snapshot);
      safe(Number.isSafeInteger(old.parser_version) && old.parser_version >= 0
        && old.parser_version <= store.parserVersion
        && Number.isSafeInteger(old.replay_parser_version) && old.replay_parser_version >= 0
        && old.replay_parser_version <= store.parserVersion, 'incompatible_parser_version');
      upgradingParser = old.parser_version !== store.parserVersion;
      const identityMatches = sameFile(before, previous);
      const cursorFits = cursor <= before.size;
      const prefixMatches = identityMatches && cursorFits
        ? await fingerprint(handle, cursor, key, digest) === old.fingerprint
        : false;
      const sameSizeChanged = identityMatches && before.size === previous.size
        && (before.mtime !== previous.mtime || before.ctime !== previous.ctime);
      const sourceChanged = !identityMatches || !cursorFits || before.size < previous.size
        || sameSizeChanged || identityMatches && cursorFits && !prefixMatches;
      if (sourceChanged) {
        // Rebuild only this source. The prior live rows stay readable while the
        // replacement is parsed in bounded chunks into parser_replay_turn.
        rebuildKind = 'source';
        resetStaging = true;
      }
      if (!sourceChanged && rebuildKind === 'none' && !upgradingParser
          && before.size === previous.size && before.mtime === previous.mtime
          && before.ctime === previous.ctime
          && (cursor === before.size || previous.exhausted === true)) {
        return { bytes: 0, unchanged: true };
      }
      // `blocked` is terminal for this parser: neither later records nor an
      // append can emit a measurement. Authenticate the held source and the
      // committed prefix as usual, but do not replay a permanently excluded
      // source's body. Leave its cursor/snapshot honest about bytes inspected.
      if (!sourceChanged && rebuildKind === 'none' && !upgradingParser
          && old.replay_parser_version === 0 && JSON.parse(old.state).blocked === true) {
        signal?.throwIfAborted();
        await verifyTimingSource(store, path, handle, before);
        signal?.throwIfAborted();
        return { bytes: 0, unchanged: true };
      }
      // A source that was completely scanned can later gain a delayed record.
      // Rebuild its logical rows from the beginning in the same transaction so
      // stale measurements disappear even when the late record is not itself
      // a second completion. Keep this selected-source replay staged as well.
      if (!sourceChanged && rebuildKind === 'none' && !upgradingParser
          && before.size > previous.size && previous.exhausted === true) {
        rebuildKind = 'late';
        resetStaging = true;
      }
      if (upgradingParser && old.replay_parser_version !== store.parserVersion) resetStaging = true;
      recoveryAttempt = rebuildKind !== 'none';
    }
    if (signal?.aborted) throw new Error('cancelled');
    const start = resetStaging ? 0 : cursor, end = Math.min(before.size, start + maxBytes);
    attemptedBytes = end - start;
    return await commitTimingBatch(store, { old, sourceKey, before, upgradingParser, rebuildKind,
      sourceOwner: store.sourceOwnerFromPath?.(path) ?? null,
      resetStaging, start, end, signal, onReadLine, exhausted: end === before.size,
      readLines: controls => forEachRolloutLine(handle, controls),
      verifyAfter: () => verifyTimingSource(store, path, handle, before),
      fingerprintAt: offset => fingerprint(handle, offset, key, digest),
    });
  } catch (e) {
    const reported = recoveryAttempt && e?.message === 'source_changed'
      ? timingSourceError('source_recovery_failed', e.recoveryReason ?? 'source_changed_unknown') : e;
    primaryError = reported;
    setAttemptedBytes(reported, attemptedBytes);
    throw reported;
  } finally {
    try {
      await handle.close();
    } catch (e) {
      if (primaryError === null) {
        setAttemptedBytes(e, attemptedBytes);
        throw e;
      }
      // A cleanup failure must not replace the parser, read, or transaction
      // error that the caller uses to account for attempted bytes.
    }
  }
}

export async function ingestSshTimingSource(store, { reader, namespace, source, signal }) {
  const sourceKey = Buffer.from(store.digest(store.key, 'ssh-timing-source', `${namespace}\0${source.key}`), 'hex');
  const old = store.db.prepare('SELECT * FROM source WHERE digest=?').get(sourceKey);
  const snapshot = old ? JSON.parse(old.snapshot) : null;
  const upgradingParser = Boolean(old && old.parser_version !== store.parserVersion);
  if (old && !upgradingParser && old.rebuild_kind === 'none' && snapshot.sshStat
      && (old.cursor === snapshot.sshStat.size || snapshot.sshDeferred)
      && ['device','inode','ctime','mtime','size'].every(field => snapshot.sshStat[field] === source.stat?.[field])) {
    return { bytes: 0, unchanged: true };
  }
  let resetStaging = upgradingParser && old.replay_parser_version !== store.parserVersion;
  let rebuildKind = old?.rebuild_kind ?? 'none';
  const read = (state) => reader.readTiming({ key: source.key, ...state, signal });
  let page = await read(old && !resetStaging ? { offset: old.cursor, previous: snapshot.sshStat,
    anchor: old.fingerprint, deferred: snapshot.sshDeferred } : {});
  if (page.status === 'replaced' && old) {
    rebuildKind = 'source'; resetStaging = true; page = await read({});
  }
  if (page.status === 'unchanged') return { bytes: 0, unchanged: true };
  if (page.status !== 'page') throw Object.assign(new Error('ssh_timing_unavailable'), {
    code: page.status === 'line_limit' ? 'export_resource_ssh_timing_line' : 'EACCES',
  });
  signal?.throwIfAborted();
  const before = { ...page.stat, sshStat: page.stat, sshThreadKey: page.threadKey, sshDeferred: page.deferred };
  const result = await commitTimingBatch(store, { old, sourceKey, before, upgradingParser, rebuildKind,
    sourceOwner: page.threadKey,
    resetStaging, start: resetStaging ? 0 : old?.cursor ?? 0, end: page.offset, signal, boundSshSource: true,
    exhausted: page.offset === page.stat.size || page.deferred,
    readLines: ({ onRecord }) => {
      for (const event of page.observations) {
        signal?.throwIfAborted();
        onRecord(event.record, event.end);
      }
      return { nextOffset: page.offset, partialDeferred: page.deferred };
    },
    verifyAfter: () => ({ ...before }), fingerprintAt: () => page.anchor,
  });
  return { ...result, bytes: page.bytesRead };
}

async function ingestCompressedTimingFile(store, path, { sourceKey, old, maxBytes, signal, onReadLine }) {
  let handle, attemptedBytes = 0, primaryError = null;
  try {
    signal?.throwIfAborted();
    handle = await store.filesystem.openSource(path);
    const physical = await handle.stat(), before = snapshot(physical);
    const previous = old ? JSON.parse(old.snapshot) : null;
    if (previous?.compression === 'zstd') safe(Number.isSafeInteger(old.cursor) && old.cursor >= 0
      && typeof previous.exhausted === 'boolean'
      && (previous.logicalSize === null || Number.isSafeInteger(previous.logicalSize)
        && previous.logicalSize >= old.cursor && previous.logicalSize <= 16 * 1024 ** 3)
      && (!previous.exhausted || previous.logicalSize !== null), 'invalid_source_snapshot');
    if (old) safe(Number.isSafeInteger(old.parser_version) && old.parser_version >= 0
      && old.parser_version <= store.parserVersion && Number.isSafeInteger(old.replay_parser_version)
      && old.replay_parser_version >= 0 && old.replay_parser_version <= store.parserVersion, 'incompatible_parser_version');
    const unchangedPhysical = previous?.compression === 'zstd' && sameFile(before, previous)
      && before.size === previous.size && before.mtime === previous.mtime && before.ctime === previous.ctime;
    const upgradingParser = old !== undefined && old.parser_version !== store.parserVersion;
    const reader = store.readCompressed();
    if (unchangedPhysical && !upgradingParser && old.rebuild_kind === 'none'
        && old.replay_parser_version === 0 && previous.exhausted === true) {
      reader.checkpoint(path, store.file, Infinity);
      return { bytes: 0, decodedBytes: 0, unchanged: true };
    }
    const resetStaging = !unchangedPhysical || upgradingParser && old.replay_parser_version !== store.parserVersion;
    const rebuildKind = unchangedPhysical ? old.rebuild_kind : 'source';
    const start = resetStaging ? 0 : old.cursor;
    reader.checkpoint(path, store.file, start);
    const slice = await reader.slice({ path, physical, start, maxBytes, consumer: store.file, signal });
    attemptedBytes = slice.readBytes;
    if (!slice.ready) {
      await verifyTimingSource(store, path, handle, before);
      return { bytes: slice.readBytes, decodedBytes: slice.readBytes, preparing: true,
        unchanged: false, remaining: 1, partial: false };
    }
    // A resumed parser checkpoint must refer to the same decoded prefix. This
    // check costs no additional decompression and never trusts a physical size
    // as a logical cursor.
    if (!resetStaging && old.cursor > 0) safe(
      slice.fingerprint(old.cursor, store.key, store.digest) === old.fingerprint, 'source_changed');
    const memoryHandle = {
      stat: async () => physical,
      async read(buffer, offset, length, position) {
        safe(position >= start && position + length <= slice.end, 'invalid_source_read');
        const bytes = slice.bytes.subarray(position - start, position - start + length);
        buffer.set(bytes, offset); return { bytesRead: bytes.length, buffer };
      },
    };
    const result = await commitTimingBatch(store, { old, sourceKey, before, upgradingParser,
      sourceOwner: store.sourceOwnerFromPath?.(path) ?? null,
      rebuildKind, resetStaging, start, end: slice.end, signal, onReadLine, exhausted: slice.exhausted,
      readLines: controls => forEachRolloutLine(memoryHandle, controls),
      verifyAfter: async () => ({ ...await verifyTimingSource(store, path, handle, before),
        compression: 'zstd', logicalSize: slice.logicalSize }),
      fingerprintAt: offset => slice.fingerprint(offset, store.key, store.digest),
    });
    reader.commit(path, store.file, result.cursor);
    return { ...result, decodedBytes: slice.readBytes,
      remaining: slice.exhausted ? Math.max(0, slice.end - result.cursor) : 1 };
  } catch (error) {
    primaryError = error;
    const reported = error?.message === 'source_changed' ? Object.assign(
      timingSourceError('source_recovery_failed', error.recoveryReason ?? 'source_changed_unknown'), { code: 'source_recovery_failed' }) : error;
    setAttemptedBytes(reported, attemptedBytes); throw reported;
  } finally {
    try { await handle?.close(); } catch (error) { if (!primaryError) throw error; }
  }
}

export function readTimingProjectionState(store, supplement = null) {
  const sources = sourceFacts(store.db).map(source => ({ ...source, role: 'primary' }));
  if (supplement) sources.push(...sourceFacts(supplement.db).map(source => ({ ...source, role: 'supplement' })));
  return { revision: revisionToken(store.db, supplement), sources };
}

function timingSupplementLookup(primary, supplement, samples) {
  const hex = key => Buffer.from(key).toString('hex');
  const active = [primary.db, supplement.db].filter(db => db.prepare('SELECT 1 FROM timing_turn_alias LIMIT 1').get());
  if (active.length === 0 || samples.size === 0) return key => samples.get(hex(key));
  const readers = active.map(db => ({
    current: db.prepare('SELECT key FROM timing_turn_alias WHERE legacy_key=?'),
    prior: db.prepare('SELECT legacy_key FROM timing_turn_alias WHERE key=?'),
  }));
  const targets = legacy => readers.map(({ current }) => current.get(legacy)?.key).filter(Boolean);
  return key => {
    const direct = samples.get(hex(key));
    if (direct) return direct;
    const current = targets(key);
    if (current.length > 0) {
      const canonical = hex(current[0]);
      if (current.some(target => hex(target) !== canonical) || targets(current[0]).length > 0) return undefined;
      return samples.get(canonical);
    }
    // The other store may still use a verified historical key for a source
    // it cannot replay. Only a unique, agreed alias can join that row.
    const canonical = hex(key);
    let match;
    for (const { prior } of readers) {
      for (const { legacy_key } of prior.iterate(key)) {
        const candidate = samples.get(hex(legacy_key));
        if (!candidate || targets(legacy_key).some(target => hex(target) !== canonical)) continue;
        if (match && match !== candidate) return undefined;
        match = candidate;
      }
    }
    return match;
  };
}

export function readTimingRows(store, { supplement = null, withRevision = false, day, range = null,
  currentSpeedOnly = false } = {}) {
  // Bound daily sharing reads before materializing rows. The all-history
  // dashboard/export limit must not make a small day unavailable merely
  // because retained history outside that day exceeds the export ceiling.
  let window = null;
  if (day !== undefined) {
    safe(typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day), 'invalid_day');
    const start = Date.parse(`${day}T00:00:00.000Z`);
    safe(Number.isSafeInteger(start) && start >= 0
      && new Date(start).toISOString().slice(0, 10) === day, 'invalid_day');
    window = [start, start + 86_400_000 - 1];
  }
  if (range !== null) {
    safe(window === null && Array.isArray(range) && range.length === 2
      && range.every(at => Number.isSafeInteger(at) && at >= 0) && range[0] <= range[1], 'invalid_window');
    window = range;
  }
  // Correlation handles remain local. Only joined numeric observations leave
  // this owner; a supplemental scan cannot add turns or replace old metrics.
  let byTimingKey = null;
  if (supplement) {
    safe(store.key.equals(supplement.key), 'correlation_mismatch');
    const candidates = supplement.db.prepare(`SELECT p.key,t.at,t.model,t.effort,t.tokens,t.reasoning,t.duration,t.ttft,
      t.responses,t.covered,t.quality,t.sample_tokens,t.sample_duration FROM turn_projection p
      JOIN turn t ON t.source=p.source AND t.key=COALESCE(p.observation_key,p.key)
      WHERE p.conflicting=0 AND t.sample_method='tool_free'${window ? ' AND p.at BETWEEN ? AND ?' : ''}
      LIMIT 100001`).all(...(window ?? []));
    safe(candidates.length <= 100000, 'export_limit');
    const samples = new Map(candidates.map(row => [Buffer.from(row.key).toString('hex'), row]));
    byTimingKey = timingSupplementLookup(store, supplement, samples);
  }
  const rows = store.db.prepare(`SELECT p.key,p.conflicting,s.parser_version,${PRIMARY_TURN_COLUMNS.map(column => `t.${column}`).join(',')}
    FROM turn_projection p JOIN turn t ON t.source=p.source AND t.key=COALESCE(p.observation_key,p.key)
    JOIN source s ON s.id=t.source
    ${window ? ' WHERE p.at BETWEEN ? AND ?' : ''} ORDER BY p.at,p.key LIMIT 100001`).all(...(window ?? []));
  safe(rows.length <= 100000, 'export_limit');
  const result = rows.map(({ key, conflicting, parser_version, turn_duration, speed_mode, speed_mode_source, api_service_tier, ...row }) => {
    if (conflicting) return { ...row, ...INVALID_TIMING, quality: 'conflicting_duplicate' };
    // A staged replay retains the previous generation until publication.
    // Never present its old speed as a measurement by the new algorithm.
    if (currentSpeedOnly && parser_version !== store.parserVersion) {
      row.sample_method = null;
      row.sample_duration = null;
      row.sample_tokens = null;
      row.sample_reasoning = null;
      row.sample_responses = 0;
    }
    // Legacy v1 rows predate the performance supplement. Keep their exact
    // reporting shape; newly parsed rows carry at least the explicit unknown
    // mode/service values and therefore expose the additive nullable fields.
    if (turn_duration !== null || speed_mode !== null || speed_mode_source !== null || api_service_tier !== null) {
      row.turn_duration = turn_duration;
      row.speed_mode = speed_mode;
      row.speed_mode_source = speed_mode_source;
      row.api_service_tier = api_service_tier;
    }
    const extra = byTimingKey?.(key);
    if (extra && row.model !== null && ['at', 'model', 'effort', 'tokens', 'reasoning',
      'duration', 'ttft', 'responses', 'covered', 'quality'].every(field => row[field] === extra[field])) {
      row.tool_free_tokens = extra.sample_tokens;
      row.tool_free_duration = extra.sample_duration;
    }
    return row;
  });
  if (!withRevision) return result;
  return { rows: result, ...readTimingProjectionState(store, supplement) };
}

export function timingReport(store) {
  const rows = readTimingRows(store);
  const diagnostics = {};
  for (const row of store.db.prepare('SELECT state FROM source').iterate()) {
    for (const [k, v] of Object.entries(JSON.parse(row.state).diagnostics ?? {}))
      diagnostics[k] = (diagnostics[k] ?? 0) + v;
  }
  return { method: store.method, diagnostics, turns: rows };
}

async function verifyTimingSource(store, path, handle, before) {
  const after = snapshot(await handle.stat()), named = snapshot(await store.filesystem.namedStat(path, handle));
  if (!sameFile(before, after) || !sameFile(before, named)) throw timingSourceError('source_changed', 'source_identity_changed');
  if (after.size < before.size) throw timingSourceError('source_changed', 'source_truncated_during_read');
  if (after.size > before.size) throw timingSourceError('source_changed', 'source_grew_during_read');
  if (before.mtime !== after.mtime || before.ctime !== after.ctime) throw timingSourceError('source_changed', 'source_metadata_changed_during_read');
  return after;
}

function sameTimingEvidence(left, right) {
  return PRIMARY_TURN_COLUMNS.every(column => left[column] === right[column]);
}

function selectTimingObservation(rows) {
  let first = null, complete = null, partial = null, blocked = null;
  let conflict = false, partialDisagreement = false;
  const observed = new Map();
  for (const row of rows) {
    if (row.quality === 'blocked_source') { blocked ??= row; continue; }
    first ??= row;
    if (row.quality === 'conflicting_duplicate') conflict = true;
    if (row.quality === 'complete') {
      if (complete !== null && !sameTimingEvidence(complete, row)) conflict = true;
      complete ??= row;
    } else {
      if (partial !== null && !sameTimingEvidence(partial, row)) partialDisagreement = true;
      partial ??= row;
    }
    for (const column of TIMING_IDENTITY_EVIDENCE) {
      const value = row[column];
      if (value == null || value === 'unknown') continue;
      if (observed.has(column) && observed.get(column) !== value) conflict = true;
      observed.set(column, value);
    }
  }
  conflict ||= complete === null && partialDisagreement;
  return { row: conflict ? first : complete ?? first ?? blocked, conflict };
}

async function refreshTimingProjection(db, signal) {
  // A confirmed legacy key is no longer its own logical turn. Remove any
  // earlier projection under that key as part of publishing the association.
  const aliasesRemoved = db.prepare('DELETE FROM turn_projection WHERE key IN ('
    + 'SELECT a.legacy_key FROM timing_turn_alias a JOIN timing_changed_keys c ON c.key=a.legacy_key)').run().changes;
  let changed = aliasesRemoved > 0;
  const keys = db.prepare('SELECT DISTINCT COALESCE(a.key,c.key) AS key FROM timing_changed_keys c'
    + ' LEFT JOIN timing_turn_alias a ON a.legacy_key=c.key');
  const candidates = db.prepare('SELECT * FROM turn WHERE key=?'
    + ' UNION ALL SELECT t.* FROM timing_turn_alias a JOIN turn t ON t.key=a.legacy_key WHERE a.key=?'
    + ' ORDER BY at,key,source');
  const prior = db.prepare('SELECT source,at,observation_key,conflicting FROM turn_projection WHERE key=?');
  const remove = db.prepare('DELETE FROM turn_projection WHERE key=?');
  const update = db.prepare('INSERT INTO turn_projection(key,source,at,observation_key,conflicting) VALUES (?,?,?,?,?)'
    + ' ON CONFLICT(key) DO UPDATE SET source=excluded.source,at=excluded.at,'
    + ' observation_key=excluded.observation_key,conflicting=excluded.conflicting');
  let processed = 0;
  for (const { key } of keys.iterate()) {
    if (signal && ++processed % 1024 === 0) {
      await yieldTurn();
      if (signal.aborted) throw new Error('cancelled');
    }
    const existing = prior.get(key);
    const { row, conflict } = selectTimingObservation(candidates.iterate(key, key));
    if (!row) {
      changed = remove.run(key).changes > 0 || changed;
      continue;
    }
    const observationKey = Buffer.from(key).equals(row.key) ? null : row.key;
    if (existing && existing.source === row.source && existing.at === row.at
        && existing.conflicting === Number(conflict)
        && (observationKey === null ? existing.observation_key === null
          : existing.observation_key !== null && Buffer.from(observationKey).equals(existing.observation_key))) continue;
    update.run(key, row.source, row.at, observationKey, Number(conflict));
    changed ||= existing !== undefined;
  }
  return changed;
}

async function commitTimingBatch(store, { old, sourceKey, before, upgradingParser, rebuildKind,
  resetStaging, start, end, signal, onReadLine, exhausted, readLines, verifyAfter, fingerprintAt, boundSshSource = false, sourceOwner = null }) {
  const { db, key, createParser } = store;
  const stagedReplay = upgradingParser || rebuildKind !== 'none';
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!old) db.prepare('INSERT INTO source(digest,fingerprint,cursor,snapshot,state) VALUES (?,?,?,?,?)')
        .run(sourceKey, '', 0, JSON.stringify(before), '{}');
      const source = old?.id ?? Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
      db.exec('DELETE FROM timing_changed_keys');
      const remember = db.prepare('INSERT OR IGNORE INTO timing_changed_keys VALUES (?)');
      const rememberSource = db.prepare('INSERT OR IGNORE INTO timing_changed_keys SELECT key FROM turn WHERE source=?');
      const aliasExists = db.prepare('SELECT key FROM timing_turn_alias WHERE legacy_key=?');
      const aliasTarget = db.prepare('SELECT 1 FROM timing_turn_alias WHERE key=? LIMIT 1');
      const proveLegacy = db.prepare('SELECT 1 FROM turn t JOIN source s ON s.id=t.source'
        + ' WHERE t.key=? AND s.parser_version<=22 LIMIT 1');
      const addAlias = db.prepare('INSERT INTO timing_turn_alias VALUES (?,?)');
      function associateLegacy(turnKey, legacyKey) {
        if (legacyKey === null) return;
        const known = aliasExists.get(legacyKey);
        if (known) {
          safe(Buffer.from(known.key).equals(turnKey), 'conflicting_timing_identity');
          return;
        }
        if (!proveLegacy.get(legacyKey)) return;
        safe(!aliasExists.get(turnKey) && !aliasTarget.get(legacyKey), 'conflicting_timing_identity');
        addAlias.run(legacyKey, turnKey);
        remember.run(legacyKey);
        remember.run(turnKey);
      }
      // Parser repairs and source rebuilds may span many bounded reads. Keep
      // prior live rows until the complete replacement commits atomically.
      const table = stagedReplay ? 'parser_replay_turn' : 'turn';
      if (resetStaging) db.prepare('DELETE FROM parser_replay_turn WHERE source=?').run(source);
      const columns = stagedReplay ? `${TURN_COLUMNS},legacy_key` : TURN_COLUMNS;
      const insert = db.prepare(`INSERT INTO ${table} (${columns})
        VALUES (${columns.split(',').map(() => '?').join(',')})`);
      const existing = db.prepare(`SELECT ${PRIMARY_TURN_COLUMNS.join(',')} FROM ${table} WHERE source=? AND key=?`);
      const conflict = db.prepare(`UPDATE ${table} SET quality='conflicting_duplicate' WHERE source=? AND key=?`);
      const saved = resetStaging ? null : old ? JSON.parse(old.state) : null;
      let discardLine = saved?.discardLine === true;
      const parser = createParser(key, saved, turn => {
        const turnKey = Buffer.from(turn.key, 'hex');
        const legacyKey = turn.legacyKey === undefined ? null : Buffer.from(turn.legacyKey, 'hex');
        safe(turnKey.length === 32 && (legacyKey === null || legacyKey.length === 32 && !legacyKey.equals(turnKey)),
          'invalid_timing_identity');
        const prior = existing.get(source, turnKey);
        const values = PRIMARY_TURN_COLUMNS.map(column => turn[column] ?? null);
        if (!prior) insert.run(turnKey, source, turn.offset, ...values, ...(stagedReplay ? [legacyKey] : []));
        else if (prior.quality !== 'conflicting_duplicate'
            && PRIMARY_TURN_COLUMNS.some((column, index) => prior[column] !== values[index])) conflict.run(source, turnKey);
        if (!stagedReplay) {
          associateLegacy(turnKey, legacyKey);
          remember.run(turnKey);
        }
      }, { boundSshSource, sourceOwner, legacyLocalKeys: true });
      const receipt = await readLines({ start, end, signal,
        onRecord: (record, offset) => {
          if (discardLine) discardLine = false;
          else parser.record(record, offset);
          onReadLine?.();
        },
        onLine: (line, offset, partial) => {
          if (discardLine) discardLine = false;
          else parser.line(line, offset, partial);
          onReadLine?.();
        } });
      if (receipt.aborted || signal?.aborted) throw new Error('cancelled');
      const after = await verifyAfter();
      let nextOffset = receipt.nextOffset;
      // Persist only the fact that an oversized line is being discarded. This
      // allows arbitrarily large content lines without retaining their bytes or
      // repeatedly reading the same prefix. Resume parsing after its newline.
      if (nextOffset === start && (discardLine || end - start > 64 * 1024)) {
        if (!discardLine) parser.line(Buffer.alloc(0), end, true);
        discardLine = true; nextOffset = end;
      }
      const state = parser.state(); state.discardLine = discardLine;
      // A stable EOF scan may defer an incomplete final line. Mark the source
      // exhausted for this file version so it is not retried forever; a later
      // append triggers the bounded late-source rebuild and parses that line.
      after.exhausted = exhausted;
      let invalidatedByBlock = false;
      if (state.blocked) {
        const blocked = db.prepare(`UPDATE ${table} SET model=NULL,effort=NULL,duration=NULL,ttft=NULL,sample_tokens=NULL,sample_reasoning=NULL,sample_duration=NULL,sample_responses=0,sample_method=NULL,turn_duration=NULL,speed_mode=NULL,speed_mode_source=NULL,api_service_tier=NULL,quality='blocked_source' WHERE source=? AND quality<>'blocked_source'`).run(source);
        if (!stagedReplay && blocked.changes > 0) {
          rememberSource.run(source);
          invalidatedByBlock = true;
        }
      }
      const replacementComplete = stagedReplay && after.exhausted;
      if (replacementComplete) {
        const aliases = db.prepare('SELECT key,legacy_key FROM parser_replay_turn WHERE source=? AND legacy_key IS NOT NULL');
      let processed = 0;
      for (const { key, legacy_key } of aliases.iterate(source)) {
        if (signal && ++processed % 1024 === 0) {
          await yieldTurn();
          if (signal.aborted) throw new Error('cancelled');
        }
        associateLegacy(key, legacy_key);
      }
        rememberSource.run(source);
        db.prepare('DELETE FROM turn WHERE source=?').run(source);
        db.prepare(`INSERT INTO turn (${TURN_COLUMNS}) SELECT ${TURN_COLUMNS} FROM parser_replay_turn WHERE source=?`).run(source);
        db.prepare('DELETE FROM parser_replay_turn WHERE source=?').run(source);
        rememberSource.run(source);
      }
    const changedSelection = await refreshTimingProjection(db, signal);
      const previousRevision = old === undefined ? 0 : old.revision;
      const previousTelemetryRevision = old === undefined ? 0 : old.telemetry_revision;
      safe(Number.isSafeInteger(previousRevision) && previousRevision >= 0, 'invalid_revision');
      safe(Number.isSafeInteger(previousTelemetryRevision) && previousTelemetryRevision >= 0, 'invalid_telemetry_revision');
      const invalidated = changedSelection || replacementComplete || invalidatedByBlock;
      const revision = previousRevision + (invalidated ? 1 : 0);
      const telemetryRevision = previousTelemetryRevision + 1;
      safe(Number.isSafeInteger(revision) && revision >= 0, 'invalid_revision');
      safe(Number.isSafeInteger(telemetryRevision) && telemetryRevision >= 1, 'invalid_telemetry_revision');
    const fingerprint = await fingerprintAt(nextOffset);
    if (signal?.aborted) throw new Error('cancelled');
    db.prepare('UPDATE source SET fingerprint=?,cursor=?,snapshot=?,state=?,revision=?,telemetry_revision=?,parser_version=?,replay_parser_version=?,rebuild_kind=? WHERE id=?')
      .run(fingerprint, nextOffset,
          JSON.stringify(after), JSON.stringify(state), revision, telemetryRevision,
          upgradingParser && !replacementComplete ? old.parser_version : store.parserVersion,
          upgradingParser && !replacementComplete ? store.parserVersion : 0,
          replacementComplete ? 'none' : rebuildKind, source);
      db.exec('COMMIT');
      return { bytes: end - start, unchanged: false, replayed: stagedReplay, invalidated,
        revision, cursor: nextOffset, remaining: exhausted ? Math.max(0, end - nextOffset) : Math.max(1, before.size - nextOffset), partial: receipt.partialDeferred };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* Preserve the operation failure. */ }
      throw e;
    }
}
