import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { priceCodexUsageEvent } from '@app-usagemonitor/accounting';
import { buildPlanAttributionIndex,planAttributionContextKey } from '@app-usagemonitor/quota-analysis';
import { transitionResourceLimits } from '../src/accounting-calibration.js';
import {buildWeeklyApiIntervals,validWeeklyApiIntervals} from '../src/weekly-api-intervals.js';
import {buildCalibrationLayer,openLocalIndexCalibrationCorpus} from '../src/local-index-calibration.js';
import {createLocalIndexWriter,openLocalIndexStore} from '../src/local-index-store.js';
import {weeklyApiUsagePrice} from '../src/speed-api-cost.js';
import {validateWeeklyApiIntervals,createWeeklyApiSmoother,intervalAt} from '../apps/web/public/weekly-api-intervals.js';
import {createProtectedFixtureDirectory} from './helpers/windows-owner-only-fixture.js';

const start=Date.parse('2026-10-10T00:00:00Z'),minute=60_000,contextKey=planAttributionContextKey('openai_codex','codex');
const fingerprint=`generation-v2-${'a'.repeat(64)}`;
function usage(min,cost='1',options={}){
 const row=Array(21).fill(0);row[0]=new Date(start+min*minute).toISOString();row[1]=options.model??'gpt-6.1-sol';
 row[9]=options.speed??'standard';row[10]=Number(cost);row[11]=cost;row[12]=options.pricing??'fully_priced';
 row[14]=Number(cost);row[15]=Number(cost)*(options.speed==='unknown'?2:1);row[18]=['synthetic-card'];
 row[3]=1;row[13]=Number(cost)*2;row[16]=[];row[17]=[];row[19]=[];
 row[20]=[options.conflict?'conflicted':'same_record',options.plan??'plus',null,'unavailable'];
 if(options.review)Object.defineProperty(row,'weeklyApiOrigin',{value:{autoReview:true}});return row;
}
function corpus(observations,events){
 const snapshots=observations.map(([min,used,plan='plus',resetMin=10080,sourceId=null,sourceOffset=min*100])=>{
  const snapshot=[new Date(start+min*minute).toISOString(),start+min*minute,'openai_codex',plan,'codex','secondary',10080,
   (start+resetMin*minute)/1000,used];
  if(sourceId!==null)Object.defineProperty(snapshot,'weeklyApiQuotaOrigin',{
   value:Object.freeze({sourceId,sourceOffset,slotOrder:0})});
  return snapshot;
 });
 return {weeklyRateLimitSnapshots:snapshots,planAttribution:{index:buildPlanAttributionIndex(
  snapshots.map(q=>({contextKey,observedAtMs:q[1],planType:q[3]})))},
  forEachRetainedUsage:async consume=>{for(const e of events)await consume(e);}};
}
async function build(q,u,options={}){return buildWeeklyApiIntervals({corpus:corpus(q,u),endMs:start+200*minute,
 generation:1,fingerprint,...options});}
test('plateaus carry every exact event once; equal endpoints use (a,b] and money stays exact',async()=>{
 const rows=[usage(0,'99'),usage(2,'0.1'),usage(5,'0.2'),usage(10,'0.3'),usage(11,'0.4'),usage(20,'0.5')];
 const result=await build([[0,0],[5,0],[10,1],[15,1],[20,2]],rows);
 assert.equal(result.rows.length,2);assert.equal(result.rows[0].apiUsd,'0.6');assert.equal(result.rows[1].apiUsd,'0.9');
 assert.equal(result.rows[0].usageEvents,3);assert.equal(result.rows[1].usageEvents,2);
 assert.equal(result.rows[0].weeklyUsd,60);assert.ok(validWeeklyApiIntervals(result));validateWeeklyApiIntervals(result);
 assert.equal(result.rows[0].segment,result.rows[1].segment);
});

test('quota positions retain nonzero anchors and known gaps and restart only at a supported boundary', async () => {
  const result = await build([[0,8,'plus',50],[10,11,'plus',50],[20,13,'plus',50],
    [51,4,'plus',10080],[60,7,'plus',10080]], [usage(5,'4.5'),usage(58,'3')]);
  const [priced, missing, reset, next] = result.rows;
  assert.deepEqual(priced.quotaPosition, {cycleOrdinal:1,fromUsedPp:8,toUsedPp:11});
  assert.equal(priced.quotaPp, 3);
  assert.equal(priced.apiUsd, '4.5');
  assert.equal(priced.weeklyUsd, 150);
  assert.equal(missing.reason, 'missing_usage');
  assert.deepEqual(missing.quotaPosition, {cycleOrdinal:1,fromUsedPp:11,toUsedPp:13});
  assert.notEqual(priced.segment, missing.segment);
  assert.equal(reset.reason, 'reset_boundary');
  assert.equal(reset.quotaPosition, null);
  assert.deepEqual(next.quotaPosition, {cycleOrdinal:2,fromUsedPp:4,toUsedPp:7});
  for (const change of [
    v => { v.schemaVersion = 'weekly-api-interval-v1'; },
    v => { delete v.rows[0].quotaPosition; },
    v => { v.rows[0].quotaPosition.toUsedPp++; },
    v => { v.rows[1].quotaPosition = {cycleOrdinal:1,fromUsedPp:10,toUsedPp:12}; },
    v => { v.rows[0].quotaPosition.fromUsedPp = -1; },
    v => { v.rows[0].quotaPosition.privatePath = 'synthetic'; },
    v => { v.rows[3].quotaPosition.cycleOrdinal = 1; },
  ]) {
    const malformed = structuredClone(result);
    change(malformed);
    assert.equal(validWeeklyApiIntervals(malformed), false);
    assert.throws(() => validateWeeklyApiIntervals(malformed));
  }
  const reusedDeadline = await build([[0,70],[5,3],[10,4],[15,5],[20,71],[25,72]], [usage(22,'1')]);
  assert.equal(reusedDeadline.rows[0].reason, 'quota_conflict');
  assert.equal(reusedDeadline.rows.at(-1).weeklyUsd, 100);
  assert.equal(reusedDeadline.rows.at(-1).quotaPosition, null);
});

test("cumulative usage that cannot be split invalidates every intersected quota interval", async () => {
  const cumulative = (end, actualStart, contextStart, cost = "9") => {
    const row = usage(end, cost);
    row[20][2] = new Date(start + contextStart * minute).toISOString();
    Object.defineProperty(row, "weeklyApiOrigin", { value: {
      quantityBasis: "reconstructed-counter-delta",
      quantityStartMs: actualStart === null ? null : start + actualStart * minute,
    } });
    return row;
  };
  const response = usage(20, "2");
  response[20][2] = new Date(start + 5 * minute).toISOString();
  Object.defineProperty(response, "weeklyApiOrigin", { value: { quantityBasis: "reported-increment" } });
  const readings = [[0,0],[10,1],[20,2],[30,3]];
  const crossed = await build(readings, [usage(5), cumulative(15, 5, 12), response, usage(25, "3")]);
  assert.deepEqual(crossed.rows.map(row => [row.reason, row.apiUsd, row.weeklyUsd]), [
    ["usage_attribution_unresolved", "1", null],
    ["usage_attribution_unresolved", "2", null],
    [null, "3", 300],
  ]);
  const exact = await build(readings, [usage(5), cumulative(20, 10, 5, "2"),
    cumulative(25, null, 22)]);
  assert.deepEqual(exact.rows.map(row => [row.reason, row.apiUsd]), [
    [null, "1"], [null, "2"], ["usage_attribution_unresolved", "0"],
  ]);
  const afterLast = await build(readings, [usage(5), usage(15), cumulative(35, 15, 31)]);
  assert.deepEqual(afterLast.rows.map(row => row.reason), [null, "usage_attribution_unresolved",
    "usage_attribution_unresolved"]);
});

test("the local index uses a source counter, independent of later response and session context", async t => {
  const root = resolve(".release-build", "weekly-api-quantity-" + randomUUID());
  createProtectedFixtureDirectory(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const indexFile = join(root, "index.sqlite");
  const database = openLocalIndexStore(indexFile, { create: true });
  try {
    const writer = createLocalIndexWriter(database);
    writer.begin();
    const sessionId = writer.internSession(Buffer.alloc(32, 7), null);
    const modelId = writer.internModel("gpt-5.5", "recognized");
    const tierId = writer.internTier({ apiServiceTier: "standard", billingSurface: "subscription",
      codexSpeedMode: "standard", tierSource: "observed", providerTierRaw: null });
    const surfaceId = writer.internSurface({ agentScope: "root", surface: "codex",
      threadSource: "cli", lineageDisposition: "standalone" });
    const accountScopeId = writer.internAccountScope({ status: "available", reason: null,
      planType: "plus", scopeLocal: Buffer.alloc(32, 8) });
    const sources = [1, 2].map(ordinal => {
      const details = { sourceLocal: Buffer.alloc(32, ordinal), ordinal, sessionId, surfaceId,
        path: "synthetic-quantity-" + ordinal, rolloutKey: "synthetic-quantity-" + ordinal,
        sizeBytes: 100, mtimeMs: 1 };
      return { ...details, id: writer.registerSource(details).id };
    });
    for (const [source, offset, end, responseUsage] of [
      [0, 10, 5, false], [0, 25, 12, true], [1, 15, 13, false], [0, 40, 15, false],
    ]) {
      writer.writeUsageEvent({ sourceId: sources[source].id, sourceOffset: offset,
        observedAtMs: start + end * minute, eventKey: Buffer.alloc(32, end), sessionId, modelId,
        tierId, surfaceId, accountScopeId, reasoningEffort: 1, responseUsage,
        tokensInUncached: 50, tokensInCacheRead: 20, tokensOutCombined: 5 });
    }
    const quota = { observedAtMs: start + 10 * minute, limitId: "codex", slot: "secondary",
      planType: "plus", usedPercent: 10, resetsAtMs: start + 10080 * minute, durationMins: 10080 };
    writer.writeQuotaOccurrence({ ...quota, sourceId: sources[0].id, sourceOffset: 30, slotOrder: 0,
      surfaceId, canonicalObservationId: writer.internQuota(quota), provider: "openai_codex", admission: "admitted" });
    for (const source of sources) writer.commitSourceState(source.id, { ...source, scannedBytes: 100 });
    writer.commit();
  } finally { database.close(); }
  const indexed = await openLocalIndexCalibrationCorpus({
    indexFile,
    endMs: start + 20 * minute,
    limits: transitionResourceLimits(null),
  });
  assert.ok(indexed);
  try {
    const rows = [];
    await indexed.forEachRetainedUsage(row => rows.push(row));
    const delta = rows.find(row => Date.parse(row[0]) === start + 15 * minute);
    assert.equal(Date.parse(delta[20][2]), start + 13 * minute, "the plan context may use cross-source evidence");
    assert.equal(delta.weeklyApiOrigin.quantityStartMs, start + 5 * minute);
    assert.equal(delta.weeklyApiOrigin.quantityBasis, "reconstructed-counter-delta");
    const response = rows.find(row => Date.parse(row[0]) === start + 12 * minute);
    assert.equal(response.weeklyApiOrigin.quantityBasis, "reported-increment");
    assert.equal(response.weeklyApiOrigin.quantityStartMs, null);
  } finally { indexed.dispose(); }
});
test('interleaved stale quota readings cannot count a rebound as a second deduction',async()=>{
 const r=await build([[0,10],[5,11],[6,10],[7,11],[8,10],[9,11],[10,12]],
  [usage(2),usage(6),usage(7),usage(9),usage(10)]);
 assert.deepEqual(r.rows.map(row=>row.quotaPp),[1,1]);
 assert.deepEqual(r.rows.map(row=>row.apiUsd),['1','4']);
 assert.equal(r.rows.reduce((sum,row)=>sum+row.quotaPp,0),2);
 assert.equal(r.rows.reduce((sum,row)=>sum+row.usageEvents,0),5);
  const conflict=await build([[0,10],[5,11],[6,10],[6,11],[7,11],[10,12],[15,13]],
    [usage(2),usage(6),usage(9),usage(12)]);
  assert.deepEqual(conflict.rows.map(row=>row.quotaPp),[1,null,1]);
  assert.deepEqual(conflict.rows.map(row=>row.reason),[null,'quota_conflict',null]);
});

test('cross-source cache disagreement leaves a gap and resumes at actual percentages in the original cycle',async()=>{
 const q=[[0,38,'plus',10080,1],[5,39,'plus',10080,1],
  [10,40,'plus',10080,1],[10,39,'plus',10080,2],
  [15,41,'plus',10080,1],[15,41,'plus',10080,2],[20,42,'plus',10080,2]];
 const events=[usage(2,'1'),usage(7,'2'),usage(12,'3'),usage(17,'4')];
 const result=await build(q,events);
 assert.deepEqual(result.rows.map(r=>r.reason),[null,'quota_conflict','quota_conflict',null]);
 assert.deepEqual(result.rows.map(r=>r.apiUsd),['1','2','3','4'],'gap cost is retained in its own interval');
 assert.deepEqual(result.rows.map(r=>r.quotaPp),[1,null,null,1]);
 assert.deepEqual(result.rows.filter(r=>r.quotaPosition).map(r=>r.quotaPosition),[
  {cycleOrdinal:1,fromUsedPp:38,toUsedPp:39},{cycleOrdinal:1,fromUsedPp:41,toUsedPp:42}]);
 assert.equal(result.rows.at(-1).weeklyUsd,400);
 assert.notEqual(result.rows[0].segment,result.rows.at(-1).segment);
 assert.deepEqual(await build([...q].reverse(),events),result,'input order cannot choose a winning source');
 assert.deepEqual(await build([...q,q[2],q[3]],events),result,'replayed identical occurrences add no spend');
 validateWeeklyApiIntervals(result);
});

test('a clean equal high-water reading reanchors without turning the missing deduction into spend',async()=>{
 const result=await build([[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10080,2],
  [10,40,'plus',10080,1],[15,41,'plus',10080,1]],[usage(2),usage(7,'2'),usage(12,'3')]);
 assert.deepEqual(result.rows.map(r=>r.reason),['quota_conflict','quota_conflict',null]);
 assert.deepEqual(result.rows.at(-1).quotaPosition,{cycleOrdinal:1,fromUsedPp:40,toUsedPp:41});
 assert.equal(result.rows.at(-1).apiUsd,'3');
 assert.equal(result.rows.at(-1).quotaPp,1);
 const plateau=await build([[0,40,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10080,2]],[]);
 assert.equal(plateau.rows.at(-1).reason,'quota_conflict','a pending conflict is not an unchanged clean tail');
});

test('recovery requires a shared advancing source, and each new disagreement opens another gap',async()=>{
 const result=await build([[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10080,2],
  [10,41,'plus',10080,1],[15,42,'plus',10080,3],[20,43,'plus',10080,3],
  [25,44,'plus',10080,3],[25,43,'plus',10080,2],[30,45,'plus',10080,3],[35,46,'plus',10080,3]],
  [usage(2),usage(7),usage(12),usage(17),usage(22),usage(27),usage(32)]);
 assert.deepEqual(result.rows.filter(r=>r.quotaPosition).map(r=>r.quotaPosition),[
  {cycleOrdinal:1,fromUsedPp:42,toUsedPp:43},{cycleOrdinal:1,fromUsedPp:45,toUsedPp:46}]);
 const replay=await build([[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10080,2],
  [10,41,'plus',10080,1,1000],[15,42,'plus',10080,1,1000]],[usage(2),usage(7),usage(12)]);
 assert.equal(replay.rows.at(-1).quotaPosition,null,'the same physical occurrence cannot close a new interval');
});

test('missing provenance, same-source contradictions and mixed reset identities do not use local recovery',async()=>{
 for(const q of [
  [[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10080,1,501],
   [10,41,'plus',10080,1],[15,42,'plus',10080,1]],
  [[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39],
   [10,41,'plus',10080,1],[15,42,'plus',10080,1]],
  [[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,39,'plus',10081,2],
   [10,41,'plus',10080,1],[15,42,'plus',10080,1]],
  [[0,39,'plus',10080,1],[5,40,'plus',10080,1],[5,3,'plus',10080,2],
   [10,41,'plus',10080,1],[15,42,'plus',10080,1]],
 ]){
  const result=await build(q,[usage(2),usage(7),usage(12)]);
  assert.equal(result.rows.at(-1).quotaPosition,null);
  assert.deepEqual(await build([...q].reverse(),[usage(2),usage(7),usage(12)]),result);
 }
 const q=[[0,19,'plus',10080,1],[0,19,'plus',10200,2],[0,19,'plus',10320,3],[5,20,'plus',10320,1]];
 const result=await build(q,[usage(2)]);
 assert.equal(result.rows[0].quotaPosition,null,'the full reset range, not pairwise arrival order, decides conflict');
 assert.deepEqual(await build([q[0],q[2],q[1],q[3]],[usage(2)]),result);
 const jitter=[[0,19,'plus',10080,1,0],[0,19,'plus',10081,1,1],[5,20,'plus',10081,1]];
 const unchanged=await build(jitter,[usage(2)]);
 assert.deepEqual(unchanged.rows[0].quotaPosition,{cycleOrdinal:1,fromUsedPp:19,toUsedPp:20},
  'identical source readings keep the existing schedule-jitter tolerance');
 assert.deepEqual(await build([...jitter].reverse(),[usage(2)]),unchanged);
});

test('a mixed account hidden inside a local gap still blocks later positions in that cycle',async()=>{
 const q=[[0,38,'plus',10080,1],[5,39,'plus',10080,1],[10,40,'plus',10080,1],
  [10,39,'plus',10080,2],[15,41,'plus',10080,1],[20,42,'plus',10080,1]];
 const attributed=(at,scope,conflicted=false)=>{const event=usage(at);Object.defineProperty(event,'weeklyApiOrigin',{
  value:{accountScope:scope,accountConflicted:conflicted}});return event;};
 for(const events of [[attributed(2,1),attributed(7,2),attributed(12,1),attributed(17,1)],
  [attributed(2,1),attributed(7,null,true),attributed(12,1),attributed(17,1)]]){
  const result=await build(q,events);
  assert.equal(result.rows[0].quotaPosition.toUsedPp,39);
  assert.equal(result.rows.at(-1).quotaPosition,null,'a gap must not conceal positive account conflict');
 }
 const legacy=await build(q,[attributed(2,1),attributed(7,null),attributed(12,null),attributed(17,1)]);
 assert.deepEqual(legacy.rows.at(-1).quotaPosition,{cycleOrdinal:1,fromUsedPp:41,toUsedPp:42},
  'missing legacy usage labels neither certify ownership nor invent an account switch');
});

test('material falls with an unchanged schedule refuse the whole rebound interval',async()=>{
 for(const readings of [[[0,91],[5,5],[10,80],[15,95],[20,96]],
   [[0,91],[5,5],[6,95],[20,96]]]){
  const result=await build(readings,[usage(2),usage(6),usage(12),usage(18)]);
  assert.equal(result.rows[0].reason,'quota_conflict');
  assert.equal(result.rows[0].weeklyUsd,null);
  assert.equal(result.rows[0].quotaPp,null);
  assert.equal(result.rows.at(-1).reason,null);
  assert.equal(result.rows.at(-1).quotaPp,1);
  assert.notEqual(result.rows[0].segment,result.rows.at(-1).segment);
  assert.ok(validWeeklyApiIntervals(result));validateWeeklyApiIntervals(result);
 }
 const pending=await build([[0,91],[5,5],[10,80]],[usage(2),usage(8)]);
 assert.equal(pending.rows[0].reason,'quota_conflict');
 assert.equal(pending.rows[0].weeklyUsd,null);
 const exactRebound=await build([[0,91],[5,5],[6,91]],[usage(2),usage(6)]);
 assert.equal(exactRebound.rows[0].reason,'quota_conflict');
});
test('free approval reviews are excluded without modifying events; unknown speed stays explicit',async()=>{
 const events=[usage(3,'4',{review:true}),usage(4,'2',{speed:'unknown'}),usage(8,'7',{model:'codex-auto-review'})];
 const before=JSON.stringify(events);const r=(await build([[0,1],[10,3]],events)).rows[0];
 assert.equal(r.apiUsd,'2');assert.equal(r.weeklyUsd,100);assert.equal(r.excludedReviewEvents,2);
 assert.equal(r.excludedReviewUsd,'11');assert.equal(r.unknownSpeedEvents,1);assert.equal(JSON.stringify(events),before);
});
test('intervals use exact speed-specific API prices, not a subscription quota multiplier',async()=>{
 const event=usage(5,'1',{speed:'fast'});event[14]=3;
 Object.defineProperty(event,'weeklyApiOrigin',{value:{apiUsd:'2.125',apiCoverage:'fully_priced',
  priceCardIds:['priority-card'],unknownSpeed:false,originKnown:true}});
 const r=(await build([[0,0],[10,1]],[event])).rows[0];
 assert.equal(r.apiUsd,'2.125');assert.equal(r.weeklyUsd,212.5);assert.deepEqual(r.priceCardIds,['priority-card']);
 const unknown=usage(5);Object.defineProperty(unknown,'weeklyApiOrigin',{value:{originKnown:false}});
 assert.equal((await build([[0,0],[10,1]],[unknown])).rows[0].reason,'review_origin_unresolved');
 const prior=(await build([[-10000,0],[-9000,1]],[usage(-9500,'3',{review:true})])).rows[0];
 assert.equal(prior.excludedReviewEvents,0);assert.equal(prior.apiUsd,'3');
 const unpriced=usage(5,'0',{review:true,pricing:'unpriced'});
 const result=await build([[0,0],[10,1]],[unpriced,usage(6)]);
 assert.equal(result.rows[0].excludedReviewUsd,null);assert.ok(validWeeklyApiIntervals(result));validateWeeklyApiIntervals(result);
});
const recentOffset = (Date.parse('2026-11-27T00:00:00Z') - start) / minute;
function pricedUsage(min, model, speed, { plan = 'plus', declaredSpeed = 'ultrafast' } = {}) {
  const row = usage(recentOffset + min, '0', { model, speed, plan });
  const components = { input_uncached_tokens: 1000, input_cache_read_tokens: 0,
    input_cache_write_tokens: 0, output_combined_tokens: 0 };
  const pricingEvent = { model, timestamp: row[0], totalInputContextTokens: 2000,
    components, tierSemantics: { codexSpeedMode: speed } };
  const priced = priceCodexUsageEvent(pricingEvent);
  row[11] = priced.totalUsd;
  row[12] = priced.coverageStatus;
  row[18] = priced.selectedPriceCardIds;
  const info = weeklyApiUsagePrice({ model, speed, declaredSpeed, priced,
    speedPricingEvent: pricingEvent, speedPricingComponents: components });
  Object.defineProperty(row, 'weeklyApiOrigin', { value: { ...info, originKnown: true } });
  return row;
}

const recentQuota = plan => [[recentOffset, 0, plan, recentOffset + 10080],
  [recentOffset + 10, 1, plan, recentOffset + 10080]];
const recentOptions = { endMs: start + (recentOffset + 10) * minute };

test('weekly API pricing ignores a global Ultrafast setting for Terra without an observed tier', async () => {
  const terra = 'gpt-6.1-terra';
  const rows = [pricedUsage(5, terra, 'unknown'), pricedUsage(6, terra, 'fast'),
    pricedUsage(7, 'gpt-6.2-sol', 'unknown')];
  const { rows: [estimate] } = await build(recentQuota('plus'), rows, recentOptions);
  assert.equal(estimate.reason, null);
  assert.equal(estimate.apiUsd, '0.009');
  assert.equal(estimate.unknownSpeedEvents, 1);
  assert.equal(estimate.usageEvents, 3);
  assert.equal(rows[0].weeklyApiOrigin.apiUsd, '0.001');
  assert.equal(rows[1].weeklyApiOrigin.apiUsd, '0.002');
  assert.equal(rows[2].weeklyApiOrigin.unknownSpeed, false);
  assert.ok(rows[2].weeklyApiOrigin.priceCardIds.some(id => id.includes(':ultrafast:')));
  const { rows: [conflict] } = await build(recentQuota('plus'),
    [pricedUsage(5, terra, 'ultrafast', { declaredSpeed: 'unknown' })], recentOptions);
  assert.equal(conflict.reason, 'unpriced');
  assert.equal(conflict.unknownSpeedEvents, 0);
});

test('Pro 200 weekly pricing keeps all usage and reserves Ultrafast prices for GPT-6.2 Sol', async () => {
  const astra = 'gpt-6.2-astra';
  const sol = 'gpt-6.2-sol';
  const pro = { plan: 'pro' };
  const events = [pricedUsage(1, astra, 'ultrafast', pro), pricedUsage(2, astra, 'unknown', pro),
    pricedUsage(3, sol, 'ultrafast', pro), pricedUsage(4, sol, 'unknown', pro),
    pricedUsage(5, astra, 'fast', pro), pricedUsage(6, 'gpt-6.1-sol', 'unknown', pro)];
  const { rows: [result] } = await build(recentQuota('pro'), events, recentOptions);
  assert.equal(result.reason, null);
  assert.equal(result.usageEvents, events.length);
  assert.equal(result.unknownSpeedEvents, 3);
  assert.equal(result.apiUsd, '0.046');
  assert.deepEqual(result.priceCardIds.filter(id => id.includes(':ultrafast:')),
    events[2].weeklyApiOrigin.priceCardIds);
  assert.ok(result.priceCardIds.includes(events[4].weeklyApiOrigin.priceCardIds[0]));

  const pro500Event = pricedUsage(1, astra, 'ultrafast', { plan: 'promax' });
  const { rows: [pro500] } = await build(recentQuota('promax'), [pro500Event], recentOptions);
  assert.equal(pro500.apiUsd, '0.024');
  assert.equal(pro500.unknownSpeedEvents, 0);
  assert.deepEqual(pro500.priceCardIds, pro500Event.weeklyApiOrigin.priceCardIds);

  const { rows: [unpriced] } = await build(recentQuota('pro'),
    [pricedUsage(1, 'unknown', 'unknown', pro)], recentOptions);
  assert.equal(unpriced.reason, 'unpriced');
  assert.equal(unpriced.usageEvents, 1);
  assert.equal(unpriced.weeklyUsd, null);
});
test('trajectory-based SSH admission accepts a minute of reset jitter only within the matched cycle', async () => {
  for (const [delta, inferred, expected] of [[60_000, true, 200], [-60_000, true, 200],
    [60_001, true, null], [1, false, null]]) {
    const event = usage(5, '2');
    event.weeklyApiOrigin = {
      sshWeeklyResetAtMs: start + 10080 * minute + delta, sshQuotaInferred: inferred, originKnown: true,
    };
    const result = await build([[0, 0], [10, 1]], [event]);
    assert.equal(result.rows[0].weeklyUsd, expected);
  }
});
test('SSH spend without quota-account proof prevents an equivalent estimate for that interval only',async()=>{
 const remote=usage(5,'9');
 Object.defineProperty(remote,'weeklyApiOrigin',{value:{
  sshQuotaUnattributed:true,apiUsd:'9',apiCoverage:'fully_priced',originKnown:true,
 }});
 const result=await build([[0,0],[10,1],[20,2]],[usage(4,'2'),remote,usage(15,'3')]);
 assert.equal(result.rows[0].quotaPp,1);
 assert.equal(result.rows[0].apiUsd,'2');
 assert.equal(result.rows[0].usageEvents,1);
 assert.equal(result.rows[0].reason,'usage_attribution_unresolved');
 assert.equal(result.rows[0].weeklyUsd,null);
 assert.equal(result.rows[1].weeklyUsd,300);
 assert.notEqual(result.rows[0].segment,result.rows[1].segment);
 validateWeeklyApiIntervals(result);
});
test('mixed context tariffs remain calculable; a revision of one tariff is an explicit price boundary',async()=>{
 const priced=(min,card)=>{const e=usage(min);Object.defineProperty(e,'weeklyApiOrigin',{
  value:{apiUsd:'1',apiCoverage:'fully_priced',priceCardIds:[card],originKnown:true}});return e;};
 const q=[[0,0],[10,1]];
 assert.equal((await build(q,[priced(3,'synthetic:short-from-2026-01-01'),priced(5,'synthetic:long-from-2026-01-01')])).rows[0].reason,null);
 assert.equal((await build(q,[priced(3,'synthetic:short-from-2026-01-01'),priced(5,'synthetic:short-from-2026-10-01')])).rows[0].reason,'pricing_change');
});
test("the official Ultrafast price change preserves spend but breaks weekly comparison", async () => {
  const cutoff = (Date.parse("2027-03-01T08:00:00Z") - start) / minute;
  const model = "gpt-6.2-sol";
  const events = [cutoff - 1, cutoff, cutoff + 1].map(min => {
    const timestamp = new Date(start + min * minute).toISOString();
    const price = priceCodexUsageEvent({ timestamp, model, totalInputContextTokens: 2000,
      components: { input_uncached_tokens: 1000, input_cache_read_tokens: 0,
        input_cache_write_tokens: 0, output_combined_tokens: 0 } }, { apiServiceTier: "ultrafast" });
    const row = usage(min, price.totalUsd, { model, speed: "ultrafast" });
    row[18] = price.selectedPriceCardIds;
    return row;
  });
  const reset = cutoff + 10080;
  const { rows } = await build([[cutoff - 2, 0, "plus", reset], [cutoff, 1, "plus", reset],
    [cutoff + 2, 2, "plus", reset]], events, { endMs: start + (cutoff + 2) * minute });
  assert.equal(rows[0].apiUsd, "0.018");
  assert.equal(rows[0].weeklyUsd, null);
  assert.equal(rows[0].reason, "pricing_change");
  assert.notEqual(rows[0].segment, rows[1].segment);
  assert.equal(rows[1].weeklyUsd, 1.2);
});
test('missing, unpriced, conflicted, pending and resets are explicit, not zero capacity',async()=>{
 assert.equal((await build([[0,0],[10,1]],[])).rows[0].reason,'missing_usage');
 assert.equal((await build([[0,0],[10,1]],[usage(5,'1',{pricing:'unpriced'})])).rows[0].weeklyUsd,null);
 assert.equal((await build([[0,0],[10,1]],[usage(5,'1',{conflict:true})])).rows[0].reason,'usage_attribution_unresolved');
 assert.equal((await build([[0,0],[10,0]],[])).rows[0].reason,'awaiting_change');
 const r=await build([[0,90,'plus',10],[5,91,'plus',10],[12,0,'plus',10090],[20,1,'plus',10090]],
  [usage(3),usage(9),usage(15)]);
 assert.equal(r.rows[0].reason,null);assert.equal(r.rows[1].reason,'reset_boundary');assert.equal(r.rows[2].reason,null);
 assert.notEqual(r.rows[0].segment,r.rows[2].segment);
});
test('source/version/closed-shape validation parity and cancellation',async()=>{
 const r=await build([[0,0],[10,1]],[usage(5)]);
 for(const mutate of [v=>v.rows[0].privatePath='secret',v=>v.rows[0].weeklyUsd=0,
  v=>v.sourceFingerprint='other',v=>v.rows[0].endMs=v.rows[0].startMs,v=>v.rows[0].apiUsd=null]){
  const v=structuredClone(r);mutate(v);assert.equal(validWeeklyApiIntervals(v),false);assert.throws(()=>validateWeeklyApiIntervals(v));
 }
 const controller=new AbortController();controller.abort();await assert.rejects(build([[0,0],[10,1]],[],{signal:controller.signal}),{name:'AbortError'});
});

test('Pro Lite to Pro upgrades preserve each plan and refuse intervals spanning a plan change',async()=>{
 const result=await build([[0,0,'prolite'],[10,1,'prolite'],[20,0,'pro'],[30,1,'pro'],
  [40,2,'prolite'],[50,2,'pro'],[60,3,'pro']],
  [usage(5,'1',{plan:'prolite'}),usage(25,'2',{plan:'pro'}),usage(35,'1',{plan:'prolite'}),
   usage(45,'2',{plan:'pro'}),usage(55,'3',{plan:'pro'})]);
 validateWeeklyApiIntervals(result);
 assert.equal(result.rows.find(r=>r.planType==='prolite'&&r.startMs===start).weeklyUsd,100);
 assert.equal(result.rows.find(r=>r.planType==='pro'&&r.startMs===start+20*minute).weeklyUsd,200);
 const crossing=result.rows.find(r=>r.planType==='prolite'&&r.startMs===start+10*minute);
 assert.equal(crossing.reason,'plan_conflict');assert.equal(crossing.weeklyUsd,null);
 assert.equal(result.rows.at(-1).planType,'pro');assert.equal(result.rows.at(-1).weeklyUsd,300);
});
test('production calibration projects exact intervals before transition derivation consumes snapshot storage',async()=>{
 const events=[usage(5,'1')],c=corpus([[0,0],[10,1]],events);
 Object.assign(c,{retainedUsageEvents:events.length,usageMetadataBytes:0,usageMetadataCapacity:events.length,
  coveredAt:{startAt:new Date(start).toISOString(),endAt:new Date(start+20*minute).toISOString()},
  usageMs:Float64Array.from(events,e=>Date.parse(e[0])),readUsageSlice:async(a,b)=>events.slice(a,b),
  metrics:()=>({}),finish:async()=>{},dispose:()=>{}});
 c.planAttribution.summary={latestPlanType:'plus',planTypes:['plus'],singlePlanComparisonEligible:true};
 const layer=await buildCalibrationLayer({calibrationCorpus:c,endMs:start+20*minute,generation:1,generationFingerprint:fingerprint});
 assert.equal(c.weeklyRateLimitSnapshots.length,0,'existing ownership transfer still releases inputs');
 assert.equal(layer.weeklyApiIntervals.status,'available');assert.equal(layer.weeklyApiIntervals.rows.length,1);
 assert.equal(layer.weeklyApiIntervals.rows[0].weeklyUsd,100);
});
const row=(a,b,value,segment=1)=>({startMs:start+a*minute,endMs:start+b*minute,weeklyUsd:value,segment,reason:null});
function integrate(rows,at,sigma){
 let weight=0,sum=0;
 for(const r of rows){const n=2000,h=(r.endMs-r.startMs)/n;
  for(let i=0;i<=n;i++){const z=(r.startMs+i*h-at)/(sigma*minute),w=Math.exp(-z*z/2)*h*(i===0||i===n?1:i%2?4:2)/3;weight+=w;sum+=w*r.weeklyUsd;}}
 return sum/weight;
}
test('time-integrated Gaussian agrees with independent Simpson integration for unequal spans and every sigma',()=>{
 const rows=[row(0,2,10),row(2,90,90),row(90,180,30)];const smooth=createWeeklyApiSmoother(rows);
 for(const sigma of [15,30,60,120,240])for(const min of [0,1,60,179,180]){
  const actual=smooth(start+min*minute,sigma);assert.ok(Math.abs(actual-integrate(rows,start+min*minute,sigma))<.00003);
  assert.ok(actual>=10&&actual<=90);
 }
 assert.equal(smooth(start+minute,0),10);
});
test('constant/single intervals and segment edges renormalize; gaps never bridge; range views share full segment',()=>{
 const a=[row(0,180,7)],f=createWeeklyApiSmoother(a);for(const sigma of [15,30,60,120,240]){
  assert.ok(Math.abs(f(start,sigma)-7)<1e-12);assert.ok(Math.abs(f(start+180*minute,sigma)-7)<1e-12);}
 const rows=[row(0,10,10),{...row(10,20,null),reason:'missing_usage'},row(20,30,100,2)];
 const g=createWeeklyApiSmoother(rows);assert.equal(g(start+15*minute,240),null);assert.equal(g(start+31*minute,240),null);
 assert.ok(Math.abs(g(start+9*minute,240)-10)<1e-10);assert.ok(Math.abs(g(start+21*minute,240)-100)<1e-10);
 assert.equal(intervalAt(rows,start+10*minute).reason,'missing_usage');assert.throws(()=>g(start,5));
 assert.throws(()=>createWeeklyApiSmoother([row(0,10,1),row(5,20,2)]));
 const full=createWeeklyApiSmoother([row(0,50,10),row(50,150,100)]);
 assert.equal(full(start+100*minute,30),full(start+100*minute,30));
});
test('millisecond intervals survive a wide Gaussian kernel without CDF cancellation',()=>{
 const rows=[{...row(0,1,100),endMs:start+1},{...row(0,1,900),startMs:start+1,endMs:start+3}];
 const smooth=createWeeklyApiSmoother(rows);
 for(const sigma of [15,30,60,120,240])assert.ok(Math.abs(smooth(start+1.5,sigma)-(100+2*900)/3)<1e-8);
});
