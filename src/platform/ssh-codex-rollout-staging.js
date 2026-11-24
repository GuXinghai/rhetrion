const APPLICATION_ID = 0x52535348;
const VERSION = 2;
const HEX = /^[a-f0-9]{64}$/u;

const fixedError = code => Object.assign(new Error(code), { code });
const identity = value => typeof value === "string" && HEX.test(value);
const evidenceFields = ["model", "tier", "effort", "billingSurface"];

function mergeEvidence(previous, incoming) {
  const identified = value => value !== null && value !== "unknown";
  const merged = Object.fromEntries(evidenceFields.map(key => {
    const existing = previous[key];
    const candidate = incoming[key];
    if (identified(existing) && identified(candidate) && existing !== candidate) {
      throw fixedError("ssh_rollout_stage_evidence_conflict");
    }
    return [key, identified(existing) ? existing : candidate];
  }));
  merged.weeklyQuota = previous.weeklyQuota ?? incoming.weeklyQuota ?? null;
  return merged;
}

function transaction(database, work) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function schema(database) {
  return [database.prepare("PRAGMA application_id").get().application_id,
    database.prepare("PRAGMA user_version").get().user_version];
}

/** A checkpoint and its projected responses commit together. The supplied
 * connection must belong to the caller's owner-only storage boundary.
 */
export function createSshCodexRolloutStaging(database, { initialize = false } = {}) {
  if (initialize) {
    transaction(database, () => {
      const [app, version] = schema(database);
      if (app !== 0 || version !== 0 || database.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
        throw fixedError("ssh_rollout_stage_not_empty");
      }
      database.exec(`
        CREATE TABLE checkpoint (
          host_key TEXT NOT NULL CHECK(length(host_key) = 64),
          source_key TEXT NOT NULL CHECK(length(source_key) = 64),
          revision INTEGER NOT NULL CHECK(revision >= 1),
          source_offset INTEGER NOT NULL CHECK(source_offset >= 0),
          source_stat TEXT NOT NULL CHECK(length(source_stat) <= 256),
          anchor TEXT NOT NULL CHECK(length(anchor) = 64),
          deferred INTEGER NOT NULL CHECK(deferred IN (0,1)),
          carry TEXT NOT NULL CHECK(length(carry) <= 512),
          PRIMARY KEY(host_key, source_key)
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE response (
          response_key TEXT PRIMARY KEY CHECK(length(response_key) = 64),
          thread_key TEXT NOT NULL CHECK(length(thread_key) = 64),
          observed_at_ms INTEGER NOT NULL CHECK(observed_at_ms >= 0),
          usage TEXT NOT NULL CHECK(length(usage) <= 256),
          evidence TEXT NOT NULL CHECK(length(evidence) <= 256)
        ) STRICT, WITHOUT ROWID;
        PRAGMA application_id=${APPLICATION_ID};
        PRAGMA user_version=${VERSION};`);
    });
  }
  const [app, version] = schema(database);
  if (app !== APPLICATION_ID || version !== VERSION) throw fixedError("ssh_rollout_stage_incompatible");
  const selectCheckpoint = database.prepare("SELECT * FROM checkpoint WHERE host_key=? AND source_key=?");
  const upsert = database.prepare(`INSERT INTO checkpoint VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(host_key,source_key) DO UPDATE SET revision=excluded.revision,
      source_offset=excluded.source_offset,source_stat=excluded.source_stat,
      anchor=excluded.anchor,deferred=excluded.deferred,carry=excluded.carry`);
  const select = database.prepare("SELECT thread_key,observed_at_ms,usage,evidence FROM response WHERE response_key=?");
  const insert = database.prepare("INSERT INTO response VALUES (?,?,?,?,?)");
  const correctEvidence = database.prepare("UPDATE response SET evidence=? WHERE response_key=?");

  function checkpoint(hostKey, sourceKey) {
    if (!identity(hostKey) || !identity(sourceKey)) throw fixedError("ssh_rollout_stage_source_invalid");
    const row = selectCheckpoint.get(hostKey, sourceKey);
    return row ? { revision: row.revision, offset: row.source_offset, previous: JSON.parse(row.source_stat),
      anchor: row.anchor, deferred: row.deferred === 1, carry: JSON.parse(row.carry) } : null;
  }

  return Object.freeze({
    checkpoint,
    commit(hostKey, sourceKey, expectedRevision, page) {
      if (page.status !== "page") throw fixedError("ssh_rollout_stage_page_invalid");
      return transaction(database, () => {
        const prior = checkpoint(hostKey, sourceKey);
        if ((prior?.revision ?? 0) !== expectedRevision) return { status: "stale", inserted: 0 };
        if (page.offset < (prior?.offset ?? 0)) throw fixedError("ssh_rollout_stage_offset_invalid");
        let inserted = 0;
        for (const row of page.rows) {
          const usage = JSON.stringify(row.tokens);
          const previous = select.get(row.responseKey);
          if (previous) {
            if (previous.thread_key !== row.threadKey || previous.observed_at_ms !== row.at || previous.usage !== usage) {
              throw fixedError("ssh_rollout_stage_response_conflict");
            }
            const corrected = JSON.stringify(mergeEvidence(JSON.parse(previous.evidence), row.evidence));
            if (corrected !== previous.evidence) correctEvidence.run(corrected, row.responseKey);
            continue;
          }
          insert.run(row.responseKey, row.threadKey, row.at, usage, JSON.stringify(row.evidence));
          inserted++;
        }
        upsert.run(hostKey, sourceKey, expectedRevision + 1, page.offset, JSON.stringify(page.stat),
          page.anchor, Number(page.deferred), JSON.stringify(page.carry));
        return { status: "committed", inserted };
      });
    },
  });
}
