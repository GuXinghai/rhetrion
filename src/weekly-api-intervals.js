import { addUsdStrings, APP_OFFICIAL_PRICE_CARDS } from "@app-usagemonitor/accounting";
import { SSH_QUOTA_RESET_TOLERANCE_MS } from "./local-index-ssh-identity.js";
import { classifyUsageAttribution, planEraForInterval,
  planAttributionContextKey, QUOTA_RESET_CLASSIFICATION_POLICY } from "@app-usagemonitor/quota-analysis";

export const WEEKLY_API_INTERVAL_VERSION = "weekly-api-interval-v2";
const contextKey = planAttributionContextKey("openai_codex", "codex");
const MAX_ROWS = 100_000;
const officialTariffFamilies = new Map(APP_OFFICIAL_PRICE_CARDS.map(card => [card.id, JSON.stringify([
  card.provider, card.model, card.service_tier, card.region, card.metadata?.total_input_context_band ?? null,
])]));
// Owner-supplied announcement, 2026-10-07 05:56 JST. Earlier records remain
// ordinary historical usage; this policy only affects this derived numerator.
const FREE_APPROVAL_REVIEW_FROM_MS = Date.parse("2026-10-06T20:56:00.000Z");
const REASONS = new Set([null, "reset_boundary", "quota_conflict", "plan_conflict", "missing_usage",
  "unpriced", "usage_attribution_unresolved", "review_origin_unresolved", "pricing_change", "awaiting_change"]);
const KEYS = ["startMs", "endMs", "planType", "segment", "quotaPp", "quotaPosition", "apiUsd", "weeklyUsd", "reason",
  "usageEvents", "unknownSpeedEvents", "excludedReviewEvents", "excludedReviewUsd", "priceCardIds"];
const fail = code => Object.assign(new Error(code), { code });
export function unavailableWeeklyApiIntervals(reason = "weekly_api_intervals_unavailable") {
  return { schemaVersion: WEEKLY_API_INTERVAL_VERSION, status: "unavailable", reason,
    generatedAt: null, sourceGeneration: null, sourceFingerprint: null, rows: [] };
}

// A bounded, read-only projection of already committed, deduplicated facts.
// Quota plateaus retain their ORIGINAL anchor. Usage belongs to (start,end].
export async function buildWeeklyApiIntervals({ corpus, endMs, generation, fingerprint, signal }) {
  const index = corpus.planAttribution.index;
  const readings = new Map();
  for (const q of corpus.weeklyRateLimitSnapshots) {
    if (q[2] !== "openai_codex" || q[4] !== "codex" || q[6] !== 10080 || q[1] > endMs
        || q[3] === "unknown") continue;
    if (!Number.isSafeInteger(q[1]) || !Number.isFinite(q[7]) || !Number.isFinite(q[8])
        || q[8] < 0 || q[8] > 100) throw fail("weekly_api_quota_invalid");
    const key = `${q[3]}:${q[1]}`;
    const previous = readings.get(key);
    if (previous && (Math.abs(previous.reset-q[7]*1000)>QUOTA_RESET_CLASSIFICATION_POLICY.resetScheduleJitterMs
        || previous.used !== q[8])) { previous.conflict = true;previous.used=Math.max(previous.used,q[8]); }
    else if (!previous) readings.set(key, { at: q[1], reset: q[7] * 1000, used: q[8], plan: q[3], conflict: false });
  }
  if (readings.size > MAX_ROWS) throw fail("weekly_api_resource_limit");
  const ordered = [...readings.values()].sort((a,b) => a.at-b.at || a.plan.localeCompare(b.plan));
  const rows = [], anchors = new Map(), resets = new Map(); let segment = 0;
  for (const q of ordered) {
    signal?.throwIfAborted();
    const a = anchors.get(q.plan);
    if (!a) { q.cycleOrdinal = 1; anchors.set(q.plan, q); continue; }
    const era = planEraForInterval(index, { contextKey, intervalStartMs: a.at, observedAtMs: q.at });
    const scheduleChanged = Math.abs(q.reset-a.reset) > QUOTA_RESET_CLASSIFICATION_POLICY.resetScheduleJitterMs;
    // These historical readings have no account scope for reset classification.
    // A material fall can still disqualify the interval without proving a reset.
    // Keep the high-water anchor even on a rapid rebound, so the fall cannot
    // turn duplicated usage into a new, apparently clean deduction.
    if (a.used-q.used >= QUOTA_RESET_CLASSIFICATION_POLICY.materialDropPercentagePoints) a.tainted=true;
    const changedEra=era.status!=="matched"||era.era.planType!==q.plan;
    let reason = changedEra ? "plan_conflict" : scheduleChanged ? "reset_boundary"
      : q.conflict||a.conflict||a.tainted ? "quota_conflict" : null;
    // Interleaved sessions can repeat an older integer reading. Only reset
    // evidence may lower the confirmed cycle baseline; counting its rebound
    // as another deduction would count the same quota twice. Retain the
    // original anchor and all usage until the next NEW high-water reading.
    if(!changedEra&&!scheduleChanged&&q.used<=a.used){
      if(q.conflict)a.tainted=true;
      continue;
    }
    // A schedule change fences off the old window. Only a forward schedule
    // with expiry or a material drop can establish another window position.
    const newCycle = !changedEra && !q.conflict && scheduleChanged && q.reset > a.reset && q.reset > q.at
      && (q.at >= a.reset || a.used - q.used >= QUOTA_RESET_CLASSIFICATION_POLICY.materialDropPercentagePoints);
    q.cycleOrdinal = a.cycleOrdinal + Number(newCycle);
    q.positionUncertain = !newCycle && (a.positionUncertain || reason !== null);
    const quotaPosition = !reason && !q.positionUncertain && a.at < a.reset && q.at < q.reset
      ? { cycleOrdinal: q.cycleOrdinal, fromUsedPp: a.used, toUsedPp: q.used } : null;
    const row = { startMs:a.at, endMs:q.at, planType:q.plan, segment,
      quotaPp:reason ? null : q.used-a.used, quotaPosition, apiUsd:"0", weeklyUsd:null, reason,
      usageEvents:0, unknownSpeedEvents:0, excludedReviewEvents:0, excludedReviewUsd:"0", priceCardIds:[] };
    resets.set(row, q.reset);
    rows.push(row);
    if (reason) segment++;
    anchors.set(q.plan, q);
    if (rows.length > MAX_ROWS) throw fail("weekly_api_resource_limit");
  }
  // A trailing unchanged reading is explicitly pending, never a zero capacity.
  for (const [plan,a] of anchors) {
    const last = ordered.filter(q => q.plan === plan).at(-1);
    if (last?.at > a.at) {
      const row={startMs:a.at,endMs:last.at,planType:plan,segment:++segment,
        quotaPp:null,quotaPosition:null,apiUsd:"0",weeklyUsd:null,reason:a.tainted||last.used<a.used?"quota_conflict":"awaiting_change",usageEvents:0,
        unknownSpeedEvents:0,excludedReviewEvents:0,excludedReviewUsd:"0",priceCardIds:[]};
      resets.set(row, last.reset);
      rows.push(row);
    }
  }
  rows.sort((a,b)=>a.startMs-b.startMs || a.planType.localeCompare(b.planType));
  const byPlan = new Map();
  const accounts=new Map();
  const accountConflicts = new Set();
  const priceBases=new Map();
  for (const row of rows) { const list=byPlan.get(row.planType) ?? []; list.push(row); byPlan.set(row.planType,list); }
  const firstMatching = (list, matches) => {
    let low = 0, high = list.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (matches(list[middle])) high = middle;
      else low = middle + 1;
    }
    return low;
  };
  // Mark intersected contiguous ranges without walking every interval for
  // every long cumulative delta. The final pass applies the union once.
  const unresolved = new Map([...byPlan].map(([plan, list]) => [plan, new Int32Array(list.length + 1)]));
  await corpus.forEachRetainedUsage(event => {
    signal?.throwIfAborted();
    const at = Date.parse(event[0]);
    if (!Number.isSafeInteger(at) || at > endMs) return;
    const info = event.weeklyApiOrigin;
    const recordedBasis = info?.quantityBasis;
    const legacyStart = Date.parse(event[20]?.[2] ?? "");
    const candidateStart = recordedBasis === "reconstructed-counter-delta" ? info.quantityStartMs
      : recordedBasis === "reported-increment" ? null : legacyStart;
    const quantityStart = Number.isSafeInteger(candidateStart) && candidateStart <= at ? candidateStart : null;
    const review = at >= FREE_APPROVAL_REVIEW_FROM_MS
      && (info?.autoReview === true || event[1] === "codex-auto-review");
    for (const [plan,list] of byPlan) {
      const ending = list[firstMatching(list, row => row.endMs >= at)];
      const row = ending && at > ending.startMs ? ending : null;
      const crosses = quantityStart !== null && quantityStart < at && (!row || quantityStart < row.startMs);
      if (!row && !crosses) continue;
      const association = review ? null : classifyUsageAttribution(index, {
        contextKey, observedAtMs: at, quantityBasis: recordedBasis,
        ...(quantityStart === null ? {} : { intervalStartMs: quantityStart }),
        observedPlanType: event[20]?.[0] === "same_record" ? event[20][1] : null,
      }, { planType: plan });
      if (association?.disposition === "incompatible") continue;
      if (crosses && !review) {
        // An interval (a,b] intersects a counter delta (s,t] exactly when
        // b>s and a<t. No amount is allocated to either side of a split.
        const from = firstMatching(list, interval => interval.endMs > quantityStart);
        const through = firstMatching(list, interval => interval.startMs >= at);
        if (from < through) {
          const range = unresolved.get(plan);
          range[from]++;
          range[through]--;
        }
        continue;
      }
      if (!row) continue;
      // SSH facts have a price and timestamp, but their quota-account identity
      // has not been proved. They cannot qualify a denominator from local quota.
      if (info?.sshQuotaUnattributed === true) {
        row.reason ??= "usage_attribution_unresolved";
        continue;
      }
      if (info?.sshWeeklyResetAtMs != null && Math.abs(info.sshWeeklyResetAtMs - resets.get(row))
          > (info.sshQuotaInferred ? SSH_QUOTA_RESET_TOLERANCE_MS : 0)) {
        row.reason ??= "usage_attribution_unresolved";
        continue;
      }
      if (review) {
        const coverage = info?.apiCoverage ?? event[12];
        row.excludedReviewEvents++;
        row.excludedReviewUsd = coverage === "fully_priced" && row.excludedReviewUsd !== null
          ? addUsdStrings(row.excludedReviewUsd, info?.apiUsd ?? event[11]) : null;
        continue;
      }
      if (recordedBasis === "reconstructed-counter-delta" && quantityStart === null) {
        row.reason ??= "usage_attribution_unresolved";
        continue;
      }
      if(at>=FREE_APPROVAL_REVIEW_FROM_MS&&info?.originKnown===false)row.reason??="review_origin_unresolved";
      if(event[20]?.[0]==="conflicted" || association.disposition==="unresolved"
          || info?.accountConflicted) row.reason ??= "usage_attribution_unresolved";
      row.usageEvents++;
      const account=info?.accountScope;
      if (info?.accountConflicted) accountConflicts.add(row);
      if(account!=null){const prior=accounts.get(row);if(prior!==undefined&&prior!==account){row.reason??="usage_attribution_unresolved";accountConflicts.add(row);}accounts.set(row,account);}
      // Pro 200 includes Ultrafast only for GPT-6.2 Sol. Ineligible speed evidence
      // leaves the speed unconfirmed and uses the existing Standard estimate.
      const pro200SpeedConflict = plan === "pro" && event[1] !== "gpt-6.2-sol"
        && (event[9] === "ultrafast" || info?.ultrafast === true);
      const pricing = pro200SpeedConflict ? null : info;
      const usd = pricing?.apiUsd ?? event[11];
      const coverage = pricing?.apiCoverage ?? event[12];
      if (pro200SpeedConflict || (info?.unknownSpeed ?? (event[9] === "unknown" && event[14] !== event[15]))) row.unknownSpeedEvents++;
      if(coverage!=="fully_priced")row.reason ??= "unpriced";
      if(typeof usd!=='string'||!Number.isFinite(Number(usd))||Number(usd)<0)throw fail("weekly_api_pricing_invalid");
      row.apiUsd=addUsdStrings(row.apiUsd,usd);
      const cards=pricing?.priceCardIds??event[18]??[];
      const bases=priceBases.get(row)??new Map();
      // Context bands and speed tariffs legitimately coexist in one interval.
      // Only a revision of the SAME tariff family is a price-epoch boundary.
      for(const card of cards){
        // Retained cards absent from today's registry use the historical ID convention.
        const family=officialTariffFamilies.get(card) ?? card.replace(/-(?:from|through)-\d{4}-\d{2}-\d{2}.*$/u,'');
        if(bases.has(family)&&bases.get(family)!==card)row.reason??="pricing_change";
        bases.set(family,card);
      }
      priceBases.set(row,bases);
      for(const card of cards){if(!row.priceCardIds.includes(card))row.priceCardIds.push(card);}
      if(row.priceCardIds.length>256)throw fail("weekly_api_resource_limit");
    }
  });
  for (const [plan, list] of byPlan) {
    let active = 0;
    const range = unresolved.get(plan);
    list.forEach((row, index) => {
      active += range[index];
      if (active > 0) row.reason ??= "usage_attribution_unresolved";
    });
  }
  const previous = new Map();
  const positionedAccounts = new Map();
  segment=0;
  for(const row of rows){
    if(!row.reason && row.usageEvents===0)row.reason="missing_usage";
    row.priceCardIds.sort();
    // Different model mixes can have different cards without changing the price
    // basis. Era/reset/refused intervals, not model identity, split continuity.
    const p=previous.get(row.planType);
    const sameAccount=!p||accounts.get(p)==null||accounts.get(row)==null||accounts.get(p)===accounts.get(row);
    const samePricing=!p||[...(priceBases.get(row)??[])].every(([model,basis])=>!priceBases.get(p)?.has(model)||priceBases.get(p).get(model)===basis);
    if(!p || p.endMs!==row.startMs || p.reason || row.reason || !sameAccount || !samePricing)segment++;
    row.segment=p&&p.endMs===row.startMs&&!p.reason&&!row.reason&&sameAccount&&samePricing?p.segment:segment;
    if(!row.reason)row.weeklyUsd=Number(row.apiUsd)/(row.quotaPp/100);
    if (row.quotaPosition) {
      const { cycleOrdinal } = row.quotaPosition;
      const prior = positionedAccounts.get(row.planType);
      const withinCycle = prior?.cycleOrdinal === cycleOrdinal ? prior : { cycleOrdinal, account: null, conflicted: false };
      const account = accounts.get(row);
      withinCycle.conflicted ||= accountConflicts.has(row)
        || (withinCycle.account != null && account != null && withinCycle.account !== account);
      withinCycle.account ??= account;
      positionedAccounts.set(row.planType, withinCycle);
      if (withinCycle.conflicted) row.quotaPosition = null;
    }
    previous.set(row.planType,row);
  }
  const result={schemaVersion:WEEKLY_API_INTERVAL_VERSION,status:"available",reason:null,
    generatedAt:new Date(endMs).toISOString(),sourceGeneration:String(generation),sourceFingerprint:fingerprint,rows};
  if(!validWeeklyApiIntervals(result))throw fail("weekly_api_projection_invalid");
  if(Buffer.byteLength(JSON.stringify(result))>8*1024*1024)throw fail("weekly_api_resource_limit");
  return result;
}

export function validWeeklyApiIntervals(value) {
  if(!value || Object.keys(value).sort().join()!==["schemaVersion","status","reason","generatedAt","sourceGeneration","sourceFingerprint","rows"].sort().join()
    || value.schemaVersion!==WEEKLY_API_INTERVAL_VERSION || !Array.isArray(value.rows)||value.rows.length>MAX_ROWS)return false;
  if(value.status==="unavailable")return typeof value.reason==="string" && /^weekly_api_[a-z_]{1,64}$/.test(value.reason)
    && value.generatedAt===null&&value.sourceGeneration===null&&value.sourceFingerprint===null&&value.rows.length===0;
  if(value.status!=="available"||value.reason!==null || typeof value.generatedAt!=="string"
    || !Number.isFinite(Date.parse(value.generatedAt))||new Date(value.generatedAt).toISOString()!==value.generatedAt
    || typeof value.sourceGeneration!=="string"|| !/^[1-9][0-9]{0,19}$/.test(value.sourceGeneration)
    || typeof value.sourceFingerprint!=="string"|| !/^generation-v2-[a-f0-9]{64}$/.test(value.sourceFingerprint))return false;
  const ends=new Map(), positions=new Map();let last=-Infinity;
  for(const r of value.rows){
    if(!r || Object.keys(r).sort().join()!==[...KEYS].sort().join() || !Number.isSafeInteger(r.startMs)||!Number.isSafeInteger(r.endMs)
      || r.startMs<last||r.endMs<=r.startMs||r.endMs>Date.parse(value.generatedAt)
      || !Number.isFinite(new Date(r.startMs).getTime())||!Number.isFinite(new Date(r.endMs).getTime())
      || !(r.quotaPp===null||(Number.isFinite(r.quotaPp)&&r.quotaPp>=0&&r.quotaPp<=100))
      || typeof r.planType!=="string"|| !/^[a-z][a-z0-9_]{0,63}$/.test(r.planType)||r.planType==="unknown"
      || r.startMs<(ends.get(r.planType)??-Infinity)|| !REASONS.has(r.reason)
      || ![r.segment,r.usageEvents,r.unknownSpeedEvents,r.excludedReviewEvents].every(n=>Number.isSafeInteger(n)&&n>=0)
      || r.unknownSpeedEvents>r.usageEvents
      || ![r.apiUsd,...(r.excludedReviewUsd===null?[]:[r.excludedReviewUsd])].every(n=>typeof n==="string"&&/^\d+(?:\.\d{1,20})?$/.test(n)&&Number.isFinite(Number(n)))
      || !Array.isArray(r.priceCardIds)||r.priceCardIds.length>256||!r.priceCardIds.every(s=>typeof s==="string"&&/^[A-Za-z0-9_.:-]{1,128}$/.test(s))
      || (r.reason===null ? !(Number.isFinite(r.quotaPp)&&r.quotaPp>0&&r.quotaPp<=100&&Number.isFinite(r.weeklyUsd)&&r.weeklyUsd>=0
        && Math.abs(r.weeklyUsd-Number(r.apiUsd)/(r.quotaPp/100))<=1e-10*Math.max(1,r.weeklyUsd)) : r.weeklyUsd!==null))return false;
    const position = r.quotaPosition;
    if (position !== null) {
      if (!position || Object.keys(position).sort().join() !== "cycleOrdinal,fromUsedPp,toUsedPp"
          || !Number.isSafeInteger(position.cycleOrdinal) || position.cycleOrdinal < 1 || position.cycleOrdinal > MAX_ROWS
          || !Number.isFinite(position.fromUsedPp) || !Number.isFinite(position.toUsedPp)
          || position.fromUsedPp < 0 || position.toUsedPp > 100 || position.toUsedPp <= position.fromUsedPp
          || position.toUsedPp - position.fromUsedPp !== r.quotaPp
          || ["reset_boundary", "quota_conflict", "plan_conflict", "awaiting_change"].includes(r.reason)) return false;
      const prior = positions.get(r.planType);
      if (prior && (position.cycleOrdinal < prior.cycleOrdinal
          || (position.cycleOrdinal === prior.cycleOrdinal && position.fromUsedPp < prior.toUsedPp))) return false;
      positions.set(r.planType, position);
    }
    ends.set(r.planType,r.endMs);last=r.startMs;
  }
  return true;
}
