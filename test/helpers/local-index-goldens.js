import { writeInitialProtectedFixtureFile } from "./windows-owner-only-fixture.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { refreshLocalIndex } from "../../src/local-index-refresh.js";
import {
  buildCalibrationLayer,
  openLocalIndexCalibrationCorpus,
} from "../../src/local-index-calibration.js";
import { readLocalIndexReport } from "../../src/local-index-report.js";
import { openLocalIndexStore, withReadSnapshot } from "../../src/local-index-store.js";
import { readLocalIndexWorkUsage } from "../../src/local-index-work-usage.js";
import { createWorkspace } from "./local-index-facts.js";
import { deriveCodexTransitionSeriesCooperatively } from "../../src/codex-transition-miner.js";
import { projectBoundedWeeklyCalibrationSummary } from "../../src/reporting/index.js";
import { cacheImpactPricingOracle, priceOracleEvent, readPricingOracleFacts,
  reportSpeedOracle, workPricingOracle } from "./local-index-pricing-oracle.js";

// Golden outputs of the shipping (v1) implementation at commit cf94e9a8, over
// one committed synthetic corpus. They were generated once, while that
// implementation existed, so the successor keeps being held to it after the
// implementation is removed. Everything here is derived from the content-free
// generator; nothing private is involved.

export const GOLDEN_CORPUS = Object.freeze({
  variety: true,
  files: 90,
  events: 9_000,
  days: 49,
  seed: 101,
  fillerBytesPerEvent: 0,
  quotaRate: 1,
  endAt: "2026-09-01T00:00:00.000Z",
});
export const GOLDEN_END_MS = Date.parse(GOLDEN_CORPUS.endAt);
export const GOLDEN_CLOCKS = Object.freeze([
  ["after-the-corpus", GOLDEN_END_MS + 3_600_000],
  ["unaligned-inside", GOLDEN_END_MS - 9 * 86_400_000 - 11 * 60_000 - 4_321],
]);
export const GOLDEN_LEDGER = Object.freeze([
  { mode: "fast", firstSeenAt: "2026-08-02T05:00:00.000Z", lastSeenAt: "2026-08-12T07:30:00.123Z" },
  { mode: "standard", firstSeenAt: "2026-08-15T01:15:00.000Z", lastSeenAt: "2026-08-24T21:00:00.000Z" },
]);
export const GOLDEN_LIMITS = Object.freeze({
  usageEvents: 750_000, weeklySnapshots: 750_000, combinedInputs: 1_500_000,
  retainedBytes: 320 * 1024 * 1024,
});

/**
 * The device salt roots every local digest, so the goldens pin one. It is a
 * fixed public constant: this index holds only synthetic, content-free data.
 */
export function pinGoldenSalt(workspace) {
  const publish = process.platform === "win32" ? writeInitialProtectedFixtureFile : writeFileSync;
  publish(
    workspace.secretFile,
    // This historical input predates the product rename. Changing the text
    // changes every work identity even if production derivation stays correct.
    createHash("sha256").update("tibotattle local index goldens").digest(),
    { mode: 0o600, flag: "wx" },
  );
}

/** Key order is not part of the meaning of an object. */
const canonicalText = (value) => JSON.stringify(value, (key, item) => (
  item !== null && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((name) => [name, item[name]]))
    : item));
const digest = (value) => createHash("sha256").update(canonicalText(value)).digest("hex");

// Independent fixture oracle: read only the generated raw quota windows.
// Do not call the parser, quota normalizer, corpus reader or transition miner.
// Inline copied prefixes end at this generator's first own turn_context.
function rawGoldenWindowOccurrences(workspace, endMs, duration) {
  const rows = [];
  let copiedPrefixRows = 0;
  let invalidSiblingWindowOccurrences = 0;
  for (const [source, path] of workspace.receipt.sources.entries()) {
    let own = false;
    let offset = 0;
    for (const line of readFileSync(path, "utf8").trimEnd().split("\n")) {
      offset += Buffer.byteLength(line) + 1;
      const record = JSON.parse(line);
      if (record.type === "turn_context") own = true;
      if (record.type !== "event_msg" || record.payload?.type !== "token_count") continue;
      const limits = record.payload.rate_limits;
      const at = Date.parse(record.timestamp);
      if (limits?.limit_id !== "codex" || !Number.isSafeInteger(at) || at > endMs) continue;
      const complete = [limits.primary, limits.secondary].filter(Boolean).every(window =>
        Number.isSafeInteger(window.window_minutes) && window.window_minutes > 0
        && Number.isSafeInteger(window.resets_at) && window.resets_at > 0
        && Number.isFinite(window.used_percent) && window.used_percent >= 0 && window.used_percent <= 100);
      for (const [slotOrder, slot] of ["primary", "secondary"].entries()) {
        const window = limits[slot];
        if (window?.window_minutes !== duration || !Number.isSafeInteger(window.resets_at)
            || window.resets_at <= 0 || !Number.isFinite(window.used_percent)
            || window.used_percent < 0 || window.used_percent > 100) continue;
        if (!own) { copiedPrefixRows++; continue; }
        if (!complete) { invalidSiblingWindowOccurrences++; continue; }
        rows.push({ source, offset, slotOrder, at, plan: limits.plan_type,
          reset: window.resets_at, used: window.used_percent });
      }
    }
  }
  rows.sort((a, b) => a.at - b.at || a.source - b.source || a.offset - b.offset || a.slotOrder - b.slotOrder);
  return { rows, copiedPrefixRows, invalidSiblingWindowOccurrences };
}

// Group complete streams first, then enumerate runs, independently of the
// production streaming/pending-endpoint implementation. A run retains its
// first and last raw occurrence, or one occurrence when they are identical.
function quotaRunEndpoints(rows, perSource) {
  const streams = new Map();
  for (const row of rows) {
    const key = JSON.stringify([...(perSource ? [row.source] : []), row.plan, row.reset]);
    if (!streams.has(key)) streams.set(key, []);
    streams.get(key).push(row);
  }
  const endpoints = [];
  for (const stream of streams.values()) {
    for (let start = 0; start < stream.length;) {
      let end = start + 1;
      while (end < stream.length && stream[end].used === stream[start].used) end++;
      endpoints.push(stream[start]);
      if (end > start + 1) endpoints.push(stream[end - 1]);
      start = end;
    }
  }
  return endpoints;
}

function goldenWindowOccurrenceEvidence(workspace, database, endMs, duration) {
  const { rows, copiedPrefixRows, invalidSiblingWindowOccurrences } = rawGoldenWindowOccurrences(workspace, endMs, duration);
  // This fixture moves only forward from Plus to Pro. An ABA plan history
  // would need independent epoch grouping rather than these complete streams.
  for (const source of new Set(rows.map(row => row.source))) {
    const plans = rows.filter(row => row.source === source).map(row => row.plan);
    assert.ok(plans.every((plan, index) => ['plus', 'pro'].includes(plan)
      && !(plan === 'plus' && plans[index - 1] === 'pro')), 'golden plan evidence never returns to an earlier plan');
  }
  const sourceByPath = new Map(workspace.receipt.sources.map((path, source) => [path, source]));
  const committed = database.prepare(`
    SELECT s.path, q.source_offset offset, q.slot_order slotOrder,
           q.observed_at_ms at, q.plan_type plan, q.resets_at_ms / 1000 reset, q.used_percent used
    FROM quota_occurrence q JOIN source s ON s.id = q.source_id
    WHERE q.limit_id = 'codex' AND q.admission = 'admitted' AND q.duration_mins = ?
      AND q.resets_at_ms IS NOT NULL AND q.used_percent IS NOT NULL
      AND q.source_offset <= s.scanned_bytes AND q.observed_at_ms <= ?`).all(duration, endMs)
    .map(({ path, ...row }) => ({ ...row, source: sourceByPath.get(path) }));
  assert.ok(committed.every(row => Number.isSafeInteger(row.source)), 'every committed source belongs to the pinned fixture');
  const values = items => items.map(({ source, offset, slotOrder, at, plan, reset, used }) =>
    JSON.stringify([source, offset, slotOrder, at, plan, reset, used])).sort();
  assert.equal(committed.length, rows.length, 'committed occurrence count equals raw valid own-source fixture windows');
  assert.equal(digest(values(committed)), digest(values(rows)), 'every committed occurrence and source position matches the raw fixture');
  const sourceEndpoints = quotaRunEndpoints(rows, true);
  const globalEndpoints = quotaRunEndpoints(rows, false);
  const origin = row => JSON.stringify([row.source, row.offset, row.slotOrder]);
  const sourceOrigins = new Set(sourceEndpoints.map(origin)), globalOrigins = new Set(globalEndpoints.map(origin));
  return {
    rawOccurrences: rows.length, copiedPrefixRows, invalidSiblingWindowOccurrences,
    sourceRunEndpoints: sourceEndpoints.length, globalRunEndpoints: globalEndpoints.length,
    sourceOnlyEndpoints: [...sourceOrigins].filter(key => !globalOrigins.has(key)).length,
    globalOnlyEndpoints: [...globalOrigins].filter(key => !sourceOrigins.has(key)).length,
    distinctSourceWindows: new Set(rows.map(row => JSON.stringify([row.source, row.plan, row.reset]))).size,
    rawDigest: digest(values(rows)),
  };
}

/** Large series are held as a digest plus enough to see what moved. */
function series(rows, pick) {
  return {
    count: rows.length,
    first: rows.length === 0 ? null : pick(rows[0]),
    last: rows.length === 0 ? null : pick(rows.at(-1)),
    digest: digest(rows),
  };
}

const MONEY_KEYS = new Set(["apiPriceEquivalentUsd", "costUsd"]);

/** Key-sorted copy of a value with every money figure moved into `sink`. */
function withoutMoney(value, sink) {
  if (Array.isArray(value)) return value.map((item) => withoutMoney(item, sink));
  if (value === null || typeof value !== "object") return value;
  const copy = {};
  for (const key of Object.keys(value).sort()) {
    if (MONEY_KEYS.has(key) && typeof value[key] === "number") {
      sink.push(value[key]);
      copy[key] = "$";
    } else {
      copy[key] = withoutMoney(value[key], sink);
    }
  }
  return copy;
}

/**
 * A series whose rows carry money: the digest covers everything but the money,
 * which is held beside it in traversal order so it can be compared within the
 * sanctioned float-rounding tolerance.
 */
function moneySeries(rows, pick) {
  const money = [];
  const canonical = withoutMoney(rows, money);
  return {
    count: rows.length,
    first: rows.length === 0 ? null : pick(rows[0]),
    last: rows.length === 0 ? null : pick(rows.at(-1)),
    digest: digest(canonical),
    apiPriceEquivalentUsd: money,
  };
}

const CONDENSE_BYTES = 1_500;

// The only aggregate-only outputs in the pinned corpus. One atomic output
// price changes each observation from partially priced to fully priced.
const COMBINED_OUTPUTS = [
  { at: "2026-07-18T08:47:45.511Z", model: "gpt-5.6-sol", tokens: 2121, usd: "0.06363",
    card: "openai:gpt-5.6-sol:standard:short-through-2026-08-20:official-observed-2026-08-30",
    speed: "unknown", surface: "cli_exec", agentScope: "root" },
  { at: "2026-08-17T08:07:29.925Z", model: "gpt-5.5", tokens: 3322, usd: "0.09966",
    card: "openai:gpt-5.5:standard:short:official-observed-2026-08-30",
    speed: "unknown", declared: "standard", surface: "scheduled_task", agentScope: "automation" },
  { at: "2026-08-28T05:11:47.084Z", model: "gpt-5.5", tokens: 1058, usd: "0.03174", fastUsd: "0.07935",
    card: "openai:gpt-5.5:standard:short:official-observed-2026-08-30",
    speed: "fast", surface: "subagent", agentScope: "subagent" },
];

function assertCombinedOutputBasis(facts) {
  const rows = facts.filter(row => row.tokens_out_combined !== null
    && (row.tokens_out_text === null || row.tokens_out_reasoning === null));
  assert.deepEqual(rows.map(row => [new Date(row.observed_at_ms).toISOString(), row.model,
    row.tokens_out_combined, row.speed]), COMBINED_OUTPUTS.map(({ at, model, tokens, speed }) => [at, model, tokens, speed]));
  for (const [index, row] of rows.entries()) {
    const change = COMBINED_OUTPUTS[index];
    const { price } = priceOracleEvent(row, "standard");
    const output = price.components.find(component => component.name === "output_combined_tokens");
    assert.equal(price.coverageStatus, "fully_priced");
    assert.equal(output?.priceCardId, change.card);
    assert.equal(output?.costUsd, change.usd);
    assert.equal(priceOracleEvent(row, "standard", { historicalCombinedOutput: true }).price.coverageStatus, "partially_priced");
    if (change.fastUsd) {
      const { price: fast } = priceOracleEvent(row, "fast");
      assert.equal(fast.components.find(component => component.name === "output_combined_tokens")?.costUsd, change.fastUsd);
    }
  }
  return new Set(rows);
}

function withoutExactUsd(value, delta) {
  const nanos = (usd) => {
    assert.match(usd, /^\d+(?:\.\d{1,9})?$/u);
    const [whole, decimal = ""] = usd.split(".");
    return BigInt(whole + decimal.padEnd(9, "0"));
  };
  const remainder = nanos(value) - nanos(delta);
  assert.ok(remainder >= 0n);
  const digits = String(remainder).padStart(10, "0");
  const decimal = digits.slice(-9).replace(/0+$/u, "");
  return decimal === "" ? digits.slice(0, -9) : `${digits.slice(0, -9)}.${decimal}`;
}

// Put the three measured deltas on the frozen Standard basis before the
// historical projection hashes the timeline. All other fields stay in the
// comparison, including every amount and coverage count in unaffected rows.
function historicalCombinedOutputReport(report, nowMs) {
  const usage = structuredClone(report.usage);
  const timeline = { ...report.timeline, usage: structuredClone(report.timeline.usage) };
  const periodSpans = { "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, all: Infinity };
  for (const change of COMBINED_OUTPUTS) {
    const at = Date.parse(change.at);
    if (at > nowMs + 5 * 60_000) continue;
    const cost = Number(change.usd);
    const removeUsd = row => { row.apiPriceEquivalentUsd = Number((row.apiPriceEquivalentUsd - cost).toFixed(6)); };
    const restoreCoverage = row => {
      row.pricingCoverage.fullyPricedEvents -= 1;
      row.pricingCoverage.partiallyPricedEvents += 1;
    };
    const restoreCrossing = row => {
      removeUsd(row.speedWeighting[change.speed][change.model]);
      if (change.declared) removeUsd(row.declaredSpeedWeighting[change.declared][change.model]);
    };
    const restoreComponent = row => {
      const output = row.componentCosts.output_combined_tokens;
      output.pricedTokens -= change.tokens;
      output.unpricedTokens += change.tokens;
      output.costUsd = Number((output.costUsd - cost).toFixed(6));
    };
    for (const period of usage) {
      if (at < nowMs - periodSpans[period.id]) continue;
      removeUsd(period);
      period.apiPriceEquivalentUsdExact = withoutExactUsd(period.apiPriceEquivalentUsdExact, change.usd);
      const card = period.priceCardBreakdown.find(row => row.priceCardId === change.card);
      card.costUsd = withoutExactUsd(card.costUsd, change.usd);
      restoreComponent(period);
      restoreCoverage(period);
      restoreCrossing(period);
      for (const dimension of [period.bySpeed[change.speed], period.byApiServiceTier.unknown,
        period.bySurface[change.surface], period.byAgentScope[change.agentScope],
        period.byLineage.standalone, period.byReasoningEffort.unknown]) removeUsd(dimension);
      const models = new Set([...period.byModel, ...period.modelUsage]);
      for (const row of models) {
        if (row.model !== change.model) continue;
        removeUsd(row);
        restoreComponent(row);
      }
    }
    const bucket = timeline.usage.find(row => Date.parse(row.startAt) <= at && at < Date.parse(row.endAt));
    removeUsd(bucket);
    restoreCoverage(bucket);
    restoreCrossing(bucket);
  }
  return { ...report, usage, timeline };
}

/**
 * Cache impacts are derived by one shared analyzer over the same rows, so their
 * figures compare exactly: a large breakdown is held as a digest, while every
 * scalar and every small subtree stays readable.
 */
function condensePeriods(impact) {
  return {
    ...impact,
    periods: impact.periods.map((period) => Object.fromEntries(Object.entries(period)
      .map(([key, value]) => {
        if (value === null || typeof value !== "object") return [key, value];
        const text = canonicalText(value);
        return text.length <= CONDENSE_BYTES
          ? [key, value]
          : [key, { digest: createHash("sha256").update(text).digest("hex"), bytes: text.length }];
      }))),
  };
}

export function goldenReportView(report) {
  return JSON.parse(JSON.stringify({
    coveredAt: report.coveredAt,
    usageEvents: report.usageEvents,
    quotaObservations: report.quotaObservations,
    latestExportableRecordAt: report.latestExportableRecordAt,
    tools: report.tools,
    toolCoverageStatus: report.toolCoverageStatus,
    toolCoverageBlockReason: report.toolCoverageBlockReason,
    usage: report.usage,
    cacheSwitchImpact: condensePeriods(report.cacheSwitchImpact),
    cacheContinuityImpact: condensePeriods(report.cacheContinuityImpact),
    timeline: {
      bucketMinutes: report.timeline.bucketMinutes,
      coveredAt: report.timeline.coveredAt,
      usage: moneySeries(report.timeline.usage, (row) => [row.startAt, row.usageEvents]),
      sparkUsage: moneySeries(report.timeline.sparkUsage, (row) => [row.startAt, row.usageEvents]),
      quota: series(report.timeline.quota, (row) => [row.observedAt, row.usedPercent]),
      sparkQuota: series(report.timeline.sparkQuota, (row) => [row.observedAt, row.usedPercent]),
    },
  }));
}

export function goldenLayerView(layer) {
  const { usageMetadataBytes, estimatedRetainedBytes, ...input } = layer.weeklyCalibrationInput;
  void usageMetadataBytes;
  void estimatedRetainedBytes;
  return JSON.parse(JSON.stringify({
    weeklyCalibration: layer.weeklyCalibration,
    allowanceCapacityByScenario: layer.allowanceCapacityByScenario,
    fiveHourAllowanceCalibration: layer.fiveHourAllowanceCalibration,
    // The frozen golden predates explicit excluded intervals; its accounting
    // fields remain exact. New plan projections have independent regression tests.
    planScopedTimeline: Object.fromEntries(Object.entries(layer.planScopedTimeline).filter(([key]) => !["excludedIntervals", "observedQuota"].includes(key))),
    weeklyCalibrationInput: input,
  }));
}

export function goldenWorkView(work) {
  const periods = {};
  for (const [id, period] of Object.entries(work.periods)) {
    periods[id] = {
      fromMs: period.fromMs,
      toMs: period.toMs,
      scopes: period.scopes,
      snapshots: Object.fromEntries(Object.entries(period.snapshots).map(([scope, snapshot]) => {
        const cells = [...snapshot.cells].sort((left, right) => (
          left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
        return [scope, {
          cellCount: cells.length,
          cellsDigest: digest(cells),
          models: snapshot.models,
          threadCount: Object.keys(snapshot.display.threads).length,
          threadLookupDigest: digest(snapshot.threadLookup),
          familiesDigest: digest(snapshot.threadFamilies),
          totals: cells.reduce((sum, cell) => ({
            events: sum.events + cell.events,
            tokens: sum.tokens + (cell.tokens ?? 0),
            incomplete: sum.incomplete + cell.incompleteEvents,
            unpriced: sum.unpriced + cell.unpricedEvents,
          }), { events: 0, tokens: 0, incomplete: 0, unpriced: 0 }),
          excluded: snapshot.metadata.excludedAllowanceUpdates,
        }];
      })),
    };
  }
  return JSON.parse(JSON.stringify(periods));
}

/** Build the store for the golden corpus and read every view from it. */
export async function readGoldenViewsFromStore() {
  const workspace = createWorkspace(GOLDEN_CORPUS);
  try {
    pinGoldenSalt(workspace);
    const file = join(workspace.state, "v2.sqlite");
    await refreshLocalIndex({
      codexHome: workspace.codexHome, indexFile: file, secretFile: workspace.secretFile,
      workerCount: 1,
    });
    const database = openLocalIndexStore(file, { readOnly: true });
    try {
      const views = {
        corpus: workspace.receipt.digest,
        syntheticSalt: readFileSync(workspace.secretFile).toString("hex"),
        reports: {}, historicalStandardReports: {}, cacheImpactOracles: {}, layers: {}, standardCalibration: {}, historicalFastCalibration: {}, calibrationEvidence: {},
        work: {}, standardWork: {}, speedWork: {}, speedReports: {},
      };
      views.quotaOccurrenceEvidence = Object.fromEntries([300, 10080].map(duration => [duration,
        goldenWindowOccurrenceEvidence(workspace, database, GOLDEN_END_MS + 3_600_000, duration)]));
      const facts = readPricingOracleFacts(database);
      const historicalCombinedOutputs = assertCombinedOutputBasis(facts);
      for (const [name, nowMs] of GOLDEN_CLOCKS) {
        const report = withReadSnapshot(database, () => readLocalIndexReport(
          database, { nowMs, declaredSpeedBaselines: GOLDEN_LEDGER },
        ));
        views.reports[name] = goldenReportView(report);
        views.historicalStandardReports[name] = goldenReportView(historicalCombinedOutputReport(report, nowMs));
        const oracle = goldenReportView({ ...report, ...cacheImpactPricingOracle(database, nowMs, GOLDEN_LEDGER) });
        views.cacheImpactOracles[name] = {
          cacheSwitchImpact: oracle.cacheSwitchImpact,
          cacheContinuityImpact: oracle.cacheContinuityImpact,
        };
        views.work[name] = goldenWorkView(await readLocalIndexWorkUsage({
          database, indexFile: file, codexHome: workspace.codexHome,
          secretFile: workspace.secretFile, nowMs,
        }));
        const oracleOptions = { nowMs, codexHome: workspace.codexHome, secretFile: workspace.secretFile };
        views.standardWork[name] = goldenWorkView(await workPricingOracle(database, facts, {
          ...oracleOptions, standard: true, historicalProjectGrouping: true, historicalCombinedOutputs,
        }));
        views.speedWork[name] = goldenWorkView(await workPricingOracle(database, facts, oracleOptions));
        views.speedReports[name] = reportSpeedOracle(facts, nowMs, GOLDEN_LEDGER);
      }
      database.close();
      for (const [name, baselines] of [["no-ledger", []], ["ledger", GOLDEN_LEDGER]]) {
        const endMs = GOLDEN_END_MS + 3_600_000;
        const corpus = await openLocalIndexCalibrationCorpus({
          indexFile: file, endMs, limits: GOLDEN_LIMITS, declaredSpeedBaselines: baselines,
        });
        try {
          // This fixed corpus fits one bounded public miner invocation. Capture
          // the historical research input before the desktop build closes it;
          // neither a copied implementation nor a production test hook is needed.
          if (corpus.retainedUsageEvents > 10_000) throw new Error("Golden corpus exceeded its resident test bound");
          const series = await deriveCodexTransitionSeriesCooperatively({
            startAt: corpus.coveredAt.startAt, endAt: new Date(endMs).toISOString(),
            rawUsageEvents: await corpus.readUsageSlice(0, corpus.retainedUsageEvents),
            rateLimitSnapshots: corpus.weeklyRateLimitSnapshots,
            windowDurationMins: 10_080,
            includeSnapshotIntervals: false, includeNormalizedInputs: false,
            inputEncoding: "accounting_prepriced_compact_v3",
            planAttributionIndex: corpus.planAttribution.index,
          });
          const dataset = {
            attribution: corpus.planAttribution.summary,
            scope: { startAt: corpus.coveredAt.startAt, endAt: new Date(endMs).toISOString() },
            summary: { deduplicatedRateLimitSnapshotsByWindow: { 10080: series.deduplicatedSnapshotCount } },
            transitions: series.transitions,
          };
          const layer = await buildCalibrationLayer({
            calibrationCorpus: corpus, endMs, limits: GOLDEN_LIMITS,
            declaredSpeedBaselines: baselines,
            generation: "golden", generationFingerprint: "golden",
          });
          views.layers[name] = goldenLayerView(layer);
          views.standardCalibration[name] = projectBoundedWeeklyCalibrationSummary(dataset, {
            forcedCandidateId: "standard_api", composition: layer.weeklyCalibration.composition,
          });
          views.historicalFastCalibration[name] = projectBoundedWeeklyCalibrationSummary(dataset, {
            forcedCandidateId: "speed_upper",
          });
          views.calibrationEvidence[name] = {
            observedUltrafastEvents: facts.filter(row => row.speed === "ultrafast").length,
            unavailableLowerBoundaries: series.transitions.filter(row => row.lastPriorCumulativeQuotaWeightedLowerUsd === null
              || row.firstNextCumulativeQuotaWeightedLowerUsd === null).length,
          };
        } finally {
          corpus.dispose();
        }
      }
      return views;
    } finally {
      if (database.isOpen) database.close();
    }
  } finally {
    workspace.cleanup();
  }
}
