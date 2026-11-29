import { createHash } from "node:crypto";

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

export function createSshQuotaAdmission(database, { bindings, history, accountScopeToken } = {}) {
  if (!bindings?.length || !history?.length || !accountScopeToken
      || !database.prepare("SELECT 1 FROM sqlite_schema WHERE name='ssh_response_turn'").get()) return () => null;
  const source = database.prepare(`SELECT s.id FROM source s JOIN ssh_source_origin o ON o.source_id=s.id
    WHERE s.source_local=? AND o.registration_key=? AND s.presence='present'
    AND NOT EXISTS(SELECT 1 FROM source_diagnostic d WHERE d.source_id=s.id AND d.count>0
      AND d.code IN ('sshMalformedUsageRecords','sshLegacyOverlapHeld'))`);
  const admitted = new Map();
  for (const binding of bindings) {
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
  if (admitted.size === 0) return () => null;
  const evidence = database.prepare(`SELECT DISTINCT q.plan_type AS planType,q.reset_at_ms AS resetAtMs
    FROM ssh_response_turn t JOIN ssh_quota_receipt q ON q.source_id=t.source_id AND q.turn_key=t.turn_key
    JOIN source s ON s.id=q.source_id AND q.source_offset<=s.scanned_bytes
    WHERE t.source_id=? AND t.source_offset=? AND q.observed_at_ms BETWEEN ? AND ? LIMIT 2`);
  return (sourceId, offset, atMs) => {
    const scoped = admitted.get(sourceId)?.filter(row => row.fromMs <= atMs && atMs < row.throughMs);
    if (!scoped?.length) return null;
    const receipts = evidence.all(sourceId, offset, atMs - 120_000, atMs + 120_000);
    if (receipts.length !== 1) return null;
    const [receipt] = receipts;
    return scoped.every(row => row.planType === receipt.planType && row.resetAtMs === receipt.resetAtMs) ? { ...receipt } : null;
  };
}

export function sshRolloutThreadKey(threadId) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
  return createHash("sha256").update("codex-ssh-thread/v1\0")
    .update(uuid.test(threadId) ? threadId.toLowerCase() : threadId).digest("hex");
}
