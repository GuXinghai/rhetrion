// Pure, bounded projections of diagnostic timing. No accounting totals.
const DAY = 86_400_000;
const MAX_MEASUREMENT = 1_000_000_000; // Upper bound of the timing snapshot in display units.
const SPEED_MODES = ['standard', 'fast', 'ultrafast'];
const LABELS = new Map([
  ['gpt-6.2-astra', 'GPT-6.2 Astra'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra'],
  ['gpt-6-luna', 'GPT-6 Luna'], ['gpt-6-sol', 'GPT-6 Sol'],
  ['gpt-5.6-luna', 'Luna'], ['gpt-5.6-terra', 'Terra'],
  ['gpt-6-astra', 'Astra'], ['gpt-5.6-sol', 'Sol'],
  ['gpt-5.5', 'GPT-5.5'], ['gpt-5.4', 'GPT-5.4'],
  ['gpt-5.4-mini', 'GPT-5.4 mini'], ['gpt-5.3-codex', 'GPT-5.3 Codex'],
  ['gpt-5.3-codex-spark', 'Spark'], ['gpt-5.2-codex', 'GPT-5.2 Codex'], ['gpt-5.2', 'GPT-5.2'],
]);
const count = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => count(n) && n > 0;
function tokensPerSecond(tokens, milliseconds) {
  // Compare before dividing so rounding cannot admit a value above the cap.
  if (!positive(tokens) || !positive(milliseconds) || tokens > milliseconds * (MAX_MEASUREMENT / 1000)) return null;
  return tokens / milliseconds * 1000;
}
const progress = value => value === null || value !== null && typeof value === 'object'
  && !Array.isArray(value) && Object.keys(value).length === 2
  && Object.hasOwn(value, 'checked') && Object.hasOwn(value, 'total')
  && count(value.checked) && count(value.total) && value.checked <= value.total;
function quantile(sorted, p) {
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}
function points(bins) {
  return [...bins].sort(([a], [b]) => a - b).map(([at, values]) => {
    values.sort((a, b) => a - b);
    const supported = values.length >= 5;
    return { at, n: values.length,
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      p10: supported ? quantile(values, .1) : null,
      p25: supported ? quantile(values, .25) : null,
      median: quantile(values, .5),
      p75: supported ? quantile(values, .75) : null,
      p90: supported ? quantile(values, .9) : null };
  });
}
function add(bins, at, value) {
  if (!bins.has(at)) bins.set(at, []);
  bins.get(at).push(value);
}
export function modelPerformanceWindowStart(period, now, rolling) {
  if (period === 'all') return 0;
  return Math.max(0, rolling || period === '1' ? now - Number(period) * DAY
    : Math.floor(now / DAY) * DAY - (Number(period) - 1) * DAY);
}

export function modelPerformanceProjection(rows, { period = 'all', speedMode = 'standard', now = Date.now(), historyProgress = null, rolling = false } = {}) {
  if (!['1', '7', '30', 'all'].includes(period) || !SPEED_MODES.includes(speedMode) || !count(now) || !Array.isArray(rows) || rows.length > 100000
      || !progress(historyProgress) || typeof rolling !== 'boolean')
    throw new Error('invalid_timing_projection');
  const known = rows.filter(r => r && LABELS.has(r.model) && count(r.at) && r.at <= now);
  const selected = known.filter(r => r.speed_mode === speedMode);
  const windowStart = modelPerformanceWindowStart(period, now, rolling);
  const excludedUnknownTurns = known.filter(r => !SPEED_MODES.includes(r.speed_mode)
    && r.at >= windowStart).length;
  const end = now;
  const start = period === 'all' ? (selected.length ? selected.reduce((min, r) => Math.min(min, r.at), now) : null)
    : windowStart;
  const interval = period === 'all' && start !== null && end - start > 366 * DAY ? 'week' : 'day';
  const size = interval === 'week' ? 7 * DAY : DAY;
  // Align weeks to Monday UTC; daily bins to midnight UTC.
  const anchor = interval === 'week' ? 4 * DAY : 0;
  const groups = new Map();
  for (const r of selected) {
    if (r.at < start) continue;
    if (!groups.has(r.model)) groups.set(r.model, { id: r.model, label: LABELS.get(r.model),
      turns: 0, speedTurns: 0, ttftTurns: 0, timedResponses: 0, toolFreeTurns: 0,
      speed: new Map(), latency: new Map(), toolFree: new Map() });
    const m = groups.get(r.model), at = Math.floor((r.at - anchor) / size) * size + anchor;
    m.turns++;
    const responseRate = ['receipt', 'legacy'].includes(r.sample_method) && positive(r.sample_responses)
      && count(r.sample_total_responses) && r.sample_responses <= r.sample_total_responses
      ? tokensPerSecond(r.sample_tokens, r.sample_duration) : null;
    // Each turn contributes one qualified speed. Full-turn timing can cover
    // a turn whose response timing cannot be published.
    const speed = responseRate ?? tokensPerSecond(r.tool_free_tokens, r.tool_free_duration);
    if (speed !== null) {
      m.speedTurns++;
      add(m.speed, at, speed);
      if (responseRate !== null) m.timedResponses += r.sample_responses;
      else { m.toolFreeTurns++; add(m.toolFree, at, speed); }
    }
    if (count(r.ttft) && r.ttft <= MAX_MEASUREMENT * 1000) {
      m.ttftTurns++;
      add(m.latency, at, r.ttft / 1000);
    }
  }
  return { schemaVersion: 6, method: 5, status: 'ready', collecting: false, stale: false,
    updatedAt: new Date(now).toISOString(), period, speedMode, excludedUnknownTurns, interval, start, end, historyProgress,
    models: [...LABELS.keys()].filter(id => groups.has(id)).map(id => {
      const { speed, latency, toolFree, ...m } = groups.get(id);
      return { ...m, speed: [{ method: 'speed', points: points(speed) }],
        ttft: points(latency), toolFree: points(toolFree) };
    }) };
}
