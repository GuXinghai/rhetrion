import { createCodexUsageProjection } from "./providers/codex/logs.js";
import { forEachRolloutLine, ROLLOUT_LINE_BYTES } from "./rollout-line-reader.js";

// Composition only: all provider parsing lives behind the reviewed facade.
const projection = createCodexUsageProjection({ forEachRolloutLine,
  rolloutLineBytes: ROLLOUT_LINE_BYTES });

export const {
  parseCompactionPrefix,
  rolloutContentQuarantineReason,
  canonicalComponents,
  rolloutContainsResponseUsage,
  salvagePartialTokenCount,
  ownObservedTier,
  inheritedTierSeed,
  extractRolloutUsage,
  resolveLogicalRolloutHeads,
  createLineageSnapshots,
  extractRolloutWorkContexts,
} = projection;
