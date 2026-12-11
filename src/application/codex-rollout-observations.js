import { createCodexSshObservationProjector } from '../providers/codex/logs.js';

// The application composes provider semantics with a platform reader. Platform
// code sees only the injected callback and cannot acquire a second parser.
export function codexSshRolloutReaderOptions(configuration) {
  return { ...configuration, projectObservations: createCodexSshObservationProjector({
    modelIds: configuration.reviewedModelIds ?? [],
  }) };
}
