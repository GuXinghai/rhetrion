import { createHash } from 'node:crypto';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_VALUE = new RegExp(`^${UUID}$`, 'iu');
const NAME = new RegExp(`^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${UUID})(?:_(${UUID}))?\\.jsonl(\\.zst)?$`, 'iu');
const PROJECTABLE = /^[!-~]{1,256}$/u;

export function normalizeCodexIdentity(value) {
  return typeof value === 'string' && UUID_VALUE.test(value) ? value.toLowerCase() : value;
}

export function codexSessionMetaIdentity(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const stable = typeof payload.id === 'string' && payload.id.length > 0 ? payload.id : null;
  const old = typeof payload.session_id === 'string' && payload.session_id.length > 0 ? payload.session_id : null;
  return normalizeCodexIdentity(stable ?? old);
}

// Filename binding is supplied by the held-source adapter, never a payload flag.
// The first UUID is the thread; the optional suffix is the immutable rollout.
export function parseCodexRolloutFilename(path) {
  if (typeof path !== 'string') return null;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  const match = NAME.exec(name);
  return match === null ? null : Object.freeze({
    threadId: match[2].toLowerCase(), rolloutId: (match[3] ?? match[2]).toLowerCase(),
    replacement: match[3] !== undefined, compressed: match[4] !== undefined,
  });
}

export function codexSourceOwnerFromPath(path) {
  return parseCodexRolloutFilename(path)?.threadId ?? null;
}

// Preserve existing cross-local/SSH namespaces and the local-only fallback.
export function projectedCodexIdentity(kind, value) {
  if (!PROJECTABLE.test(value)) return value;
  const normalized = kind === 'thread' ? normalizeCodexIdentity(value) : value;
  return createHash('sha256').update(`codex-ssh-${kind}/v1\0`).update(normalized).digest('hex');
}

export function codexResponseIdentitySubject(thread, response) {
  // Identity bytes deliberately retain raw pair spelling for historical keys.
  return JSON.stringify([thread, response]);
}

export function codexResponseIdentity(thread, response) {
  return createHash('sha256').update('codex-response-usage/v1\0')
    .update(codexResponseIdentitySubject(thread, response)).digest('hex');
}
