// Reviewed identity vocabulary, not a claim that a model is selectable in Codex
// or that a particular account has access. Prices and entitlement are separate.
// The published identities match the accounting package's reviewed text-model
// cards; synthetic provider-tool cards are deliberately excluded. Explicit
// aliases retain their own identity even when a caller shares a price card.
export const REVIEWED_MODEL_CATALOG_VERSION = "reviewed-model-catalog-2026-12-14.1";

// Append identities to preserve enum positions. Each row must explicitly specify
// a positive performance rank (lower first) or null for no performance report.
// Eligibility is independent of pricing and allowance track.
const reviewedOpenAiModelRows = [
  ["codex-auto-review", "Codex Auto-review", null, "assumed_alias", "gpt-5.4"],
  ["gpt-4-turbo-2024-04-09", "GPT-4 Turbo (2024-04-09)", 330],
  ["gpt-4.1", "GPT-4.1", 270],
  ["gpt-4.1-mini", "GPT-4.1 Mini", 280],
  ["gpt-4.1-nano", "GPT-4.1 Nano", 290],
  ["gpt-4o", "GPT-4o", 300],
  ["gpt-4o-2024-05-13", "GPT-4o (2024-05-13)", 320],
  ["gpt-4o-mini", "GPT-4o Mini", 310],
  ["gpt-5", "GPT-5", 240],
  ["gpt-5-codex", "GPT-5 Codex", 220],
  ["gpt-5-mini", "GPT-5 Mini", 250],
  ["gpt-5-nano", "GPT-5 Nano", 260],
  ["gpt-5-pro", "GPT-5 Pro", 230],
  ["gpt-5.1", "GPT-5.1", 210],
  ["gpt-5.1-codex", "GPT-5.1 Codex", 190],
  ["gpt-5.1-codex-mini", "GPT-5.1 Codex Mini", 200],
  ["gpt-5.2", "GPT-5.2", 170],
  ["gpt-5.2-codex", "GPT-5.2 Codex", 160],
  ["gpt-5.2-pro", "GPT-5.2 Pro", 165],
  ["gpt-5.3-codex", "GPT-5.3 Codex", 150],
  ["gpt-5.3-codex-spark", "GPT-5.3 Codex Spark", 140, "unpriced", null],
  ["gpt-5.4", "GPT-5.4", 120],
  ["gpt-5.4-mini", "GPT-5.4 Mini", 130],
  ["gpt-5.4-nano", "GPT-5.4 Nano", 135],
  ["gpt-5.4-pro", "GPT-5.4 Pro", 125],
  ["gpt-5.5", "GPT-5.5", 110],
  ["gpt-5.5-codex", "GPT-5.5 Codex", 105, "assumed_alias", "gpt-5.5"],
  ["gpt-5.5-pro", "GPT-5.5 Pro", 115],
  ["gpt-5.6-luna", "GPT-5.6 Luna", 100],
  ["gpt-5.6-sol", "GPT-5.6 Sol", 90],
  ["gpt-5.6-sol-wm", "GPT-5.6 Sol Work Mode", 95, "assumed_alias", "gpt-5.6-sol"],
  ["gpt-5.6-terra", "GPT-5.6 Terra", 80],
  ["gpt-6-astra", "GPT-6 Astra", 30],
  ["o1", "o1", 390],
  ["o1-pro", "o1 Pro", 380],
  ["o3", "o3", 360],
  ["o3-mini", "o3 Mini", 370],
  ["o3-pro", "o3 Pro", 350],
  ["o4-mini", "o4 Mini", 340],
  ["gpt-6-sol", "GPT-6 Sol", 60],
  ["gpt-6-luna", "GPT-6 Luna", 70],
  ["gpt-6.1-astra", "GPT-6.1 Astra (forecast)", null, "unpriced", null],
  ["gpt-6.1-sol", "GPT-6.1 Sol", 40],
  ["gpt-5.1-codex-max", "GPT-5.1 Codex Max", 180],
  ["gpt-6.1-terra", "GPT-6.1 Terra", 50],
  ["gpt-6.2-sol", "GPT-6.2 Sol", 20],
  ["gpt-6.2-astra", "GPT-6.2 Astra", 10],
  ["gpt-6.3-astra", "GPT-6.3 Astra", 5],
];

export const REVIEWED_MODEL_CATALOG = Object.freeze(
  reviewedOpenAiModelRows.map(([id, label, , pricingStatus = "published", priceModelId = id]) => Object.freeze({
    id, label, provider: "openai_codex",
    allowanceTrack: id === "gpt-5.3-codex-spark" ? "spark" : "primary",
    pricingStatus, priceModelId,
  })),
);

function performanceModelIds() {
  const ranked = new Map();
  for (const [id, , rank] of reviewedOpenAiModelRows) {
    if (rank === null) continue;
    if (!Number.isSafeInteger(rank) || rank <= 0 || ranked.has(rank)) {
      throw new Error("Missing, invalid or duplicate performance rank");
    }
    ranked.set(rank, id);
  }
  return Object.freeze([...ranked].sort(([a], [b]) => a - b).map(([, id]) => id));
}

export const CODEX_PERFORMANCE_MODEL_IDS = performanceModelIds();

export const REVIEWED_CODEX_MODEL_IDS = Object.freeze(
  REVIEWED_MODEL_CATALOG.filter((entry) => entry.provider === "openai_codex").map((entry) => entry.id),
);

const reviewedModelById = new Map(REVIEWED_MODEL_CATALOG.map((entry) => [entry.id, entry]));

// Never pass a custom/raw identity through to telemetry or presentation.
export function reviewedModelIdentity(value) {
  if (typeof value !== "string" || value.length > 80) return null;
  return reviewedModelById.get(value.toLowerCase()) ?? null;
}

// Requested API effort is not effective effort, configuration-update evidence,
// or proof of cache compatibility. Codex Astra Ultra requests xhigh and enables
// delegation; legacy reviewed Codex models retain the existing Ultra -> Max
// request mapping. Unknown/custom identities cannot inherit that equivalence.
// Upstream source: openai/codex 5cc1c94b8e3226c5a343b2f4fe77bf0585234f50,
// codex-rs/core/src/client.rs and codex-rs/models-manager/models.json.
export function codexRequestReasoningEffort(modelId, effort) {
  if (!["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "unknown"].includes(effort)) return null;
  if (effort !== "ultra") return effort;
  const model = reviewedModelIdentity(modelId);
  if (model?.provider !== "openai_codex") return effort;
  if (["gpt-6.1-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"].includes(model.id)) return effort;
  return model.id === "gpt-6-astra" ? "xhigh" : "max";
}

// A matching API effort alone does not imply matching cache configuration.
// Astra Ultra also enables proactive delegation, so keep it distinct from
// ordinary xhigh for continuity comparisons even though both request xhigh.
export function codexCacheReasoningConfiguration(modelId, effort) {
  const requested = codexRequestReasoningEffort(modelId, effort);
  return requested !== null && effort === "ultra"
      && reviewedModelIdentity(modelId)?.id === "gpt-6-astra"
    ? "ultra" : requested;
}
