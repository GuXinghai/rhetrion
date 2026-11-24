const APPLICATION_ID = 0x52545553;
const SCHEMA_VERSION = 1;
const MAX_PAYLOAD_LENGTH = 262_144;
const MAX_INTERVALS_PER_READ = 128;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function transaction(database, operation) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

/** The caller owns the protected SQLite connection and its lifecycle. */
export function createRemoteThreadUsageStore(database, { initialize = false, isSeriesKey, validateUsage, diffUsage } = {}) {
  if (![isSeriesKey, validateUsage, diffUsage].every((operation) => typeof operation === "function")) {
    throw new TypeError("remote_usage_store_policy_invalid");
  }
  function schemaIdentity() {
    return [database.prepare("PRAGMA application_id").get().application_id,
      database.prepare("PRAGMA user_version").get().user_version];
  }

  if (initialize) {
    transaction(database, () => {
      const [applicationId, version] = schemaIdentity();
      if (applicationId !== 0 || version !== 0 || database.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        fail("remote_usage_store_not_empty");
      }
      database.exec(`
        CREATE TABLE remote_usage_checkpoint (
          series_key TEXT PRIMARY KEY CHECK(length(series_key) = 64),
          observed_at_ms INTEGER NOT NULL CHECK(observed_at_ms >= 0),
          snapshot TEXT NOT NULL CHECK(length(snapshot) <= ${MAX_PAYLOAD_LENGTH})
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE remote_usage_interval (
          series_key TEXT NOT NULL REFERENCES remote_usage_checkpoint(series_key),
          from_ms INTEGER NOT NULL CHECK(from_ms >= 0),
          through_ms INTEGER NOT NULL CHECK(through_ms > from_ms),
          usage TEXT NOT NULL CHECK(length(usage) <= ${MAX_PAYLOAD_LENGTH}),
          PRIMARY KEY(series_key, through_ms)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE remote_usage_revision (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
          revision INTEGER NOT NULL CHECK(revision >= 0)
        ) STRICT;
        INSERT INTO remote_usage_revision VALUES (1, 0);
        PRAGMA application_id=${APPLICATION_ID};
        PRAGMA user_version=${SCHEMA_VERSION};
      `);
    });
  }
  const [applicationId, version] = schemaIdentity();
  if (applicationId !== APPLICATION_ID || version !== SCHEMA_VERSION) fail("remote_usage_store_incompatible");

  const read = database.prepare("SELECT observed_at_ms, snapshot FROM remote_usage_checkpoint WHERE series_key = ?");
  const write = database.prepare(`INSERT INTO remote_usage_checkpoint VALUES (?, ?, ?)
    ON CONFLICT(series_key) DO UPDATE SET observed_at_ms=excluded.observed_at_ms, snapshot=excluded.snapshot`);
  const advanceCheckpoint = database.prepare("UPDATE remote_usage_checkpoint SET observed_at_ms=? WHERE series_key=?");
  const insert = database.prepare("INSERT INTO remote_usage_interval VALUES (?, ?, ?, ?)");
  const intervals = database.prepare(`SELECT from_ms, through_ms, usage FROM remote_usage_interval
    WHERE series_key = ? AND through_ms > ? AND through_ms <= ? ORDER BY through_ms LIMIT ?`);
  const advance = database.prepare("UPDATE remote_usage_revision SET revision=revision+1 WHERE singleton=1");
  const readRevision = database.prepare("SELECT revision FROM remote_usage_revision WHERE singleton=1");

  function readCheckpoint(seriesKey) {
    if (!isSeriesKey(seriesKey)) fail("remote_usage_series_invalid");
    const row = read.get(seriesKey);
    if (!row) return null;
    let usage;
    try { usage = JSON.parse(row.snapshot); } catch { fail("remote_usage_checkpoint_invalid"); }
    if (!validateUsage(usage) || !Number.isSafeInteger(row.observed_at_ms) || row.observed_at_ms < 0) {
      fail("remote_usage_checkpoint_invalid");
    }
    return { seriesKey, observedAtMs: row.observed_at_ms, usage };
  }

  return Object.freeze({
    readCheckpoint,
    readIntervals(seriesKey, { afterMs, throughMs } = {}) {
      if (!isSeriesKey(seriesKey) || !Number.isSafeInteger(afterMs) || afterMs < 0
        || !Number.isSafeInteger(throughMs) || throughMs < afterMs) fail("remote_usage_interval_query_invalid");
      const rows = intervals.all(seriesKey, afterMs, throughMs, MAX_INTERVALS_PER_READ + 1);
      const page = rows.slice(0, MAX_INTERVALS_PER_READ).map((row) => {
        let usage;
        try { usage = { ...JSON.parse(row.usage), status: "available" }; }
        catch { fail("remote_usage_interval_invalid"); }
        if (!validateUsage(usage) || !Number.isSafeInteger(row.from_ms)
          || !Number.isSafeInteger(row.through_ms) || row.from_ms < 0 || row.from_ms >= row.through_ms) {
          fail("remote_usage_interval_invalid");
        }
        return { fromMs: row.from_ms, throughMs: row.through_ms, counters: usage.counters, groups: usage.groups };
      });
      return { intervals: page, nextAfterMs: rows.length > MAX_INTERVALS_PER_READ ? page.at(-1).throughMs : null };
    },
    readRevision() {
      const revision = readRevision.get()?.revision;
      if (!Number.isSafeInteger(revision) || revision < 0) fail("remote_usage_revision_invalid");
      return revision;
    },
    commitSample(sample, expectedAtMs) {
      const { seriesKey, observedAtMs, usage } = sample;
      if (!isSeriesKey(seriesKey) || !Number.isSafeInteger(observedAtMs) || observedAtMs < 0
        || !validateUsage(usage)) fail("remote_usage_sample_invalid");
      return transaction(database, () => {
        const previous = readCheckpoint(seriesKey);
        if ((previous?.observedAtMs ?? null) !== expectedAtMs) return { status: "concurrent_update" };
        const delta = diffUsage(previous, sample);
        if (!["baseline", "changed", "unchanged"].includes(delta.status)) return delta;
        if (delta.status === "unchanged") {
          advanceCheckpoint.run(observedAtMs, seriesKey);
          return delta;
        }
        write.run(seriesKey, observedAtMs, JSON.stringify(usage));
        if (delta.status === "changed") {
          insert.run(seriesKey, delta.fromMs, delta.throughMs, JSON.stringify({ counters: delta.counters, groups: delta.groups }));
          if (advance.run().changes !== 1) fail("remote_usage_revision_invalid");
        }
        return delta;
      });
    },
  });
}
