import { canonicalRateLimitSnapshot, extractToolObservations, classifyToolCall } from './log-normalization.js';
import { classifySessionSurface } from './surface-classification.js';
import { bindCodexRecordMetadata, codexRecordMetadata } from './record-fact-metadata.js';

const TOKENS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
const TOP = new Set(['session_meta', 'turn_context', 'event_msg', 'token_usage_record', 'response_item', 'compacted']);
const EVENTS = new Set(['thread_settings_applied', 'task_started', 'task_complete', 'turn_aborted',
  'token_count', 'item_completed', 'agent_message', 'user_message', 'model_reroute', 'thread_goal_updated']);
const ITEMS = new Set(['Reasoning', 'AgentMessage', 'UserMessage']);
const RESPONSES = new Set(['reasoning', 'message', 'function_call', 'custom_tool_call', 'function_call_output',
  'custom_tool_call_output', 'compaction', 'agent_message', 'web_search_call', 'file_search_call',
  'code_interpreter_call', 'shell_call', 'computer_call', 'mcp_call', 'apply_patch_call', 'local_shell_call']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, maximum = 256) => typeof value === 'string' && value.length <= maximum
  && !/[\u0000-\u001f\u007f]/u.test(value) ? value : value === null ? null : false;
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : value === null ? null : false;
const classification = value => value === null ? null : typeof value === 'string'
  && /^[A-Za-z0-9._:-]{1,256}$/u.test(value) ? value : false;

function copy(target, source, key, project = text) {
  if (Object.hasOwn(source, key)) target[key] = project(source[key]);
}
function modelSubject(source) {
  return Object.hasOwn(source, 'model') ? { modelSubject: typeof source.model === 'string'
    || source.model === null ? source.model : false } : {};
}
function counts(value) {
  if (!object(value)) return value === null ? null : false;
  const result = {};
  for (const key of TOKENS) copy(result, value, key, number);
  return result;
}
function settings(value, localContext) {
  if (!object(value)) return value === null ? null : false;
  const result = {};
  const metadata = modelSubject(value);
  for (const key of ['model', 'effort', 'reasoning_effort']) copy(result, value, key, classification);
  for (const key of ['thread_id', 'turn_id']) copy(result, value, key);
  copy(result, value, 'thread_settings', nested => {
    if (!object(nested)) return nested === null ? null : false;
    const identity = {};
    copy(identity, nested, 'thread_id');
    return identity;
  });
  copy(result, value, 'service_tier', value => value === null ? null
    : typeof value === 'string' && /^[A-Za-z0-9._:-]{1,64}$/u.test(value) ? value : false);
  if (localContext) {
    const cwd = {};
    copy(cwd, value, 'cwd', value => typeof value === 'string' && value.length <= 4096
      && !/[\u0000-\u001f\u007f]/u.test(value) ? value : null);
    metadata.localContext = cwd;
  }
  return bindCodexRecordMetadata(result, metadata);
}
function receipt(value) {
  if (!object(value)) return value === null ? null : false;
  const result = {};
  for (const key of ['thread_id', 'turn_id', 'response_id']) copy(result, value, key);
  for (const key of ['usage', 'turn_token_usage', 'thread_token_usage']) copy(result, value, key, counts);
  return result;
}

// The only general rollout JSON boundary. Returned records contain observations,
// never prompt, response, tool arguments, paths or unknown upstream properties.
// Shape compatibility permits existing projections to migrate without rekeying.
export function decodeCodexFactRecord(record, { localContext = false } = {}) {
  if (codexRecordMetadata(record)?.decoded === true) return record;
  if (!object(record)) return { type: 'invalid', timestamp: null, payload: null };
  const type = TOP.has(record.type) ? record.type : 'other';
  const result = { type };
  copy(result, record, 'timestamp', value => text(value, 64));
  copy(result, record, 'ordinal', number);
  const p = record.payload;
  if (!object(p)) { result.payload = p === null ? null : false; return result; }
  let out = {};
  if (type === 'session_meta') {
    for (const key of ['id', 'session_id', 'forked_from_id', 'parent_thread_id', 'history_mode']) copy(out, p, key);
    // Preserve categorical admission without carrying arbitrary provider labels.
    copy(out, p, 'model_provider', value => typeof value === 'string'
      ? value === 'openai' ? 'openai' : value.trim() ? 'other' : '' : value === null ? null : false);
    copy(out, p, 'auth_mode', value => ['apikey', 'api_key', 'chatgpt', 'chatgpt_auth_tokens'].includes(value) ? value : 'other');
    copy(out, p, 'billing_surface', value => ['openai_api', 'chatgpt_subscription'].includes(value) ? value : 'unknown');
    copy(out, p, 'history_base', value => {
      if (!object(value)) return value === null ? null : false;
      const base = {};
      copy(base, value, 'thread_id');
      copy(base, value, 'end_ordinal_exclusive', number);
      copy(base, value, 'end_byte_offset', number);
      return base;
    });
    bindCodexRecordMetadata(out, { surfaceClassification: classifySessionSurface(p),
      ...(localContext ? { localContext: (() => {
        const value = {};
        copy(value, p, 'cwd', x => typeof x === 'string' && x.length <= 4096
          && !/[\u0000-\u001f\u007f]/u.test(x) ? x : null);
        return value;
      })() } : {}) });
  } else if (type === 'turn_context') {
    out = settings(p, localContext);
  } else if (type === 'token_usage_record') {
    out = receipt(p);
  } else if (type === 'compacted') {
    copy(out, p, 'compaction_response_id');
    copy(out, p, 'latest_token_usage_record', receipt);
    copy(out, p, 'resume_metadata', value => !object(value) ? value === null ? null : false
      : Object.hasOwn(value, 'previous_turn_settings')
        ? { previous_turn_settings: settings(value.previous_turn_settings, false) } : {});
  } else if (type === 'event_msg') {
    out.type = EVENTS.has(p.type) ? p.type : 'other';
    for (const key of ['thread_id', 'turn_id']) copy(out, p, key);
    for (const key of ['duration_ms', 'time_to_first_token_ms', 'started_at_ms', 'completed_at_ms']) copy(out, p, key, number);
    copy(out, p, 'error', value => Boolean(value));
    copy(out, p, 'model', classification);
    copy(out, p, 'thread_settings', value => settings(value, localContext));
    copy(out, p, 'item', value => !object(value) ? null : { type: ITEMS.has(value.type) ? value.type : 'other' });
    copy(out, p, 'info', value => {
      if (!object(value)) return value === null ? null : false;
      const info = {};
      for (const key of ['total_token_usage', 'last_token_usage']) copy(info, value, key, counts);
      copy(info, value, 'model', classification);
      return bindCodexRecordMetadata(info, modelSubject(value));
    });
    copy(out, p, 'rate_limits', value => {
      const snapshot = canonicalRateLimitSnapshot(value);
      return snapshot === null ? value === null ? null : false
        : bindCodexRecordMetadata({}, { quotaSnapshot: snapshot });
    });
    bindCodexRecordMetadata(out, modelSubject(p));
  } else if (type === 'response_item') {
    for (const key of ['thread_id', 'turn_id']) copy(out, p, key);
    out.type = RESPONSES.has(p.type) ? p.type : 'other';
    copy(out, p, 'role', value => ['assistant', 'user', 'system', 'developer'].includes(value) ? value : 'other');
    copy(out, p, 'internal_chat_message_metadata_passthrough', value => {
      if (!object(value)) return value === null ? null : false;
      const meta = {};
      copy(meta, value, 'turn_id');
      copy(meta, value, 'create_time', value => typeof value === 'number' && Number.isFinite(value) ? value : false);
      return meta;
    });
    bindCodexRecordMetadata(out, { toolObservations: extractToolObservations(p), collectorToolClass: classifyToolCall(p.name) });
  }
  result.payload = out;
  return bindCodexRecordMetadata(result, { decoded: true });
}

function parseCompleteRecord(line) {
  try { return JSON.parse(Buffer.isBuffer(line) ? line.toString('utf8') : line); }
  catch { throw new SyntaxError('codex_rollout_record_invalid'); }
}
export function parseCodexFactLine(line) {
  return decodeCodexFactRecord(parseCompleteRecord(line));
}
export function parseCodexLocalFactLine(line) {
  return decodeCodexFactRecord(parseCompleteRecord(line), { localContext: true });
}
