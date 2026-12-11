import { createParser, createToolFreeParser, digest, METHOD, TOOL_FREE_METHOD, MAX_STATE_BYTES, INFERENCE_TIMING_PARSER_VERSION, codexSourceOwnerFromPath } from '../providers/codex/logs.js';
import { modelPerformanceProjection, modelPerformanceWindowStart } from '../reporting/index.js';

// Composition contract: the application selects diagnostic semantics; the
// companion supplies the private local storage adapter.
export function createModelPerformanceContext({ openStore, compressedReader = null }) {
  return {
    parserVersion: INFERENCE_TIMING_PARSER_VERSION,
    open: directory => openStore(directory, { createParser, digest, METHOD, MAX_STATE_BYTES,
      parserVersion: INFERENCE_TIMING_PARSER_VERSION, compressedReader, sourceOwnerFromPath: codexSourceOwnerFromPath }),
    openSupplement: (directory, correlationKey) => openStore(directory, {
      createParser: createToolFreeParser, digest, METHOD: TOOL_FREE_METHOD, MAX_STATE_BYTES, correlationKey,
      parserVersion: INFERENCE_TIMING_PARSER_VERSION, compressedReader, sourceOwnerFromPath: codexSourceOwnerFromPath,
    }),
    project: modelPerformanceProjection,
    windowStart: modelPerformanceWindowStart,
  };
}
