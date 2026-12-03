import { createHash } from "node:crypto";
import { SSH_QUOTA_RESET_TOLERANCE_MS } from "@app-usagemonitor/quota-analysis";

export const SSH_ROLLOUT_SOURCE_PREFIX = "codex-ssh-rollout:";
const HEX = /^[a-f0-9]{64}$/u;
const WEEK_MS = 7 * 86_400_000;

export function sshRegistrationKey(alias) {
  return createHash("sha256").update("codex-ssh-registration/v1\0").update(alias).digest();
}

// Each owner declaration covers a single physical generation and a bounded,
// already observed weekly cycle. It never supplies an account by itself.
export function readSshQuotaBindings(raw, aliases) {
  if (raw === undefined || raw === "") return [];
  if (typeof raw !== "string" || raw.length > 16_384) return null;
  let rows;
  try { rows = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(rows) || rows.length > 32) return null;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)
        || Object.keys(row).sort().join() !== "accountScopeToken,alias,fromMs,planType,resetAtMs,sourceKey,throughMs"
        || !aliases.includes(row.alias) || ![row.accountScopeToken, row.sourceKey].every(key => typeof key === "string" && HEX.test(key))
        || !["pro", "prolite", "plus"].includes(row.planType)
        || ![row.fromMs, row.throughMs, row.resetAtMs].every(at => Number.isSafeInteger(at) && at >= 0)
        || row.fromMs < row.resetAtMs - WEEK_MS || row.fromMs >= row.throughMs || row.throughMs > row.resetAtMs) return null;
  }
  return rows;
}

const SAMPLE_GAP = 10 * 60_000;
const MAX_TRAJECTORY_READINGS = 100_000;
const sameReset = (a, b) => Math.abs(a - b) <= SSH_QUOTA_RESET_TOLERANCE_MS;

function upperBound(list, time, field) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (list[mid][field] <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Split a returning plan/reset into a new period even if no remote receipt
// arrived during the intervening switch. Anchor jitter to one schedule.
function localQuotaPeriods(history) {
  const local = history.filter(row => row.limitId === "codex").toSorted((a, b) => a.atMs - b.atMs);
  let anchor = null, period = 0;
  return local.map(row => {
    if (!anchor || row.accountKey !== anchor.accountKey || row.planType !== anchor.planType
        || !sameReset(row.resetAtMs, anchor.resetAtMs)) {
      anchor = row;
      period++;
    }
    return { ...row, period };
  });
}

// At an exact sample time, use that sample as the upper endpoint, including
// the final sample of the history. No window extends beyond collected data.
function bracketIndex(local, atMs) {
  if (!local.length || atMs < local[0].atMs || atMs > local.at(-1).atMs) return -1;
  return Math.max(0, upperBound(local, atMs - 1, "atMs") - 1);
}

function matchRise(run, previous, row, local, index) {
  if (run.confirmed || !previous || row.used <= previous.used || row.at <= previous.at
      || row.at - previous.at > SAMPLE_GAP) return;
  for (let i = previous.index; i <= index && i + 1 < local.length; i++) {
    const left = local[i], right = local[i + 1];
    if (left.atMs >= row.at || right.atMs <= previous.at
        || right.atMs <= left.atMs || right.atMs - left.atMs > SAMPLE_GAP
        || left.period !== run.period || right.period !== run.period
        || left.planType !== run.plan || right.planType !== run.plan
        || !sameReset(run.reset, left.resetAtMs) || !sameReset(run.reset, right.resetAtMs)
        || left.usedPercent !== previous.used || right.usedPercent !== row.used) continue;
    const step = previous.used + ":" + row.used;
    if (!run.first) run.first = { step, index: i };
    else if (step !== run.first.step && i !== run.first.index) run.confirmed = true;
    return;
  }
}

function inferredSshRuns(database, local, token) {
  const runs = new Map();
  if (local.length < 3 || !database.prepare("SELECT 1 FROM pragma_table_info('ssh_quota_receipt') WHERE name='used_percent'").get()) return runs;
  const readings = database.prepare(`SELECT DISTINCT hex(o.registration_key) AS host, q.source_id AS source,
      q.observed_at_ms AS at, q.plan_type AS plan, q.reset_at_ms AS reset, q.used_percent AS used
    FROM ssh_response_turn t JOIN usage_event u USING(source_id,source_offset)
    JOIN source s ON s.id=t.source_id AND t.source_offset<=s.scanned_bytes
    JOIN ssh_source_origin o ON o.source_id=s.id
    JOIN ssh_quota_receipt q ON q.source_id=t.source_id AND q.turn_key=t.turn_key
      AND q.observed_at_ms BETWEEN u.observed_at_ms-120000 AND u.observed_at_ms+120000
    WHERE q.source_offset<=s.scanned_bytes AND o.registration_key IS NOT NULL AND s.presence='present'
      AND q.used_percent BETWEEN 0 AND 100 AND q.observed_at_ms BETWEEN ? AND ?
      AND NOT EXISTS(SELECT 1 FROM source_diagnostic d WHERE d.source_id=s.id AND d.count>0
        AND d.code IN ('sshMalformedUsageRecords','sshLegacyOverlapHeld'))
    ORDER BY host,at,source LIMIT ?`);
  let previous = null, run = null;
  const finish = () => {
    if (!run?.confirmed) return;
    for (const id of run.sources) {
      const list = runs.get(id) ?? [];
      list.push(run);
      runs.set(id, list);
    }
  };
  let count = 0;
  for (const row of readings.iterate(local[0].atMs, local.at(-1).atMs, MAX_TRAJECTORY_READINGS + 1)) {
    if (++count > MAX_TRAJECTORY_READINGS) return new Map();
    const i = bracketIndex(local, row.at);
    const left = local[i], right = local[i + 1];
    const incompatible = !right || !left.accountKey || left.scopeToken !== token || left.period !== right.period
      || left.planType !== row.plan || right.planType !== row.plan || row.at >= row.reset
      || !sameReset(left.resetAtMs, row.reset) || !sameReset(right.resetAtMs, row.reset)
      || (right.atMs - left.atMs <= SAMPLE_GAP && left.usedPercent === right.usedPercent
        && Math.abs(row.used - left.usedPercent) > 1);
    if (incompatible || run?.host !== row.host || run.period !== left.period
        || run.plan !== row.plan || !sameReset(run.reset, row.reset)) {
      finish();
      run = null;
      previous = null;
    }
    if (incompatible) continue;
    run ??= { host: row.host, period: left.period, plan: row.plan, reset: left.resetAtMs,
      from: row.at, through: row.at, sources: new Set(), confirmed: false };
    matchRise(run, previous, row, local, i);
    if ((row.at - left.atMs <= 120_000 && row.used === left.usedPercent)
        || (right.atMs - row.at <= 120_000 && row.used === right.usedPercent)
        || (right.atMs - left.atMs <= SAMPLE_GAP && row.used === left.usedPercent && row.used === right.usedPercent)) {
      run.sources.add(row.source);
    }
    run.through = row.at;
    previous = { at: row.at, used: row.used, index: i };
  }
  finish();
  return runs;
}

export function createSshQuotaAdmission(database, { bindings, history, accountScopeToken } = {}) {
  if (!history?.length || !accountScopeToken
      || !database.prepare("SELECT 1 FROM sqlite_schema WHERE name='ssh_response_turn'").get()) return () => null;
  const source = database.prepare(`SELECT s.id FROM source s JOIN ssh_source_origin o ON o.source_id=s.id
    WHERE s.source_local=? AND o.registration_key=? AND s.presence='present'
    AND NOT EXISTS(SELECT 1 FROM source_diagnostic d WHERE d.source_id=s.id AND d.count>0
      AND d.code IN ('sshMalformedUsageRecords','sshLegacyOverlapHeld'))`);
  const admitted = new Map();
  for (const binding of bindings ?? []) {
    if (binding.accountScopeToken !== accountScopeToken) continue;
    const confirmed = history.filter(row => row.scopeToken === accountScopeToken
      && row.planType === binding.planType && row.limitId === "codex" && row.resetAtMs === binding.resetAtMs);
    const lower = confirmed.filter(row => row.atMs <= binding.fromMs).at(-1);
    const upper = confirmed.find(row => row.atMs >= binding.throughMs);
    if (!lower || !upper || lower.accountKey !== upper.accountKey) continue;
    if (history.some(row => lower.atMs <= row.atMs && row.atMs <= upper.atMs
        && (row.accountKey !== lower.accountKey || row.planType !== binding.planType
          || row.resetAtMs !== binding.resetAtMs))) continue;
    const match = source.get(Buffer.from(binding.sourceKey, "hex"), sshRegistrationKey(binding.alias));
    if (!match) continue;
    const existing = admitted.get(match.id) ?? [];
    existing.push(binding);
    admitted.set(match.id, existing);
  }
  const local = localQuotaPeriods(history);
  const inferred = inferredSshRuns(database, local, accountScopeToken);
  if (!admitted.size && !inferred.size) return () => null;
  const evidence = database.prepare(`SELECT q.plan_type AS planType, min(q.reset_at_ms) AS low,
      max(q.reset_at_ms) AS high, min(q.observed_at_ms) AS firstAt, max(q.observed_at_ms) AS lastAt
    FROM ssh_response_turn t JOIN ssh_quota_receipt q ON q.source_id=t.source_id AND q.turn_key=t.turn_key
    JOIN source s ON s.id=q.source_id AND q.source_offset<=s.scanned_bytes
    WHERE t.source_id=? AND t.source_offset=? AND t.source_offset<=s.scanned_bytes
      AND q.observed_at_ms BETWEEN ? AND ? GROUP BY q.plan_type LIMIT 2`);
  const admit = (sourceId, offset, atMs) => {
    const scoped = admitted.get(sourceId)?.filter(row => row.fromMs <= atMs && atMs < row.throughMs);
    const runs = inferred.get(sourceId);
    if (!scoped?.length && !runs) return null;
    const receipts = evidence.all(sourceId, offset, atMs - 120_000, atMs + 120_000);
    if (receipts.length !== 1) return null;
    const { planType, low, high, firstAt, lastAt } = receipts[0];
    if (scoped?.length && low === high && scoped.every(row => row.planType === planType && row.resetAtMs === low)) {
      return { planType, resetAtMs: low };
    }
    if (!runs || !sameReset(low, high)) return null;
    const run = runs[upperBound(runs, firstAt - 1, "through")];
    if (!run || run.from > firstAt || run.through < lastAt || run.plan !== planType) return null;
    const index = bracketIndex(local, atMs);
    const before = local[index], after = local[index + 1];
    if (!before || !after || before.period !== run.period || after.period !== run.period
        || before.planType !== planType || after.planType !== planType || atMs >= low
        || ![before.resetAtMs, after.resetAtMs].every(reset =>
          sameReset(reset, run.reset) && sameReset(reset, low) && sameReset(reset, high))) return null;
    return { planType, resetAtMs: before.resetAtMs, method: "trajectory" };
  };
  return Object.assign(admit, { hasCandidates: true });
}

export function sshRolloutThreadKey(threadId) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
  return createHash("sha256").update("codex-ssh-thread/v1\0")
    .update(uuid.test(threadId) ? threadId.toLowerCase() : threadId).digest("hex");
}
