export const SSH_ROLLOUT_OBSERVATION_VERSION = 1;
const HEX = /^[a-f0-9]{64}$/u;
const TOKEN_FIELDS = Object.fromEntries(["input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"].map(key => [key, "number"]));
const SETTINGS = { model: "model", service_tier: "tier", thread_id: "thread", turn_id: "turn" };
const RECEIPT = { thread_id: "thread", turn_id: "turn", response_id: "turn",
  usage: TOKEN_FIELDS, turn_token_usage: TOKEN_FIELDS };
const WINDOW = { window_minutes: "number", resets_at: "number", used_percent: "percentage" };
const PAYLOADS = {
  session_meta: { id: "thread", session_id: "thread", forked_from_id: "thread", parent_thread_id: "thread",
    billing_surface: ["unknown", "chatgpt_subscription", "openai_api"],
    auth_mode: ["apikey", "api_key", "chatgpt", "chatgpt_auth_tokens"], model_provider: "provider" },
  turn_context: { turn_id: "turn", thread_id: "thread", thread_settings: { thread_id: "thread" }, model: "model", service_tier: "tier",
    effort: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
  token_usage_record: RECEIPT,
  compacted: { compaction_response_id: "turn", latest_token_usage_record: RECEIPT,
    resume_metadata: { previous_turn_settings: SETTINGS } },
  response_item: { thread_id: "thread", turn_id: "turn", type: ["reasoning", "message", "function_call", "custom_tool_call", "function_call_output",
    "custom_tool_call_output", "compaction", "agent_message"], role: ["assistant", "user", "system", "developer"],
    internal_chat_message_metadata_passthrough: { turn_id: "turn" } },
};
const EVENT_NAMES = ["thread_settings_applied", "model_reroute", "task_started", "task_complete", "turn_aborted",
  "item_completed", "token_count", "agent_message", "user_message", "thread_goal_updated"];
const EVENT_PAYLOAD = { type: EVENT_NAMES, thread_id: "thread", turn_id: "turn", thread_settings: SETTINGS,
  duration_ms: "number", time_to_first_token_ms: "number", error: "boolean",
  started_at_ms: "number", completed_at_ms: "number", item: { type: ["Reasoning", "AgentMessage", "UserMessage"] },
  info: { total_token_usage: TOKEN_FIELDS, last_token_usage: TOKEN_FIELDS },
  rate_limits: { limit_id: ["codex"], plan_type: ["pro", "prolite", "plus"], primary: WINDOW, secondary: WINDOW } };
PAYLOADS.event_msg = EVENT_PAYLOAD;
const TIERS = ["default", "standard", "fast", "priority", "ultrafast", "flex", "batch"];

// This descriptor is the single privacy allowlist for both the Python encoder
// and the JavaScript receiver. It contains no ownership or inheritance policy.
const descriptor = JSON.stringify({ payloads: PAYLOADS, tiers: TIERS });
export const SSH_ROLLOUT_PROJECTION_PYTHON = String.raw`
PROJECTION_SCHEMA = json.loads(${JSON.stringify(descriptor)})
OBSERVATION_VERSION = ${SSH_ROLLOUT_OBSERVATION_VERSION}

def project_id(kind, value):
    if not isinstance(value,str) or not re.fullmatch(r"[!-~]{1,256}",value):
        return False
    if kind == "thread" and re.fullmatch(UUID,value,re.I):
        value = value.lower()
    return digest("codex-ssh-" + kind + "/v1\0" + value)

def project_response_key(value):
    if not isinstance(value,dict): return None
    thread, response = value.get("thread_id"), value.get("response_id")
    if any(not isinstance(v,str) or not re.fullmatch(r"[!-~]{1,256}",v) for v in (thread,response)):
        return None
    identity = json.dumps([thread,response],ensure_ascii=False,separators=(",",":"))
    return digest("codex-response-usage/v1\0" + identity)

def project_field(value, spec, models):
    if value is None: return None
    if isinstance(spec,dict):
        if not isinstance(value,dict): return False
        return {key:project_field(value[key],child,models) for key,child in spec.items() if key in value}
    if isinstance(spec,list):
        if not isinstance(value,str): return False
        return value if value in spec else "other"
    if spec in ("thread","turn"): return project_id(spec,value)
    if spec == "model":
        if not isinstance(value,str) or not 1 <= len(value) <= 256 or re.search(r"[\x00-\x1f\x7f]",value): return False
        return value if value in models else "unknown"
    if spec == "provider":
        if not isinstance(value,str): return False
        return "openai" if value == "openai" else "other" if value.strip() else ""
    if spec == "tier":
        if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9._:-]{1,64}",value): return False
        lowered = value.lower()
        return lowered if lowered in PROJECTION_SCHEMA["tiers"] else "other"
    if spec == "boolean": return bool(value)
    if spec == "number":
        return int(value) if type(value) in (int,float) and 0 <= value <= SAFE and value == int(value) else False
    if spec == "percentage":
        return value if type(value) in (int,float) and 0 <= value <= 100 else False
    return False

def project_observation(line, end, models):
    try:
        source = json.loads(line)
        if not isinstance(source,dict): raise ValueError()
        kind = source.get("type")
        spec = PROJECTION_SCHEMA["payloads"].get(kind)
        if spec is None: return None
        at = None
        try:
            stamp = datetime.datetime.fromisoformat(source["timestamp"].replace("Z","+00:00"))
            if stamp.tzinfo is not None:
                observed = int(stamp.timestamp()*1000)
                if 0 <= observed <= min(SAFE,8640000000000000): at=observed
        except (KeyError,ValueError,TypeError,AttributeError,OverflowError): pass
        payload = source.get("payload")
        result = dict(end=end,at=at,kind=kind,payload=project_field(payload,spec,models))
        if kind == "token_usage_record": result["responseKey"] = project_response_key(payload)
        if kind == "compacted":
            result["checkpointResponseKey"] = project_response_key(payload.get("latest_token_usage_record")) if isinstance(payload,dict) else None
        return result
    except (ValueError,TypeError,KeyError,AttributeError,OverflowError):
        return dict(end=end,at=None,kind="invalid",payload=False)
`;

const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const uint = value => Number.isSafeInteger(value) && value >= 0;
const nullableKey = value => value === null || typeof value === "string" && HEX.test(value);
function validField(value, spec, models) {
  if (value === null || value === false) return true;
  if (object(spec)) return object(value) && Object.entries(value).every(([key, child]) =>
    Object.hasOwn(spec, key) && validField(child, spec[key], models));
  if (Array.isArray(spec)) return typeof value === "string" && (spec.includes(value) || value === "other");
  if (spec === "thread" || spec === "turn") return typeof value === "string" && HEX.test(value);
  if (spec === "model") return typeof value === "string" && (models.has(value) || value === "unknown");
  if (spec === "provider") return ["openai", "other", ""].includes(value);
  if (spec === "tier") return typeof value === "string" && (TIERS.includes(value) || value === "other");
  if (spec === "boolean") return typeof value === "boolean";
  if (spec === "number") return uint(value);
  return spec === "percentage" && Number.isFinite(value) && value >= 0 && value <= 100;
}

/** Decode a closed structural observation. Source ownership is supplied by the
 * adapter separately; no field inside a provider record grants that authority. */
export function decodeSshRolloutObservation(value, models) {
  if (!object(value) || !uint(value.end) || !(value.at === null || uint(value.at) && value.at <= 8_640_000_000_000_000)
      || !Object.keys(value).every(key => ["end", "at", "kind", "payload", "responseKey", "checkpointResponseKey"].includes(key))) return null;
  if (value.kind === "invalid") return Object.keys(value).length === 4 && value.payload === false && value.at === null
    ? { end: value.end, record: { timestamp: null, type: "invalid", payload: null } } : null;
  if (!Object.hasOwn(PAYLOADS, value.kind) || !Object.hasOwn(value, "payload")
      || !validField(value.payload, PAYLOADS[value.kind], models)) return null;
  const response = value.kind === "token_usage_record", checkpoint = value.kind === "compacted";
  if (Object.keys(value).length !== 4 + Number(response || checkpoint)
      || response && !nullableKey(value.responseKey) || checkpoint && !nullableKey(value.checkpointResponseKey)
      || !response && Object.hasOwn(value, "responseKey") || !checkpoint && Object.hasOwn(value, "checkpointResponseKey")) return null;
  const record = { timestamp: value.at === null ? null : new Date(value.at).toISOString(), type: value.kind, payload: value.payload };
  return { end: value.end, record, ...(response ? { responseKey: value.responseKey } : {}),
    ...(checkpoint ? { checkpointResponseKey: value.checkpointResponseKey } : {}) };
}
