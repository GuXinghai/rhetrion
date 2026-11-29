import { canonicalComponents } from "./local-index-extract.js";
import { localDigest } from "./local-index-identity.js";
import { committedPredicate } from "./local-index-rollup.js";
import { sshRolloutThreadKey } from "./local-index-ssh-identity.js";
import { EVENT_FLAG_CACHE_WRITE_ASSUMED_ZERO, EVENT_FLAG_RESPONSE_USAGE } from "./local-index-store.js";

function signature(row) {
  const assumed = row.tokens.cache_write_input_tokens === null;
  const components = canonicalComponents({
    ...row.tokens, cache_write_input_tokens: row.tokens.cache_write_input_tokens ?? 0,
  });
  return [row.at, components.inputUncachedTokens, components.inputCacheReadTokens,
    components.inputCacheWriteTokens, row.tokens.output_tokens, components.outputReasoningTokens,
    Number(assumed)];
}

const same = (left, right) => left.every((value, i) => value === right[i]);

/** Compare closed SSH projections with committed local response facts. Call
 * inside the eventual publication transaction. An unmatched response still
 * requires a thread/legacy overlap and attribution decision before admission.
 */
export function createLocalIndexSshResponseOverlap(database, deviceSalt) {
  const localResponse = database.prepare(`
    SELECT observed_at_ms, tokens_in_uncached, tokens_in_cache_read, tokens_in_cache_write,
      tokens_out_combined, tokens_out_reasoning,
      (flags & ${EVENT_FLAG_CACHE_WRITE_ASSUMED_ZERO}) <> 0 AS assumed_cache_write
    FROM usage_event u
    WHERE event_key = ? AND (flags & ${EVENT_FLAG_RESPONSE_USAGE}) <> 0 AND ${committedPredicate("u")}
    LIMIT 1`);
  const localSessions = database.prepare("SELECT id, session_uuid FROM session WHERE session_uuid IS NOT NULL");
  const localLegacySession = database.prepare(
    "SELECT 1 FROM usage_event u WHERE u.session_id=? AND (flags & 24)=0 AND u.observed_at_ms>=? AND " + committedPredicate("u") + " LIMIT 1");

  // One classifier is created for each SSH polling pass, after local ingestion.
  // SSH sessions have no raw UUID and cannot change this lookup mid-pass.
  let knownThreads;
  return function classify(rows) {
    const seen = new Map();
    return rows.map(row => {
      const expected = signature(row);
      const prior = seen.get(row.responseKey);
      if (prior !== undefined) {
        return same(prior, expected) ? "duplicate_in_page" : "response_conflict";
      }
      seen.set(row.responseKey, expected);
      const key = localDigest(deviceSalt, "unified-index-response", row.responseKey);
      const found = localResponse.get(key);
      if (found === undefined) {
        if (knownThreads === undefined) {
          knownThreads = new Map();
          for (const { id, session_uuid: sessionUuid } of localSessions.iterate()) {
            knownThreads.set(sshRolloutThreadKey(sessionUuid), id);
          }
        }
        const localThreadId = knownThreads.get(row.threadKey);
        return localThreadId !== undefined && localLegacySession.get(localThreadId, row.at)
          ? "thread_overlap_unresolved" : "needs_thread_admission";
      }
      const existing = [found.observed_at_ms, found.tokens_in_uncached, found.tokens_in_cache_read,
        found.tokens_in_cache_write, found.tokens_out_combined, found.tokens_out_reasoning, found.assumed_cache_write];
      return same(existing, expected) ? "already_indexed" : "response_conflict";
    });
  };
}
import { createHash } from "node:crypto";
