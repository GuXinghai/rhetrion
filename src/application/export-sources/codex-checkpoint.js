import { createCodexCheckpointProjection } from "../../providers/codex/logs.js";
import { CODEX_CHECKPOINT_SCAN_VERSION, stableJson } from "../../export/index.js";

// The application supplies export identities, state and I/O; the provider owns
// rollout interpretation and never imports the export/application surface.
export function createCodexCheckpointContext(configuration) {
  return createCodexCheckpointProjection({ ...configuration,
    CODEX_CHECKPOINT_SCAN_VERSION, stableJson });
}
