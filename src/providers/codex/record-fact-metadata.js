// Transient decoder-owned annotations. JSON input cannot forge these bindings.
// In particular local cwd never becomes part of a serializable public fact.
const annotations = new WeakMap();
export function bindCodexRecordMetadata(target, value) {
  annotations.set(target, Object.freeze(value));
  return target;
}
export function codexRecordMetadata(target) {
  return target && typeof target === 'object' ? annotations.get(target) ?? null : null;
}
export function codexLocalContextFor(target) {
  if (target === null || typeof target !== 'object' || Array.isArray(target)) return null;
  return codexRecordMetadata(target)?.localContext ?? {};
}
export function codexCollectorToolClassFor(target) {
  return codexRecordMetadata(target)?.collectorToolClass ?? 'unknown';
}

// Export supplies the keyed projector. A raw unrecognized model label never
// becomes a serializable fact or a durable checkpoint value.
export function projectCodexModelDeclaration(target, projector) {
  const metadata = codexRecordMetadata(target);
  if (!metadata || !Object.hasOwn(metadata, 'modelSubject') || metadata.modelSubject === null) return undefined;
  if (typeof projector !== 'function') throw new TypeError('codex_model_projection_invalid');
  let result;
  try { result = projector(typeof metadata.modelSubject === 'string' ? metadata.modelSubject : null); }
  catch { throw new TypeError('codex_model_projection_invalid'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)
      || Object.keys(result).sort().join(',') !== 'modelFingerprint,modelId,modelRecognition'
      || typeof result.modelId !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(result.modelId)
      || !['recognized', 'unrecognized', 'missing'].includes(result.modelRecognition)
      || !(result.modelFingerprint === null || /^model:v1:[a-f0-9]{64}$/u.test(result.modelFingerprint))) {
    throw new TypeError('codex_model_projection_invalid');
  }
  return { modelId: result.modelId, modelRecognition: result.modelRecognition, modelFingerprint: result.modelFingerprint };
}
