import { reviewedModelIdentity } from "@app-usagemonitor/codex-catalog";

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const SERIES_KEY = /^[0-9a-f]{64}$/u;
const MAX_GROUPS = 256;
const SPEEDS = new Set(["standard", "fast", "ultrafast"]);
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const CREDIT = "estimatedUsageCreditsMicros";
const THREAD_COUNTERS = [CREDIT, "estimatedUsageUsdMicros", "nativeUsageUsdMicros"];
const GROUP_COUNTERS = [CREDIT, "netNewInputTokens", "cachedInputTokens", "inputTokens", "outputTokens", "totalTokens"];

const nonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const groupKey = ({ model, speed, reasoningEffort }) => JSON.stringify([model, speed, reasoningEffort]);

export function isCodexUsageThreadId(value) {
  return typeof value === "string" && THREAD_ID.test(value);
}

export function isCodexThreadUsageSeriesKey(value) {
  return typeof value === "string" && SERIES_KEY.test(value);
}

function readCounters(value, fields) {
  if (!value || !nonNegativeInteger(value[CREDIT])) return null;
  const counters = {};
  for (const field of fields) {
    const count = value[field] ?? null;
    if (count !== null && !nonNegativeInteger(count)) return null;
    counters[field] = count;
  }
  return counters;
}

function validDimensions({ model, speed, reasoningEffort }) {
  return (model === null || reviewedModelIdentity(model)?.provider === "openai_codex")
    && (speed === null || SPEEDS.has(speed)) && (reasoningEffort === null || EFFORTS.has(reasoningEffort));
}

function readGroups(groups) {
  if (!Array.isArray(groups) || groups.length > MAX_GROUPS) return null;
  const byKey = new Map();
  for (const group of groups) {
    const counters = readCounters(group, GROUP_COUNTERS);
    if (!counters) return null;
    const model = group.model ?? null;
    const speed = group.speed ?? null;
    const reasoningEffort = group.reasoningEffort ?? null;
    const normalized = { model, speed, reasoningEffort, counters };
    // A lossy mapping can collapse two distinct upstream groups into one.
    if (!validDimensions(normalized)) return null;
    const key = groupKey(normalized);
    if (byKey.has(key)) return null;
    byKey.set(key, normalized);
  }
  return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

function hasExactKeys(value, fields) {
  return value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === fields.length
    && fields.every((field) => Object.hasOwn(value, field) && value[field] !== undefined);
}

function validCounters(value, fields) {
  return hasExactKeys(value, fields) && nonNegativeInteger(value[CREDIT])
    && fields.every((field) => value[field] === null || nonNegativeInteger(value[field]));
}

/** Verify the allowlisted projection before its use in a durable checkpoint. */
export function isCodexThreadUsageProjection(value) {
  if (!hasExactKeys(value, ["status", "counters", "groups"]) || value.status !== "available"
    || !validCounters(value.counters, THREAD_COUNTERS)
    || !Array.isArray(value.groups) || value.groups.length > MAX_GROUPS) return false;
  let previousKey = null;
  for (const group of value.groups) {
    if (!hasExactKeys(group, ["model", "speed", "reasoningEffort", "counters"])
      || !validCounters(group.counters, GROUP_COUNTERS)
      || !validDimensions(group)) return false;
    const key = groupKey(group);
    if (previousKey !== null && key <= previousKey) return false;
    previousKey = key;
  }
  return true;
}

export function projectCodexThreadUsage(response, threadId) {
  const value = response?.threadUsage;
  if (value == null) return { status: "unavailable", reason: "thread_usage_missing" };
  if (!isCodexUsageThreadId(value.threadId) || value.threadId.toLowerCase() !== threadId.toLowerCase()) {
    return { status: "unavailable", reason: "thread_mismatch" };
  }
  const counters = readCounters(value, THREAD_COUNTERS);
  if (!counters) return { status: "unavailable", reason: "invalid_counters" };
  return { status: "available", counters, groups: readGroups(value.groups) };
}

function subtractCounters(before, after, fields) {
  const result = {};
  for (const field of fields) {
    const prior = before[field];
    const current = after[field];
    if (prior === null && current === null) {
      result[field] = null;
    } else if (nonNegativeInteger(prior) && nonNegativeInteger(current) && current >= prior) {
      result[field] = current - prior;
    } else {
      return null;
    }
  }
  return result;
}

/** Compare validated projections bound to the same protected source/account/thread epoch. */
export function diffCodexThreadUsage(previous, current) {
  if (!isCodexThreadUsageSeriesKey(current?.seriesKey)
    || !nonNegativeInteger(current.observedAtMs)
    || current.usage?.status !== "available") {
    return { status: "unavailable", reason: "sample_unavailable" };
  }
  if (previous == null) return { status: "baseline" };
  if (previous.seriesKey !== current.seriesKey || previous.usage?.status !== "available"
    || !nonNegativeInteger(previous.observedAtMs)) {
    return { status: "discontinuous", reason: "series_changed" };
  }
  if (current.observedAtMs < previous.observedAtMs) return { status: "out_of_order" };

  const beforeGroups = previous.usage.groups;
  const afterGroups = current.usage.groups;
  if (!beforeGroups || !afterGroups || beforeGroups.length !== afterGroups.length) {
    return { status: "discontinuous", reason: "group_membership_unproven" };
  }
  const counters = subtractCounters(previous.usage.counters, current.usage.counters, THREAD_COUNTERS);
  if (!counters) return { status: "discontinuous", reason: "counter_discontinuity" };
  const groups = [];
  for (const [index, group] of afterGroups.entries()) {
    const priorGroup = beforeGroups[index];
    if (groupKey(group) !== groupKey(priorGroup)) return { status: "discontinuous", reason: "group_membership_unproven" };
    const groupCounters = subtractCounters(priorGroup.counters, group.counters, GROUP_COUNTERS);
    if (!groupCounters) return { status: "discontinuous", reason: "counter_discontinuity" };
    if (hasIncrease(groupCounters)) groups.push({ ...group, counters: groupCounters });
  }
  const changed = hasIncrease(counters) || groups.length > 0;
  if (current.observedAtMs === previous.observedAtMs) {
    return changed ? { status: "discontinuous", reason: "conflicting_timestamp" } : { status: "duplicate" };
  }
  if (!changed) return { status: "unchanged" };
  return { status: "changed", fromMs: previous.observedAtMs, throughMs: current.observedAtMs, counters, groups };
}

function hasIncrease(counters) {
  return Object.values(counters).some((value) => value > 0);
}
