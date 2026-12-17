import { createHash } from "node:crypto";
import { createLocalRefreshTimer } from "./local-refresh-timing.js";
import { localPriceManifest as APP_PRICE_REGISTRY_MANIFEST } from "./local-api-billing.js";
import { APP_INTRADAY_PRICE_CHANGE_TIMES_MS } from "@app-usagemonitor/accounting";
import {
  createWorkUsageProjectResolver,
  createCodexWorkUsageProjectResolver,
  readCodexLocalProjectMemberships,
  readCodexSideChatParents,
  readCodexLocalThreadUsageRelations,
} from "./platform/index.js";
import { createWorkUsageAccumulator, workUsageError } from "./reporting/index.js";
import { declaredSpeedModeAt } from "./codex-speed-baseline.js";
import { usageProjection } from "./local-companion-usage-model.js";
import {
  committedPredicate,
  rollupBasisCurrent,
  rollupKeyExpressions,
  storedContextStarts,
} from "./local-index-rollup.js";
import { hasLocalIndexResponseWork, localIndexSshSourceExpression, readCommitSeq } from "./local-index-store.js";
import { readWorkProjectionStatuses } from "./local-index-work-projection-backfill.js";
import { defaultLocalUnifiedIndexSecretPath, localDigest, readExistingDeviceSalt } from "./local-device-salt.js";
import { createAccountingPricer } from "./accounting-pricing.js";

// The work breakdown over the local index store.
//
// Per-fact inputs (working directory, session, model, tokens, provenance) are
// stored with each usage fact, so accounting reads them from the store.
// Review-family attribution separately verifies bounded session headers.
// Committed facts preserve per-event speed tiers. The v11 day rollup keeps a
// tier in its key; this reader uses it for exact whole UTC days and stays on
// raw events for partial days, cleared last instants or a pending projection.

const MAX_WORK_CELLS = 50_000;
const WORK_RESOLVE_CONCURRENCY = 12;
const WORK_SOURCE_PATH_BATCH_SIZE = 256;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;


/** Which token columns a rollup row reports as unknown, from its shape. */
function componentsOf(row) {
  const shape = Number(row.shape);
  const value = (bit, sum) => ((shape >> bit) & 1) === 1 ? null : Number(sum);
  return {
    input_uncached_tokens: value(0, row.in_uncached),
    input_cache_read_tokens: value(1, row.in_cache_read),
    input_cache_write_tokens: value(2, row.in_cache_write),
    output_text_tokens: value(3, row.out_text),
    output_reasoning_tokens: value(4, row.out_reasoning),
    output_combined_tokens: value(5, row.out_combined),
  };
}

function periodsFor(nowMs, intervals) {
  return intervals ?? [
    { id: "24h", fromMs: Math.max(0, nowMs - 86_400_000), toMs: nowMs },
    { id: "7d", fromMs: Math.max(0, nowMs - 7 * 86_400_000), toMs: nowMs },
    { id: "30d", fromMs: Math.max(0, nowMs - 30 * 86_400_000), toMs: nowMs },
    { id: "all", fromMs: 0, toMs: nowMs },
  ];
}

/**
 * Read the work-usage snapshots of every period and account scope.
 *
 * Returns what the shipping collector's `finish()` returns: `{ status, asOfMs,
 * periods }`, each period with its scopes and one snapshot per scope.
 */
export async function readLocalIndexWorkUsage({
  database,
  indexFile = null,
  codexHome,
  secretFile = null,
  nowMs = Date.now(),
  signal = null,
  intervals = null,
  maximumCells = MAX_WORK_CELLS,
  pricer = createAccountingPricer(),
  resolveProject = null,
  declaredSpeedBaselines = [],
  onTiming = null, monotonicClock = undefined,
} = {}) {
  const timing = createLocalRefreshTimer({ onTiming, clock: monotonicClock });
  if (!Number.isSafeInteger(maximumCells) || maximumCells < 1 || maximumCells > MAX_WORK_CELLS) {
    const error = new Error("work_usage_capacity_exceeded");
    error.code = "work_usage_capacity_exceeded";
    throw error;
  }
  const periods = periodsFor(nowMs, intervals);
  const scopeRows = database.prepare(
    "SELECT id, status, scope_local, reason, plan_type FROM account_scope ORDER BY id LIMIT 25001",
  ).all();
  if (scopeRows.length > 25_000) {
    const error = new Error("work_usage_capacity_exceeded");
    error.code = "work_usage_capacity_exceeded";
    throw error;
  }

  // Project resolution, once per distinct working directory.
  let deviceSalt = null;
  let metadataAvailable = true;
  let resolver = resolveProject;
  const memberships = await timing.measure("work_memberships",()=>readCodexLocalProjectMemberships(codexHome, { signal }));
  const windowFrom = Math.min(...periods.map(p => p.fromMs)), windowTo = Math.max(...periods.map(p => p.toMs));
  const hasResponseWork = hasLocalIndexResponseWork(database);
  const context = hasResponseWork ? `WITH context AS MATERIALIZED (
    SELECT w.event_key, w.observed_at_ms, MIN(w.session_id) AS session_id,
      CASE WHEN COUNT(DISTINCT w.work_directory_id)=1 THEN MIN(w.work_directory_id) END AS directory_id
    FROM response_work_context w WHERE w.observed_at_ms>=?1 AND w.observed_at_ms<?2
      AND ${committedPredicate("w")}
    GROUP BY w.event_key, w.observed_at_ms HAVING COUNT(DISTINCT w.session_id)=1
  )` : "";
  const contextJoin = hasResponseWork
    ? "LEFT JOIN context w ON w.event_key=u.event_key AND w.observed_at_ms=u.observed_at_ms AND w.session_id<>u.session_id" : "";
  const sessionId = hasResponseWork ? "COALESCE(w.session_id, u.session_id)" : "u.session_id";
  const directoryId = hasResponseWork
    ? "CASE WHEN w.session_id IS NULL THEN u.work_directory_id ELSE w.directory_id END"
    : "u.work_directory_id";
  const sessionRows = database.prepare(`${context} SELECT s.id, s.session_local, s.session_uuid,
    CASE WHEN MIN(u.account_scope_id)=MAX(u.account_scope_id) THEN MIN(u.account_scope_id) END AS scope_id
    FROM usage_event u ${contextJoin} JOIN session s ON s.id=${sessionId}
    WHERE u.observed_at_ms>=?1 AND u.observed_at_ms<?2 AND ${committedPredicate("u")}
    GROUP BY s.id LIMIT 25001`).all(windowFrom, windowTo);
  if (sessionRows.length > 25_000) throw workUsageError("work_usage_capacity_exceeded");
  const sessions = new Map(sessionRows.map(row => [Number(row.id), { local: row.session_local,
    uuid: UUID.test(row.session_uuid ?? "") ? row.session_uuid.toLowerCase() : null }]));
  const threadIds = [...new Set([...sessions.values()].map(session => session.uuid).filter(Boolean))];
  // An index scope is a partition boundary only. Sidechat owner equality
  // is separately required in Codex, even in the unattributed partition.
  const scopeByThread = new Map();
  for (const row of sessionRows) {
    const uuid = sessions.get(Number(row.id)).uuid;
    if (!uuid) continue;
    const scope = row.scope_id;
    scopeByThread.set(uuid, scopeByThread.has(uuid) && scopeByThread.get(uuid) !== scope ? null : scope);
  }
  const threadPositions = new Map(threadIds.map((id, index) => [id, index]));
  // Batch only the requested sessions, retaining at most 33 distinct paths
  // per session (the ancestry reader refuses more than 32). Verified parents
  // outside this set keep their lazy lookup; unrelated history is not retained.
  const sourcePathQuery = database.prepare(`SELECT DISTINCT src.path FROM source src
    JOIN session s ON s.id=src.session_id WHERE s.session_uuid=? COLLATE NOCASE
      AND src.quarantine_code IS NULL AND src.scanned_bytes>0 LIMIT 33`);
  let prefetchedPaths = new Map();
  const sourcePaths = uuid => timing.measureSync("origin_path_query", () => {
    signal?.throwIfAborted();
    if (!prefetchedPaths.has(uuid)) {
      const index = threadPositions.get(uuid);
      if (index === undefined) return sourcePathQuery.all(uuid).map(row => row.path);
      const batch = threadIds.slice(index, index + WORK_SOURCE_PATH_BATCH_SIZE);
      const paths = new Map(batch.map(id => [id, []]));
      const query = database.prepare(`SELECT s.session_uuid, src.path FROM source src
        JOIN session s ON s.id=src.session_id
        WHERE s.session_uuid COLLATE NOCASE IN (${batch.map(() => "?").join(",")})
          AND src.quarantine_code IS NULL AND src.scanned_bytes>0 ORDER BY src.id`);
      let remaining = batch.length;
      for (const row of query.iterate(...batch)) {
        signal?.throwIfAborted();
        const selected = paths.get(row.session_uuid.toLowerCase());
        if (selected.length < 33 && !selected.includes(row.path)) {
          selected.push(row.path);
          if (selected.length === 33 && --remaining === 0) break;
        }
      }
      prefetchedPaths = paths;
    }
    const paths = prefetchedPaths.get(uuid);
    prefetchedPaths.delete(uuid);
    return paths;
  }, { aggregate: true });
  const threadRelations = await timing.measure("work_origins",()=>readCodexLocalThreadUsageRelations(codexHome,
    threadIds, {
      signal, sourcePaths, knownThreadIds: new Set(memberships.threads.keys()), includeProjectAncestry: true,
      diagnosticTimer: timing,
    }));
  const forks = new Map();
  for (const [uuid, relation] of threadRelations) {
    if (relation.root === uuid && relation.rootFork && !memberships.blocked?.has(uuid)
        && !memberships.blocked?.has(relation.rootFork)) forks.set(uuid, relation.rootFork);
  }
  const sideChats = await readCodexSideChatParents(codexHome, forks, { signal });
  timing.flush();
  metadataAvailable = memberships.status === "available" && sideChats !== null;
  try {
    deviceSalt = await readExistingDeviceSalt(
      secretFile ?? defaultLocalUnifiedIndexSecretPath(indexFile),
    );
    if (resolver === null) {
      resolver = createWorkUsageProjectResolver({
        digest: (kind, value) => localDigest(deviceSalt, `work-usage-${kind}`, value).toString("hex"),
      });
    }
  } catch (error) {
    if (error?.code === "work_usage_capacity_exceeded" || signal?.aborted) throw error;
    metadataAvailable = false;
    resolver = async () => null;
  }
  const projects = {};
  const worktrees = {};
  const projectByDirectory = new Map([[0, null]]);
  // The v11 work rollup is built by a bounded backfill and may be pending
  // after migration. Directory discovery must not silently become empty while
  // that runs, so use committed facts until the projection is ready.
  const workProjectionReady = readWorkProjectionStatuses(database).work_rollup?.status === "ready"
    && rollupBasisCurrent(database);
  const directoriesUsed = new Set((workProjectionReady
    ? database.prepare("SELECT DISTINCT work_directory_id AS id FROM work_rollup WHERE events > 0")
    : database.prepare(`SELECT DISTINCT u.work_directory_id AS id FROM usage_event u
        WHERE u.work_directory_id IS NOT NULL AND ${committedPredicate("u")}`)
  ).all().map((row) => Number(row.id)));
  if (hasResponseWork) {
    for (const row of database.prepare(`${context} SELECT DISTINCT w.directory_id AS id
      FROM context w WHERE w.directory_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM usage_event u WHERE u.event_key=w.event_key AND u.observed_at_ms=w.observed_at_ms
          AND w.session_id<>u.session_id
          AND ${committedPredicate("u")}
      )`).iterate(windowFrom, windowTo)) directoriesUsed.add(Number(row.id));
  }
  // Each distinct directory may cost a Git process, so they run side by side,
  // bounded. Results are applied in id order, so the output does not depend on
  // which finished first.
  const toResolve = database.prepare("SELECT id, path FROM work_directory ORDER BY id").all()
    .filter((row) => directoriesUsed.has(Number(row.id)));
  const resolved = new Array(toResolve.length);
  let nextIndex = 0;
  let fatal = null;
  await timing.measure("work_projects",()=>Promise.all(Array.from({ length: Math.min(WORK_RESOLVE_CONCURRENCY, toResolve.length) }, async () => {
    for (;;) {
      if (fatal !== null) return;
      const index = nextIndex;
      nextIndex += 1;
      if (index >= toResolve.length) return;
      try {
        signal?.throwIfAborted();
        resolved[index] = { project: await resolver(toResolve[index].path) ?? null, failed: false };
      } catch (error) {
        if (error?.code === "work_usage_capacity_exceeded" || signal?.aborted) {
          fatal = error;
          return;
        }
        resolved[index] = { project: null, failed: true };
      }
    }
  })));
  if (fatal !== null) throw fatal;
  toResolve.forEach((row, index) => {
    const { project, failed } = resolved[index];
    if (failed) metadataAvailable = false;
    projectByDirectory.set(Number(row.id), project);
    if (project?.worktree) worktrees[project.worktree] = { name: project.worktreeName };
  });

  const resolveOwnership = createCodexWorkUsageProjectResolver({ memberships, relations: threadRelations,
    sideChats, scopeByThread,
    digest: (kind, value) => localDigest(deviceSalt, `work-usage-${kind}`, value).toString("hex"),
  });
  const ownership = new Map();
  function projectFor(uuid, directoryId) {
    const key = JSON.stringify([uuid, directoryId]);
    if (ownership.has(key)) return ownership.get(key);
    if (ownership.size >= MAX_WORK_CELLS) throw workUsageError("work_usage_capacity_exceeded");
    const project = deviceSalt ? resolveOwnership(uuid, projectByDirectory.get(directoryId)) : null;
    if (project?.project) {
      const previous = projects[project.project];
      if (!previous || project.method === "codex_project" || project.method === "codex_projectless")
        projects[project.project] = { name: project.projectName, method: project.method };
    }
    ownership.set(key, project);
    return project;
  }

  const commitSeq = readCommitSeq(database);
  const gap = database.prepare(`
    SELECT 1 AS present FROM integrity_gap
    WHERE repair_status IN ('open', 'queued')
      AND (event_lower_ms IS NULL OR event_upper_ms IS NULL
        OR (event_upper_ms > ? AND event_lower_ms < ?))
    LIMIT 1`).get(windowFrom, windowTo);
  const generation = Object.freeze({
    status: "complete",
    id: commitSeq,
    commitSeq,
    usageProvenanceComplete: gap === undefined,
  });
  const core = createWorkUsageCollectorCore({
    generation,
    periods,
    scopeRows,
    maximumCells,
    signal,
    nowMs,
    codexHome,
    deviceSalt,
    threadRelations,
    sideChats,
    projects,
    worktrees,
    metadata: () => ({
      discoveryFingerprint: null,
      observationDigest: null,
      status: metadataAvailable ? "available" : "partial",
      metadataAvailable,
      inspectedSources: Number(database.prepare(
        "SELECT COUNT(*) AS n FROM source WHERE quarantine_code IS NULL",
      ).get().n),
      indexedSources: Number(database.prepare(
        "SELECT COUNT(*) AS n FROM source WHERE quarantine_code IS NULL",
      ).get().n),
    }),
  });

  const tiers = new Map(database.prepare("SELECT id, codex_speed_mode, api_service_tier FROM tier_semantics").all().map(row => [Number(row.id), { codexSpeedMode: row.codex_speed_mode, apiServiceTier: row.api_service_tier }]));
  const models = new Map(database.prepare("SELECT id, model_id FROM model").all()
    .map((row) => [Number(row.id), row.model_id]));
  const sshSessions = new Set(database.prepare(`SELECT DISTINCT session_id FROM source s
    WHERE ${localIndexSshSourceExpression(database)} AND session_id IS NOT NULL`)
    .all().map(row => Number(row.session_id)));
  const priceOf = (record, sessionId) => {
    const declaredSpeed = sshSessions.has(sessionId) ? "unknown"
      : declaredSpeedModeAt(declaredSpeedBaselines, Date.parse(record.observedAt)) ?? "unknown";
    const priced = usageProjection(record, declaredSpeed, pricer)?.speedPriced;
    return { amount: ["fully_priced", "partially_priced"].includes(priced?.coverageStatus) ? priced.totalUsd : null, status: priced?.coverageStatus ?? "unpriced" };
  };
  const allNull = (components) => Object.values(components).every((value) => value === null);

  // Aggregate facts with their tier and context band retained. A full UTC day
  // is read from the v11 work rollup only when it lies inside one cut interval
  // and every row has an exact last instant. Partial days, cleared last_at_ms,
  // a stale context basis and a pending projection use raw committed events.
  const lowest = Math.min(...periods.map(period => period.fromMs));
  const highest = Math.max(...periods.map(period => period.toMs));
  const dayMs = 86_400_000;
  const starts = storedContextStarts(database);
  const key = rollupKeyExpressions("u");
  const cuts = new Set([lowest, highest]);
  for (const period of periods) { cuts.add(period.fromMs); cuts.add(period.toMs); }
  for (const at of APP_INTRADAY_PRICE_CHANGE_TIMES_MS) {
    if (at > lowest && at < highest) cuts.add(at);
  }
  for (const baseline of declaredSpeedBaselines) {
    for (const value of [baseline.firstSeenAt, baseline.lastSeenAt]) {
      const at = Date.parse(value);
      if (at > lowest && at < highest) { cuts.add(at); cuts.add(Math.min(at + 1, highest)); }
    }
  }
  const bounds = database.prepare(`SELECT MIN(u.observed_at_ms) AS first_at, MAX(u.observed_at_ms) AS last_at
    FROM usage_event u WHERE u.observed_at_ms >= ? AND u.observed_at_ms < ? AND ${committedPredicate("u")}`).get(lowest, highest);
  if (bounds.first_at === null) return timing.measure("work_finalize",()=>core.finish());
  const first = Math.max(lowest, Number(bounds.first_at));
  const last = Math.min(highest, Number(bounds.last_at) + 1);
  cuts.add(first); cuts.add(last);
  for (let at = (Math.floor(first / dayMs) + 1) * dayMs; at < last; at += dayMs) cuts.add(at);
  const ordered = [...cuts].filter(at => at >= first && at <= last).sort((a, b) => a - b);
  const grouped = database.prepare(`${context} SELECT ${sessionId} AS session_id,
    u.session_id AS pricing_session_id, COALESCE(${directoryId}, 0) AS directory_id,
    u.model_id, u.account_scope_id, u.tier_id, ${key.shape} AS shape, ${key.ctx_class} AS ctx_class,
    ((u.flags & 1) | ((u.flags & 4) >> 1) | ((u.flags & 8) >> 1)) AS prov,
    COUNT(*) AS events, MIN(u.observed_at_ms) AS first_at, MAX(u.observed_at_ms) AS last_at,
    SUM(u.tokens_in_uncached) AS in_uncached, SUM(u.tokens_in_cache_read) AS in_cache_read,
    SUM(u.tokens_in_cache_write) AS in_cache_write, SUM(u.tokens_out_text) AS out_text,
    SUM(u.tokens_out_reasoning) AS out_reasoning, SUM(u.tokens_out_combined) AS out_combined
    FROM usage_event u ${contextJoin} WHERE u.observed_at_ms >= ?1 AND u.observed_at_ms < ?2
      AND ${committedPredicate("u")}
    GROUP BY 1, 2, 3, u.model_id, u.account_scope_id, u.tier_id, shape, ctx_class, prov`);
  const hasContextForDay = hasResponseWork ? database.prepare(`SELECT 1 FROM response_work_context w
    WHERE w.observed_at_ms>=? AND w.observed_at_ms<? AND ${committedPredicate("w")} LIMIT 1`) : null;
  const workDayRows = workProjectionReady
    ? database.prepare(`SELECT day_ms, session_id, work_directory_id AS directory_id,
        model_id, account_scope_id, tier_id, shape, ctx_class, prov, events,
        last_at_ms, in_uncached, in_cache_read, in_cache_write,
        out_text, out_reasoning, out_combined
        FROM work_rollup WHERE day_ms = ? AND events > 0`)
    : null;

  function addAggregate(row, { firstAt, lastAt, directoryId }) {
    const components = componentsOf(row);
    const prov = Number(row.prov);
    const statusOnly = (prov & 4) !== 0 && allNull(components);
    const modelId = models.get(Number(row.model_id));
    const session = sessions.get(Number(row.session_id));
    if (session === undefined) return;
    const classIndex = Number(row.ctx_class);
    core.add({
      observedAtMs: firstAt, lastAtMs: lastAt,
      accountScopeId: Number(row.account_scope_id), sessionLocal: session.local, sessionUuid: session.uuid,
      modelId, components, statusOnly,
      // Use the effective work session after exact local-copy reconciliation.
      // The pricing session remains independent of display attribution.
      project: sshSessions.has(Number(row.session_id))
        ? { project: "ssh-remote" } : projectFor(session.uuid, directoryId),
      cacheWriteAssumedZero: (prov & 2) !== 0, partial: (prov & 1) !== 0,
      price: statusOnly ? { amount: null, status: "unpriced" } : priceOf({
        observedAt: new Date(firstAt).toISOString(), model: modelId,
        totalInputContextTokens: classIndex < 0 ? null : classIndex === 0 ? 0 : starts[classIndex - 1],
        components, tierSemantics: tiers.get(Number(row.tier_id)) ?? {}, surfaceClassification: {}, accountScope: {},
      }, Number(row.pricing_session_id ?? row.session_id)),
      weight: Number(row.events),
    });
  }

  for (let interval = 0; interval + 1 < ordered.length; interval += 1) {
    const finishAggregate = timing.start("work_aggregate");
    signal?.throwIfAborted();
    const intervalStart = ordered[interval];
    const intervalEnd = ordered[interval + 1];
    let handledByRollup = false;
    if (workDayRows !== null
        && intervalStart % dayMs === 0 && intervalEnd - intervalStart === dayMs
        && hasContextForDay?.get(intervalStart, intervalEnd) === undefined) {
      const rows = workDayRows.all(intervalStart);
      if (rows.length > 0 && rows.every(row => row.last_at_ms !== null)) {
        for (const row of rows) {
          addAggregate(row, {
            firstAt: intervalStart,
            lastAt: Number(row.last_at_ms),
            directoryId: Number(row.directory_id),
          });
        }
        handledByRollup = true;
      }
    }
    if (!handledByRollup) {
      for (const row of grouped.iterate(intervalStart, intervalEnd)) {
        addAggregate(row, {
          firstAt: Number(row.first_at),
          lastAt: Number(row.last_at),
          directoryId: Number(row.directory_id),
        });
      }
    }
    finishAggregate();
    await new Promise(resolve => setImmediate(resolve));
  }
  return timing.measure("work_finalize",()=>core.finish());
}

function scopeKey(row) {
  return `scope-${createHash("sha256")
    .update(
      JSON.stringify([
        row.status,
        row.scope_local ? Buffer.from(row.scope_local).toString("hex") : null,
        row.reason,
        row.plan_type,
      ]),
    )
    .digest("hex")}`;
}

/**
 * The accumulation and snapshot assembly shared by every source of work-usage
 * facts. A source resolves each fact's project and provenance and feeds
 * `add`; `finish` builds the per-period, per-scope snapshots.
 *
 * `add` takes one neutral fact (or one rollup row with `weight` equal facts
 * whose quantities are already summed): the project (`{project, projectName,
 * worktree, worktreeName, method}` or null), whether it is a status update,
 * its provenance, its summed components and its price.
 */
export function createWorkUsageCollectorCore({
  generation,
  periods,
  scopeRows,
  maximumCells = MAX_WORK_CELLS,
  signal = null,
  nowMs,
  codexHome,
  deviceSalt = null,
  threadRelations = null,
  sideChats = null,
  projects = {},
  worktrees = {},
  metadata = () => ({
    discoveryFingerprint: null,
    observationDigest: null,
    status: "available",
    inspectedSources: 0,
    indexedSources: 0,
  }),
}) {
  const scopeStates = new Map(
    scopeRows.map((row) => [
      row.id,
      {
        id: scopeKey(row),
        status: row.status,
        threadLookup: {},
        threads: {},
        periods: new Map(),
      },
    ]),
  );
  let threadCount = 0;
  const cellKeys = new Set();
  function add(fact) {
    signal?.throwIfAborted();
    const at = fact.observedAtMs;
    const active = periods.filter((p) => at >= p.fromMs && at < p.toMs);
    if (active.length === 0) return;
    const state = scopeStates.get(fact.accountScopeId);
    if (!state) throw workUsageError("work_usage_scope_unavailable");
    const weight = fact.weight ?? 1;
    const thread = `t-${state.id.slice(-16)}-${Buffer.from(fact.sessionLocal).toString("hex")}`;
    const project = fact.project;
    if (!fact.statusOnly) {
      if (!state.threads[thread] && ++threadCount > 25_000)
        throw workUsageError("work_usage_capacity_exceeded");
      const uuid = UUID.test(fact.sessionUuid ?? "")
        ? fact.sessionUuid.toLowerCase()
        : null;
      if (uuid) state.threadLookup[uuid] = thread;
      state.threads[thread] = { uuid, ...(sideChats?.has(uuid) ? { sideChat: true } : {}) };
    }
    for (const period of active) {
      let bucket = state.periods.get(period.id);
      if (!bucket) {
        bucket = {
          accumulator: createWorkUsageAccumulator({ maximumCells }),
          models: new Set(),
          events: 0,
          excludedAllowanceUpdates: 0,
        };
        state.periods.set(period.id, bucket);
      }
      bucket.events += weight;
      if (fact.statusOnly) {
        bucket.excludedAllowanceUpdates += weight;
        continue;
      }
      const key = JSON.stringify([
        state.id,
        period.id,
        thread,
        project?.project,
        project?.worktree,
        fact.modelId,
      ]);
      if (!cellKeys.has(key)) {
        if (cellKeys.size >= maximumCells)
          throw workUsageError("work_usage_capacity_exceeded");
        cellKeys.add(key);
      }
      bucket.accumulator.add({
        thread,
        project: project?.project,
        worktree: project?.worktree,
        model: fact.modelId,
        // A rolled-up row stands for facts across a day: its newest instant
        // is what the cell reports, not the day it is filed under.
        at: fact.lastAtMs ?? at,
        components: fact.components,
        cacheWriteAssumedZero: fact.cacheWriteAssumedZero,
        partial: fact.partial || !generation.usageProvenanceComplete,
        price: fact.price,
        weight,
      });
      bucket.models.add(fact.modelId);
      if (bucket.models.size > 1000)
        throw workUsageError("work_usage_capacity_exceeded");
    }
  }
  async function finish() {
    const ids = [
      ...new Set(
        [...scopeStates.values()].flatMap((state) =>
          Object.values(state.threads)
            .map((t) => t.uuid)
            .filter(Boolean),
        ),
      ),
    ];
    const relations = threadRelations ?? await readCodexLocalThreadUsageRelations(codexHome, ids, { signal });
    for (const state of scopeStates.values()) {
      const { threads, threadLookup, id: selectedScope } = state;
      const threadFamilies = {};
      const autoReviewThreads = [];
      for (const [id, record] of Object.entries(threads)) {
        const relation = relations.get(record.uuid);
        if (relation?.autoReview) autoReviewThreads.push(id);
        const root = relation?.root;
        if (!root || root === record.uuid) {
          threadFamilies[id] = id;
          continue;
        }
        if (!threadLookup[root] && !deviceSalt) {
          threadFamilies[id] = id;
          continue;
        }
        const family =
          threadLookup[root] ??
          (deviceSalt
            ? `t-${selectedScope.slice(-16)}-family-${localDigest(deviceSalt, "work-family", root).toString("hex")}`
            : id);
        threadFamilies[id] = family;
        if (!threads[family] && ++threadCount > 25_000)
          throw workUsageError("work_usage_capacity_exceeded");
        threads[family] ??= { uuid: root };
        threadLookup[root] ??= family;
        threadFamilies[family] = family;
      }
      for (const length of [8, 12, 16, 36, 100]) {
        const counts = new Map();
        for (const [id, record] of Object.entries(threads)) {
          const suffix = (record.uuid ?? id).slice(-length);
          counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
        }
        for (const [id, record] of Object.entries(threads)) {
          const suffix = (record.uuid ?? id).slice(-length);
          if (!record.shortId && counts.get(suffix) === 1)
            record.shortId = suffix;
        }
      }

      state.threadFamilies = threadFamilies;
      state.autoReviewThreads = autoReviewThreads;
    }
    // Separate clones and folders may share a basename. Disambiguate against
    // the whole snapshot so the label remains stable across pages and filters.
    for (const records of [projects, worktrees]) {
      const names = new Map();
      for (const record of Object.values(records))
        names.set(record.name, (names.get(record.name) ?? 0) + 1);
      for (const [id, record] of Object.entries(records))
        if (names.get(record.name) > 1) record.shortId = id.slice(-12);
    }

    const described = metadata();
    const common = {
      pricing: {
        basis: "event_time",
        fingerprint: createHash("sha256")
          .update(JSON.stringify(["speed-api-prices-v1", APP_PRICE_REGISTRY_MANIFEST]))
          .digest("hex"),
      },
      metadata: {
        method: "codex_explicit_project_membership",
        usageClassification: "verified-quota-status-v2",
        resolverVersion: "work-location-v6-codex-attachments",
        discoveryFingerprint: described.discoveryFingerprint,
        observationDigest: described.observationDigest,
        observedAt: Date.now(),
        status: described.status,
        inspectedSources: described.inspectedSources,
        indexedSources: described.indexedSources,
        retained: false,
      },
    };
    const output = { status: "available", asOfMs: nowMs, periods: {} };
    for (const period of periods) {
      const states = [...scopeStates.values()].filter((state) =>
        state.periods.has(period.id),
      );
      const scopes = states.map((state) => ({
        id: state.id,
        status: state.status,
        events: state.periods.get(period.id).events,
      }));
      const snapshots = {};
      for (const state of states) {
        const bucket = state.periods.get(period.id);
        const excludedAllowanceUpdates = bucket.excludedAllowanceUpdates;
        snapshots[state.id] = {
          status: "available",
          generation,
          scope: state.id,
          scopes,
          fromMs: period.fromMs,
          toMs: period.toMs,
          cells: bucket.accumulator.finish(),
          models: [...bucket.models].sort(),
          threadLookup: state.threadLookup,
          threadFamilies: state.threadFamilies,
          autoReviewThreads: state.autoReviewThreads,
          display: { projects, worktrees, threads: state.threads },
          pricing: common.pricing,
          metadata: { ...common.metadata, excludedAllowanceUpdates },
        };
      }
      // An empty interval still has a selectable, empty snapshot.
      if (states.length === 0)
        snapshots["scope-0"] = {
          status: "available",
          generation,
          scope: "scope-0",
          scopes,
          cells: [],
          models: [],
          threadLookup: {},
          threadFamilies: {},
          display: { projects: {}, worktrees: {}, threads: {} },
          pricing: common.pricing,
          metadata: { ...common.metadata, excludedAllowanceUpdates: 0 },
        };
      output.periods[period.id] = {
        fromMs: period.fromMs,
        toMs: period.toMs,
        scopes,
        snapshots,
      };
    }
    return output;
  }
  return { add, finish };
}
