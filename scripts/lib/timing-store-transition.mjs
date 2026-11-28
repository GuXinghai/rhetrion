import { createHash } from "node:crypto";
import { opendir } from "node:fs/promises";
import { win32 } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { types } from "node:util";
import { pathToFileURL } from "node:url";
import {
  loadWindowsLegacyStateReadBinding, loadWindowsLocalVolumeQueryBinding, openTimingStore, TIMING_STORE_SCHEMA_VERSIONS,
} from "../../src/platform/index.js";
import {
  createParser, createToolFreeParser, digest, INFERENCE_TIMING_PARSER_VERSION, MAX_STATE_BYTES,
} from "../../src/providers/codex/logs.js";

const APPLICATION_ID = 0x54425450;
const MAIN = "timing-experiment.sqlite";
const JOURNAL = MAIN + "-journal";
export const TIMING_STORE_TRANSITION_RECEIPT = "timing-store-transition-v1.json";
const METHODS = Object.freeze({
  primary: { method: 2, before: 12, after: 14, createParser },
  supplement: { method: 3, before: 13, after: 15, createParser: createToolFreeParser },
});
const MAX_DATABASE_BYTES = 1024 ** 3;
const MAX_LOGICAL_BYTES = 2 * MAX_DATABASE_BYTES;
const MAX_ROWS = 5_000_000;
const MAX_RECEIPT_BYTES = 4096;
const CHUNK_BYTES = 64 * 1024;
const KEY_VERSION = "usage-monitor-timing-identity-v1";
const SHA256 = /^[a-f0-9]{64}$/u;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const trustedErrors = new WeakSet();
const retainedResources = new Set();

// Frozen predecessor DDL. Version labels alone cannot admit other schemas.
const METADATA_SQL = `CREATE TABLE metadata (key BLOB NOT NULL CHECK(length(key)=32),
          identity_version TEXT NOT NULL CHECK(identity_version='usage-monitor-timing-identity-v1'))`;
const SOURCE_SQL = `CREATE TABLE source (id INTEGER PRIMARY KEY, digest BLOB UNIQUE NOT NULL,
          fingerprint TEXT NOT NULL, cursor INTEGER NOT NULL, snapshot TEXT NOT NULL,
          state TEXT NOT NULL CHECK(length(state)<=131072),
          revision INTEGER NOT NULL DEFAULT 0,
          telemetry_revision INTEGER NOT NULL DEFAULT 0,
          parser_version INTEGER NOT NULL DEFAULT 0,
          replay_parser_version INTEGER NOT NULL DEFAULT 0,
          rebuild_kind TEXT NOT NULL DEFAULT 'none' CHECK(rebuild_kind IN ('none','source','late')))`;
const TURN_COLUMNS_SQL = `source INTEGER NOT NULL, offset INTEGER NOT NULL,
  at INTEGER NOT NULL, model TEXT, effort TEXT, tokens INTEGER, reasoning INTEGER,
  duration INTEGER, ttft INTEGER, responses INTEGER NOT NULL, covered INTEGER NOT NULL,
  quality TEXT NOT NULL, sample_tokens INTEGER, sample_reasoning INTEGER,
  sample_duration INTEGER, sample_responses INTEGER NOT NULL,
  sample_total_responses INTEGER NOT NULL, sample_method TEXT,
  turn_duration INTEGER, speed_mode TEXT, speed_mode_source TEXT,
  api_service_tier TEXT`;

function timingCatalog(successor) {
  const table = (name, sql) => ["table", name, name, sql];
  const index = (name, owner, sql = "CREATE INDEX " + name + " ON " + owner + "(key)") =>
    ["index", name, owner, sql];
  const turn = name => table(name, "CREATE TABLE " + name + (successor
    ? " (key BLOB NOT NULL, " + TURN_COLUMNS_SQL
      + (name === "parser_replay_turn" ? ", legacy_key BLOB" : "") + ",\n  PRIMARY KEY(source, key)) WITHOUT ROWID"
    : " (key BLOB PRIMARY KEY, " + TURN_COLUMNS_SQL + ") WITHOUT ROWID"));
  return [
    table("metadata", METADATA_SQL), table("source", SOURCE_SQL),
    index("sqlite_autoindex_source_1", "source", null),
    turn("turn"), turn("parser_replay_turn"),
    ...(successor ? [
      index("turn_key", "turn"),
      table("turn_projection", `CREATE TABLE turn_projection (
          key BLOB PRIMARY KEY, source INTEGER NOT NULL, at INTEGER NOT NULL, observation_key BLOB,
          conflicting INTEGER NOT NULL DEFAULT 0 CHECK(conflicting IN (0,1)),
          FOREIGN KEY(source, observation_key) REFERENCES turn(source, key) DEFERRABLE INITIALLY DEFERRED
        ) WITHOUT ROWID`),
      index("turn_projection_time", "turn_projection", "CREATE INDEX turn_projection_time ON turn_projection(at)"),
      table("timing_turn_alias",
        "CREATE TABLE timing_turn_alias (legacy_key BLOB PRIMARY KEY, key BLOB NOT NULL CHECK(key<>legacy_key)) WITHOUT ROWID"),
      index("timing_turn_alias_key", "timing_turn_alias"),
    ] : [index("turn_time", "turn", "CREATE INDEX turn_time ON turn(at)")]),
  ].sort((left, right) => left[1] < right[1] ? -1 : 1);
}

const sourceFields = {
  id: "positive", digest: "blob", fingerprint: "fingerprint", cursor: "integer", snapshot: "snapshot",
  state: "state", revision: "integer", telemetry_revision: "integer", parser_version: "parser",
  replay_parser_version: "parser", rebuild_kind: "rebuild",
};
const turnFields = {
  key: "blob", source: "positive", offset: "integer", at: "instant", model: "token?", effort: "token?",
  tokens: "integer?", reasoning: "integer?", duration: "integer?", ttft: "integer?", responses: "integer",
  covered: "integer", quality: "token", sample_tokens: "integer?", sample_reasoning: "integer?",
  sample_duration: "integer?", sample_responses: "integer", sample_total_responses: "integer",
  sample_method: "token?", turn_duration: "integer?", speed_mode: "token?", speed_mode_source: "token?",
  api_service_tier: "token?",
};
const TABLES = [
  { name: "metadata", primary: "key", fields: { key: "blob", identity_version: "identity" } },
  { name: "source", primary: "id", fields: sourceFields },
  { name: "turn", primary: "key", fields: turnFields },
  { name: "parser_replay_turn", primary: "key", fields: turnFields },
];

function fail(category) {
  const error = new Error("Protected timing-store copy transition refused");
  error.code = "TIMING_STORE_TRANSITION_" + category;
  trustedErrors.add(error);
  throw error;
}

export function classifyTimingStoreTransitionFailure(error) {
  return trustedErrors.has(error) ? error.code : "TIMING_STORE_TRANSITION_UNAVAILABLE";
}

function rootPath(value) {
  const normalized = typeof value === "string" ? value.replaceAll("/", "\\") : "";
  const parts = normalized.slice(3).split("\\").filter(Boolean);
  if (!/^[a-z]:\\/iu.test(normalized) || normalized.length > 4_000 || !parts.length
      || parts.some(part => part === "." || part === ".." || /[\x00-\x1f<>:"|?*]|[. ]$/u.test(part)
        || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) fail("ARGUMENTS");
  return win32.resolve(normalized);
}

function contains(parent, child) {
  const relative = win32.relative(parent, child);
  return relative === "" || (!win32.isAbsolute(relative) && relative !== ".." && !relative.startsWith("..\\"));
}

function validateOptions(options) {
  const required = ["sourceRoot", "destinationRoot", "method", "expectedSourceSha256"];
  if (!options || types.isProxy(options) || Object.getPrototypeOf(options) !== Object.prototype
      || !required.every(key => Object.hasOwn(options, key))
      || !Reflect.ownKeys(options).every(key => [...required, "signal"].includes(key)
        && Object.hasOwn(Object.getOwnPropertyDescriptor(options, key), "value"))) fail("ARGUMENTS");
  const { method, expectedSourceSha256, signal } = options;
  if (typeof method !== "string" || !Object.hasOwn(METHODS, method)
      || typeof expectedSourceSha256 !== "string" || !SHA256.test(expectedSourceSha256)
      || signal !== undefined && (!(signal instanceof AbortSignal) || types.isProxy(signal))) fail("ARGUMENTS");
  const sourceRoot = rootPath(options.sourceRoot);
  const destinationRoot = rootPath(options.destinationRoot);
  if (contains(sourceRoot, destinationRoot) || contains(destinationRoot, sourceRoot)) fail("ROOT_COLLISION");
  return { sourceRoot, destinationRoot, method, expectedSourceSha256, signal };
}

const missing = error => ["ENOENT", "WINDOWS_FILESYSTEM_NOT_FOUND"].includes(error?.code);
const sha = input => createHash("sha256").update(input).digest("hex");
const fileIdentity = stat => ({ volumeSerialNumber: stat.dev, fileId: stat.ino, linkCount: stat.nlink });
const validIdentity = identity => identity && typeof identity.volumeSerialNumber === "string"
  && typeof identity.fileId === "string" && /^[a-f0-9]{16}$/u.test(identity.volumeSerialNumber)
  && /^[a-f0-9]{32}$/u.test(identity.fileId) && identity.linkCount === 1;
const sameIdentity = (left, right) => validIdentity(left) && validIdentity(right)
  && left.volumeSerialNumber === right.volumeSerialNumber && left.fileId === right.fileId;
const statFields = ["dev", "ino", "nlink", "size", "birthtimeMs", "mtimeMs", "ctimeMs"];
const identitySha = identity => sha(JSON.stringify([identity.volumeSerialNumber, identity.fileId, identity.linkCount]));
const checkCancelled = signal => { if (signal?.aborted) fail("CANCELLED"); };

function assertSchema(database, version, successor) {
  const expected = timingCatalog(successor);
  const observed = database.prepare(`SELECT type,substr(name,1,128) AS name,substr(tbl_name,1,128) AS tbl_name,
    CASE WHEN sql IS NULL OR length(sql)<=4096 THEN sql ELSE '' END AS sql
    FROM sqlite_schema ORDER BY sqlite_schema.name LIMIT ?`)
    .all(expected.length + 1).map(value => [value.type, value.name, value.tbl_name, value.sql]);
  if (database.prepare("PRAGMA application_id").get().application_id !== APPLICATION_ID
      || database.prepare("PRAGMA user_version").get().user_version !== version
      || JSON.stringify(observed) !== JSON.stringify(expected)) fail("SCHEMA_UNSUPPORTED");
  if (database.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok"
      || database.prepare("PRAGMA foreign_key_check").get() !== undefined) fail("INTEGRITY_FAILED");
}

function assertHeader(bytes, version) {
  if (bytes.subarray(0, 16).toString("binary") !== "SQLite format 3\0"
      || bytes[18] !== 1 || bytes[19] !== 1 || bytes.readUInt32BE(68) !== APPLICATION_ID
      || bytes.readUInt32BE(60) !== version) fail("SCHEMA_UNSUPPORTED");
}

const integerKinds = new Set(["integer", "positive", "instant", "parser"]);
const baseKind = kind => kind.replace(/\?$/u, "");
const textBound = kind => kind === "state" ? MAX_STATE_BYTES : kind === "snapshot" ? 8192 : 128;

function valueFor(kind, storage, value) {
  const base = baseKind(kind);
  if (kind.endsWith("?") && storage === "null") return null;
  if (integerKinds.has(base)) {
    if (storage !== "integer" || typeof value !== "bigint" || value < (base === "positive" ? 1n : 0n)
        || value > (base === "parser" ? BigInt(INFERENCE_TIMING_PARSER_VERSION)
          : base === "instant" ? 8_640_000_000_000_000n : BigInt(Number.MAX_SAFE_INTEGER))) fail("PAYLOAD_INVALID");
    return value;
  }
  if (base === "blob") {
    if (storage !== "blob" || !(value instanceof Uint8Array) || value.byteLength !== 32) fail("PAYLOAD_INVALID");
    return value;
  }
  const bound = textBound(base);
  if (storage !== "text" || !(value instanceof Uint8Array) || !value.byteLength || value.byteLength > bound) {
    fail("PAYLOAD_INVALID");
  }
  let text;
  try { text = decoder.decode(value); } catch { fail("PAYLOAD_INVALID"); }
  if (base === "state" || base === "snapshot") {
    let parsed;
    try { parsed = JSON.parse(text); } catch { fail("PAYLOAD_INVALID"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("PAYLOAD_INVALID");
  } else if (!(base === "identity" && text === KEY_VERSION
      || base === "fingerprint" && SHA256.test(text)
      || base === "rebuild" && ["none", "source", "late"].includes(text)
      || base === "token" && /^[a-z0-9][a-z0-9_.:-]{0,127}$/iu.test(text))) {
    fail("PAYLOAD_INVALID");
  }
  return text;
}

function encodedRow(values) {
  return JSON.stringify(values.map(value => typeof value === "bigint" ? ["integer", String(value)]
    : value instanceof Uint8Array ? ["blob", Buffer.from(value).toString("hex")] : value)) + "\n";
}

function boundedValueSql(field, kind) {
  const base = baseKind(kind);
  if (integerKinds.has(base)) return "CASE WHEN typeof(" + field + ")='integer' THEN " + field + " END AS " + field;
  if (base === "blob") return "CASE WHEN typeof(" + field + ")='blob' AND length(" + field + ")=32 THEN " + field + " END AS " + field;
  const bytes = "CAST(" + field + " AS BLOB)";
  return "CASE WHEN typeof(" + field + ")='text' AND length(" + bytes + ")<=" + textBound(base)
    + " THEN " + bytes + " END AS " + field;
}

async function logicalCopy(database, signal, destination = null) {
  const proof = {};
  let totalBytes = 0;
  let totalRows = 0;
  for (const { name, primary, fields } of TABLES) {
    const columns = Object.entries(fields);
    const names = columns.map(([field]) => field);
    const select = columns.flatMap(([field, kind], index) => [
      boundedValueSql(field, kind),
      "typeof(" + field + ") AS type" + index,
    ]).join(",");
    const input = database.prepare("SELECT " + select + " FROM " + name + " ORDER BY " + primary);
    input.setReadBigInts(true);
    const insert = destination && name !== "metadata"
      ? destination.prepare("INSERT INTO " + name + "(" + names.join(",") + ") VALUES (" + names.map(() => "?").join(",") + ")")
      : null;
    const hash = createHash("sha256");
    let count = 0;
    for (const row of input.iterate()) {
      const values = columns.map(([field, kind], index) => valueFor(kind, row["type" + index], row[field]));
      const encoded = encodedRow(values);
      totalBytes += Buffer.byteLength(encoded);
      if (++totalRows > MAX_ROWS || totalBytes > MAX_LOGICAL_BYTES) fail("LIMIT");
      hash.update(encoded);
      count++;
      insert?.run(...values);
      if (totalRows % 2048 === 0) { await setImmediate(); checkCancelled(signal); }
    }
    proof[name] = { count, sha256: hash.digest("hex") };
    checkCancelled(signal);
  }
  if (proof.metadata.count !== 1) fail("PAYLOAD_INVALID");
  for (const name of ["turn", "parser_replay_turn"]) {
    if (database.prepare("SELECT 1 FROM " + name + " t LEFT JOIN source s ON s.id=t.source WHERE s.id IS NULL LIMIT 1")
      .get() !== undefined) fail("PAYLOAD_INVALID");
  }
  return proof;
}

function verifyProjection(database) {
  if (database.prepare("SELECT 1 FROM parser_replay_turn WHERE legacy_key IS NOT NULL LIMIT 1").get() !== undefined
      || database.prepare("SELECT 1 FROM timing_turn_alias LIMIT 1").get() !== undefined
      || database.prepare(`SELECT 1 FROM turn t LEFT JOIN turn_projection p ON p.key=t.key
        WHERE p.key IS NULL OR p.source<>t.source OR p.at<>t.at OR p.observation_key IS NOT NULL
          OR p.conflicting<>0 LIMIT 1`).get() !== undefined
      || database.prepare(`SELECT 1 FROM turn_projection p LEFT JOIN turn t ON t.key=p.key AND t.source=p.source
        WHERE t.key IS NULL LIMIT 1`).get() !== undefined) fail("COPY_MISMATCH");
}

async function directoryContents(root) {
  const names = [];
  for await (const entry of await opendir(root)) {
    if (!entry.isFile() || names.length === 3) fail("DESTINATION_NOT_EMPTY");
    names.push(entry.name.toLowerCase());
  }
  return names.sort();
}

/**
 * Convert one explicitly selected protected cold predecessor. Only an exact
 * verified receipt makes an existing destination reusable. A partial copy
 * remains private and is never adopted implicitly.
 */
export async function prepareTimingStoreTransition(options) {
  const { sourceRoot, destinationRoot, method, signal, expectedSourceSha256 } = validateOptions(options);
  const contract = METHODS[method];
  if (TIMING_STORE_SCHEMA_VERSIONS[contract.method] !== contract.after) fail("SCHEMA_UNSUPPORTED");
  checkCancelled(signal);
  if (retainedResources.size) fail("CLOSE_FAILED");
  let native;
  try {
    native = loadWindowsLegacyStateReadBinding();
    if (native !== loadWindowsLocalVolumeQueryBinding()) fail("NATIVE_UNAVAILABLE");
  } catch { fail("NATIVE_UNAVAILABLE"); }
  try {
    if (native.isFixedLocalVolume(sourceRoot) !== true
        || native.isFixedLocalVolume(destinationRoot) !== true) fail("VOLUME_UNSUPPORTED");
  } catch { fail("VOLUME_UNSUPPORTED"); }

  const resources = [];
  let correlationKey;
  function hold(value, close) {
    resources.push(() => close(value));
    return value;
  }
  function closeLast() {
    try { resources.at(-1)(); } catch {
      retainedResources.add(resources);
      fail("CLOSE_FAILED");
    }
    resources.pop();
  }
  function freezeFile(root, rootIdentity, name, optional = false) {
    const path = win32.join(root, name);
    let lease;
    try { lease = native.openLegacyStateFile(path); } catch (error) {
      if (optional && missing(error)) return null;
      throw error;
    }
    hold(lease, value => native.closeSourceFile(value));
    const before = native.statSourceFile(lease);
    const inspected = native.inspectProtectedChild(root, rootIdentity, name);
    const identity = inspected?.identity;
    if (!before || !sameIdentity(fileIdentity(before), identity)
        || inspected.isRegularFile !== true || inspected.isReparsePoint !== false
        || inspected.ownerMatches !== true || inspected.daclProtected !== true
        || inspected.nullDacl !== false || inspected.broadAccess !== false || inspected.nonOwnerAllow !== false
        || inspected.unrecognizedAce !== false || inspected.finalPathResolved !== true
        || !Number.isSafeInteger(before.size) || before.size < 0
        || ![before.birthtimeMs, before.mtimeMs, before.ctimeMs].every(Number.isFinite)) fail("FILE_INVALID");
    return { path, lease, before, identity };
  }
  function recheck(entry) {
    const after = native.statSourceFile(entry.lease);
    if (!after || statFields.some(key => after[key] !== entry.before[key])) fail("FILE_CHANGED");
  }
  function read(entry, offset, size) {
    checkCancelled(signal);
    const bytes = native.readSourceFile(entry.lease, offset, size);
    if (!Buffer.isBuffer(bytes) || bytes.length !== size) fail("READ_FAILED");
    return bytes;
  }
  async function hashFile(entry) {
    if (entry === null) return null;
    const hash = createHash("sha256");
    for (let offset = 0; offset < entry.before.size;) {
      const bytes = read(entry, offset, Math.min(CHUNK_BYTES, entry.before.size - offset));
      try { hash.update(bytes); offset += bytes.length; } finally { bytes.fill(0); }
      if (offset % (4 * 1024 * 1024) === 0) await setImmediate();
    }
    recheck(entry);
    return hash.digest("hex");
  }
  function requireCold(root, rootIdentity, prior = undefined) {
    for (const suffix of ["-wal", "-shm"]) {
      if (freezeFile(root, rootIdentity, MAIN + suffix, true)) fail("NOT_COLD");
    }
    const journal = freezeFile(root, rootIdentity, JOURNAL, true);
    if (journal !== null && journal.before.size > 0) {
      if (journal.before.size < 28 || journal.before.size > MAX_DATABASE_BYTES) fail("NOT_COLD");
      const header = read(journal, 0, 28);
      try { if (header.some(byte => byte !== 0)) fail("NOT_COLD"); } finally { header.fill(0); }
    }
    if (prior !== undefined && (prior === null ? journal !== null
      : journal === null || !sameIdentity(prior.identity, journal.identity))) fail("FILE_CHANGED");
    return journal;
  }
  function inspectImage(entry, version) {
    if (entry.before.size < 100 || entry.before.size > MAX_DATABASE_BYTES) fail("LIMIT");
    const header = read(entry, 0, 100);
    try { assertHeader(header, version); } finally { header.fill(0); }
  }
  function admitDatabase(entry, version, successor) {
    const database = hold(new DatabaseSync(pathToFileURL(entry.path).href + "?mode=ro&immutable=1",
      { readOnly: true, timeout: 100 }), db => {
      db.close();
      if (db.isOpen !== false) fail("CLOSE_FAILED");
    });
    database.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-2048; PRAGMA mmap_size=0;");
    database.enableDefensive?.(true);
    assertSchema(database, version, successor);
    return database;
  }
  const releaseGuard = entry => native.releaseProtectedDirectoryGuard(entry.guard);

  try {
    const legacy = hold(native.acquireLegacyStateDirectoryGuard(sourceRoot), releaseGuard);
    const sourceGuard = hold(native.acquireProtectedDirectoryGuard(sourceRoot), releaseGuard);
    const targetGuard = hold(native.acquireProtectedDirectoryGuard(destinationRoot), releaseGuard);
    if (!sameIdentity(legacy.identity, sourceGuard.identity) || !validIdentity(targetGuard.identity)
        || native.legacyStateRootsDisjoint(legacy.guard, targetGuard.guard) !== true) fail("ROOT_COLLISION");
    const names = await directoryContents(destinationRoot);
    const verifyOnly = names.length > 0;
    if (verifyOnly && (!names.includes(MAIN) || !names.includes(TIMING_STORE_TRANSITION_RECEIPT)
        || names.some(name => ![MAIN, JOURNAL, TIMING_STORE_TRANSITION_RECEIPT].includes(name)))) {
      fail("DESTINATION_NOT_EMPTY");
    }
    const before = freezeFile(sourceRoot, sourceGuard.identity, MAIN);
    const sourceJournal = requireCold(sourceRoot, sourceGuard.identity);
    inspectImage(before, contract.before);
    if (await hashFile(before) !== expectedSourceSha256) fail("SOURCE_HASH_MISMATCH");
    const sourceJournalSha256 = await hashFile(sourceJournal);
    const source = admitDatabase(before, contract.before, false);
    const sourceProof = await logicalCopy(source, signal);
    correlationKey = Buffer.from(source.prepare("SELECT key FROM metadata").get().key);

    let targetIdentity;
    if (!verifyOnly) {
      checkCancelled(signal);
      const store = await openTimingStore(destinationRoot, {
        createParser: contract.createParser, digest, METHOD: contract.method, MAX_STATE_BYTES,
        parserVersion: INFERENCE_TIMING_PARSER_VERSION, correlationKey, requireNew: true,
      });
      hold(store, value => { value.close(); value.key.fill(0); });
      targetIdentity = native.inspectProtectedChild(destinationRoot, targetGuard.identity, MAIN)?.identity;
      if (!validIdentity(targetIdentity)) fail("FILE_INVALID");
      const target = store.db;
      target.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA journal_size_limit=0;");
      assertSchema(target, contract.after, true);
      target.exec("BEGIN IMMEDIATE");
      try {
        const copied = await logicalCopy(source, signal, target);
        if (JSON.stringify(copied) !== JSON.stringify(sourceProof)) fail("COPY_MISMATCH");
        target.exec("INSERT INTO turn_projection(key,source,at) SELECT key,source,at FROM turn;");
        checkCancelled(signal);
        target.exec("COMMIT");
      } catch (error) {
        if (target.isTransaction) target.exec("ROLLBACK");
        throw error;
      }
      closeLast();
    }
    closeLast();

    const after = freezeFile(destinationRoot, targetGuard.identity, MAIN);
    if (targetIdentity && !sameIdentity(targetIdentity, after.identity)) fail("FILE_CHANGED");
    const targetJournal = requireCold(destinationRoot, targetGuard.identity);
    inspectImage(after, contract.after);
    const target = admitDatabase(after, contract.after, true);
    const targetProof = await logicalCopy(target, signal);
    verifyProjection(target);
    closeLast();
    if (JSON.stringify(sourceProof) !== JSON.stringify(targetProof)) fail("COPY_MISMATCH");
    const targetSha256 = await hashFile(after);
    const targetJournalSha256 = await hashFile(targetJournal);
    if (await hashFile(before) !== expectedSourceSha256
        || await hashFile(sourceJournal) !== sourceJournalSha256) fail("FILE_CHANGED");
    requireCold(sourceRoot, sourceGuard.identity, sourceJournal);
    requireCold(destinationRoot, targetGuard.identity, targetJournal);
    const expectedNames = [MAIN, ...(targetJournal ? [JOURNAL] : []),
      ...(verifyOnly ? [TIMING_STORE_TRANSITION_RECEIPT] : [])].sort();
    if (JSON.stringify(await directoryContents(destinationRoot)) !== JSON.stringify(expectedNames)) fail("DESTINATION_NOT_EMPTY");
    const receipt = {
      schemaVersion: "timing-store-transition-v1", method,
      sourceVersion: contract.before, destinationVersion: contract.after,
      sourceSha256: expectedSourceSha256, destinationSha256: targetSha256,
      sourceJournalSha256, destinationJournalSha256: targetJournalSha256,
      sourceJournalIdentitySha256: sourceJournal ? identitySha(sourceJournal.identity) : null,
      destinationJournalIdentitySha256: targetJournal ? identitySha(targetJournal.identity) : null,
      sourceRootIdentitySha256: identitySha(sourceGuard.identity),
      destinationRootIdentitySha256: identitySha(targetGuard.identity),
      sourceIdentitySha256: identitySha(before.identity), destinationIdentitySha256: identitySha(after.identity),
      rows: Object.fromEntries(Object.entries(sourceProof).map(([table, proof]) => [table, proof.count])),
    };
    const bytes = Buffer.from(JSON.stringify(receipt) + "\n");
    checkCancelled(signal);
    if (!verifyOnly) native.createProtectedChild(destinationRoot, targetGuard.identity, TIMING_STORE_TRANSITION_RECEIPT, bytes);
    const published = freezeFile(destinationRoot, targetGuard.identity, TIMING_STORE_TRANSITION_RECEIPT);
    if (published.before.size !== bytes.length || published.before.size > MAX_RECEIPT_BYTES
        || !read(published, 0, published.before.size).equals(bytes)) fail("RECEIPT_MISMATCH");
    return { status: verifyOnly ? "timing_store_copy_verified" : "timing_store_copy_prepared",
      method, sourceVersion: contract.before, destinationVersion: contract.after, rows: receipt.rows };
  } catch (error) {
    if (trustedErrors.has(error)) throw error;
    if (error?.code === "already_exists" || error?.message === "timing_destination_exists") fail("DESTINATION_NOT_EMPTY");
    fail("UNAVAILABLE");
  } finally {
    correlationKey?.fill(0);
    // Do not release the supporting native guards after an unconfirmed close.
    if (!retainedResources.has(resources)) while (resources.length) closeLast();
  }
}
