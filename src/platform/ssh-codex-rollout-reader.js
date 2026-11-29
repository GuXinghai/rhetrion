import { spawn } from "node:child_process";
import { win32 } from "node:path";

const HEX = /^[a-f0-9]{64}$/u;
const ALIAS = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const PARTITION = /^(?:archive|all|active-[0-9]{8})$/u;
const PAGE_BYTES = 4 * 1024 * 1024;
const OUTPUT_BYTES = 8 * 1024 * 1024;
const STAT_KEYS = ["device", "inode", "ctime", "mtime", "size"];
const ANCHOR_BYTES = 4096;
const TIERS = new Set(["default", "standard", "fast", "priority", "ultrafast", "flex", "batch"]);
const EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const SURFACES = new Set(["unknown", "chatgpt_subscription", "openai_api"]);
const CARRY_KEYS = ["threadKey", "turnKey", "settingsModel", "settingsTier", "model", "tier", "effort", "billingSurface", "weeklyQuota", "workForeign"];
const EVIDENCE_KEYS = ["model", "tier", "effort", "billingSurface", "weeklyQuota"];
const tokenKeys = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"];

const TIMING_TAGS = ["meta","context","settings","start","complete","abort","item","tokens","count","response","compacted"];
const RESPONSE_TYPES = ["reasoning","message","function_call","custom_tool_call","function_call_output",
  "custom_tool_call_output","compaction","agent_message","other"];

// Embedded so the receiver needs only Python and does not need an installed
// agent. The shell command is fixed, and request data travels through stdin.
const PROJECTOR = String.raw`
import datetime, hashlib, json, os, re, stat, sys
from pathlib import Path

UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
NAME = re.compile(r"rollout-\d{4}(?:-\d\d){2}T\d\d-\d\d-\d\d-(" + UUID + r")(?:_" + UUID + r")?\.jsonl", re.I)
LIMIT = 4 * 1024 * 1024
ANCHOR = 4096
PREFIX_LIMIT = 256 * 1024 * 1024
SAFE = (1 << 53) - 1
KEYS = ("input_tokens","cached_input_tokens","cache_write_input_tokens","output_tokens","reasoning_output_tokens","total_tokens")

def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

def stats(info):
    return dict(device=str(info.st_dev), inode=str(info.st_ino), ctime=str(info.st_ctime_ns),
                mtime=str(info.st_mtime_ns), size=info.st_size)

def owned(info, check):
    return check(info.st_mode) and info.st_uid == os.getuid()

def prefix_hash(file, length):
    result = hashlib.sha256()
    file.seek(0)
    while length:
        chunk = file.read(min(length,1024*1024))
        if not chunk: raise ValueError()
        result.update(chunk)
        length -= len(chunk)
    return result

def files(partition, historical=False):
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    if not home.is_absolute() or not owned(home.lstat(), stat.S_ISDIR):
        raise ValueError()
    entries = 0
    buckets = ("sessions","archived_sessions")
    if partition == "archive":
        buckets = ("archived_sessions",)
    elif partition.startswith("active-") and re.fullmatch(r"active-\d{8}",partition):
        date = partition[7:]
        buckets = (("sessions",date[:4],date[4:6],date[6:]),)
    for bucket in buckets:
        segments = bucket if isinstance(bucket, tuple) else (bucket,)
        root = home
        for segment in segments:
            root /= segment
            if not root.exists():
                break
            if not owned(root.lstat(), stat.S_ISDIR):
                raise ValueError()
        if not root.exists():
            continue
        for directory, dirs, names in os.walk(root, followlinks=False):
            entries += len(dirs) + len(names) + 1
            if entries > 32768:
                raise ValueError()
            dirs[:] = [name for name in dirs if owned((Path(directory) / name).lstat(), stat.S_ISDIR)]
            for name in names:
                path = Path(directory) / name
                logical_name = name[:-4] if historical and name.endswith('.jsonl.zst') else name
                if not NAME.fullmatch(logical_name):
                    continue
                info = path.lstat()
                if owned(info, stat.S_ISREG) and info.st_nlink == 1:
                    relative = path.with_name(logical_name).relative_to(home)
                    parts = relative.parts
                    hint = "archive" if parts[0] == "archived_sessions" else "all"
                    if parts[0] == "sessions" and len(parts) == 5 and re.fullmatch(r"\d{4}/\d{2}/\d{2}", "/".join(parts[1:4])):
                        hint = "active-"+"".join(parts[1:4])
                    yield digest(str(relative)), path, info, hint

def tokens(value):
    if not isinstance(value, dict):
        return None
    result = [value.get(key) for key in KEYS]
    for i, value in enumerate(result):
        if i == 2 and value is None:
            continue
        if type(value) is not int or not 0 <= value <= SAFE:
            return None
    uncached, cached, written, output, reasoning, total = result
    if cached + (written or 0) > uncached or reasoning > output or uncached + output != total:
        return None
    return dict(zip(KEYS, result))

CONTEXT_MARKERS = (b"session_meta",b"turn_context",b"thread_settings_applied",b"model_reroute",b"compacted",b"task_started",b"task_complete",b"turn_aborted",b"token_count")
TIERS = ("default","standard","fast","priority","ultrafast","flex","batch")
EFFORTS = ("none","minimal","low","medium","high","xhigh","max","ultra")
WORK_KINDS = {"task_started":"start","task_complete":"complete","turn_aborted":"abort"}

def turn_key(turn):
    if isinstance(turn,str) and re.fullmatch(r"[!-~]{1,256}",turn):
        return digest("codex-ssh-turn/v1\0"+turn)
    return None

def thread_key(thread):
    if isinstance(thread,str) and re.fullmatch(r"[!-~]{1,256}",thread):
        if re.fullmatch(UUID,thread,re.I):
            thread=thread.lower()
        return digest("codex-ssh-thread/v1\0"+thread)
    return None

def reset_turn(state):
    state.update(turnKey=None,model=None,tier=None,effort=None,weeklyQuota=None)

def observe(record, payload, state, models, expected_thread):
    kind = record["type"]
    event = payload.get("type")
    if kind == "session_meta":
        thread = thread_key(payload.get("id") or payload.get("session_id"))
        if state["threadKey"] is not None:
            if thread != state["threadKey"]:
                # A fork can replay its ancestor's metadata. Keep the admitted
                # file identity and discard inherited request settings.
                reset_turn(state)
                state.update(settingsModel=None,settingsTier=None,weeklyQuota=None,workForeign=True)
            return
        if thread is None or thread != expected_thread:
            raise ValueError()
        state["threadKey"] = thread
        provider = payload.get("model_provider")
        auth = payload.get("auth_mode")
        surface = payload.get("billing_surface")
        if surface == "openai_api" or auth in ("apikey","api_key") or (isinstance(provider,str) and provider.strip() and provider != "openai"):
            state["billingSurface"] = "openai_api"
        elif surface == "chatgpt_subscription" or auth in ("chatgpt","chatgpt_auth_tokens"):
            state["billingSurface"] = "chatgpt_subscription"
        return
    if kind == "compacted":
        reset_turn(state)
        state["weeklyQuota"] = None
        return
    if kind == "event_msg" and event == "token_count" and state["turnKey"] is not None and not state["workForeign"]:
        limits = payload.get("rate_limits")
        if not isinstance(limits,dict) or limits.get("limit_id") not in (None,"codex"): return
        plan = limits.get("plan_type")
        if plan not in ("pro","prolite","plus"): return
        for slot in ("primary","secondary"):
            window=limits.get(slot)
            if not isinstance(window,dict) or window.get("window_minutes")!=10080: continue
            reset=window.get("resets_at")
            used=window.get("used_percent")
            try:
                at=datetime.datetime.fromisoformat(record["timestamp"].replace("Z","+00:00"))
            except (KeyError,ValueError,AttributeError):
                continue
            if at.tzinfo is None or type(reset) is not int or not 0<reset<=SAFE//1000 or type(used) not in (int,float) or not 0<=used<=100:
                continue
            state["weeklyQuota"]=dict(resetAt=reset,plan=plan,at=int(at.timestamp()*1000),usedPercent=used)
            break
        return
    if kind == "event_msg" and event == "thread_settings_applied":
        settings = payload.get("thread_settings")
        if isinstance(settings,dict):
            model = settings.get("model")
            if isinstance(model,str):
                selected = model if model in models else "unknown"
                if selected != state["settingsModel"] and selected != state["model"]:
                    reset_turn(state)
                state["settingsModel"] = selected
            if "service_tier" in settings:
                tier = settings.get("service_tier")
                selected = tier if tier in TIERS else None
                if selected != state["settingsTier"]:
                    reset_turn(state)
                state["settingsTier"] = selected
        return
    if kind == "event_msg" and event in ("model_reroute","task_started","task_complete","turn_aborted"):
        turn = turn_key(payload.get("turn_id"))
        if event == "task_started":
            if turn is not None and turn != state["turnKey"]:
                reset_turn(state)
        elif turn is None or turn == state["turnKey"]:
            reset_turn(state)
        return
    if kind == "turn_context":
        turn = turn_key(payload.get("turn_id"))
        if turn != state["turnKey"]:
            state["weeklyQuota"] = None
        model = payload.get("model")
        tier = payload.get("service_tier")
        effort = payload.get("effort")
        state.update(
            turnKey=turn,
            model=model if turn and isinstance(model,str) and model in models and state["settingsModel"] in (None,model) else None,
            tier=(tier if tier in TIERS else None) if "service_tier" in payload else state["settingsTier"] if turn else None,
            effort=effort if turn and effort in EFFORTS else None)

def project(line, end, state, models, expected_thread, work):
    if b"token_usage_record" not in line and not any(marker in line for marker in CONTEXT_MARKERS):
        return None
    record = json.loads(line)
    if not isinstance(record, dict):
        return None
    payload = record.get("payload")
    if record.get("type") != "token_usage_record":
        if isinstance(payload,dict) and isinstance(record.get("type"),str):
            event = payload.get("type")
            kind = WORK_KINDS.get(event) if isinstance(event,str) else None
            if record["type"] == "event_msg" and kind and state["threadKey"] and not state["workForeign"] and state["billingSurface"] != "openai_api":
                key = turn_key(payload.get("turn_id"))
                try:
                    at = datetime.datetime.fromisoformat(record["timestamp"].replace("Z","+00:00"))
                    observed = int(at.timestamp()*1000) if at.tzinfo is not None else -1
                except (KeyError,ValueError,AttributeError,OverflowError):
                    observed = -1
                duration = payload.get("duration_ms")
                if key and 0 <= observed <= SAFE:
                    work.append(dict(taskKey=key,kind=kind,at=observed,end=end,
                        durationMs=duration if kind=="complete" and type(duration) is int and 0<=duration<=SAFE else None))
            observe(record,payload,state,models,expected_thread)
        return None
    if not isinstance(payload, dict):
        raise ValueError()
    thread, response = (payload.get(key) for key in ("thread_id","response_id"))
    if not all(isinstance(value,str) and re.fullmatch(r"[!-~]{1,256}",value) for value in (thread,response)):
        raise ValueError()
    if state["threadKey"] != thread_key(thread):
        return None
    at = datetime.datetime.fromisoformat(record["timestamp"].replace("Z","+00:00"))
    usage = tokens(payload.get("usage"))
    if at.tzinfo is None or usage is None:
        raise ValueError()
    state["workForeign"] = False
    turn = turn_key(payload.get("turn_id"))
    contextual = turn is not None and turn == state["turnKey"]
    observed = int(at.timestamp()*1000)
    evidence = dict(model=state["model"] if contextual else None,
                    tier=state["tier"] if contextual else None, effort=state["effort"] if contextual else None,
                    billingSurface=state["billingSurface"],weeklyQuota=None)
    identity = json.dumps([thread,response],ensure_ascii=False,separators=(",",":"))
    return dict(responseKey=digest("codex-response-usage/v1\0"+identity),
                threadKey=state["threadKey"], at=int(at.timestamp()*1000), end=end, tokens=usage, evidence=evidence,
                turnKey=turn if contextual else None)

def timing_line(line, end, models):
    try:
        r=json.loads(line)
        p=r.get("payload")
        if not isinstance(p,dict):return None
        k=r.get("type"); e=p.get("type")
        if k not in ("session_meta","turn_context","event_msg","token_usage_record","response_item","compacted"):return None
        at=datetime.datetime.fromisoformat(r["timestamp"].replace("Z","+00:00"))
        if at.tzinfo is None:raise ValueError()
        at=int(at.timestamp()*1000)
        if not 0<=at<=SAFE:raise ValueError()
        turn=turn_key(p.get("turn_id"))
        def number(value): return value if type(value) is int and 0<=value<=SAFE else None
        def choice(value, allowed, unknown=None): return value if isinstance(value,str) and value in allowed else unknown
        def tier(settings):
            if "service_tier" not in settings:return "absent"
            value=settings["service_tier"]
            if value is None:return None
            if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9._:-]{1,64}",value):return "invalid"
            return choice(value.lower(),TIERS,"other")
        def counts(value):
            return [number(value.get(field)) for field in ("output_tokens","reasoning_output_tokens")] if isinstance(value,dict) else [None,None]
        if k=="session_meta":
            provider=p.get("model_provider")
            api=bool(p.get("billing_surface")=="openai_api" or p.get("auth_mode") in ("apikey","api_key")
                or isinstance(provider,str) and provider.strip() and provider!="openai")
            return [end,at,"meta",None,thread_key(p.get("id")),api,bool(p.get("forked_from_id"))]
        if k=="turn_context":return [end,at,"context",turn,choice(p.get("model"),models),choice(p.get("effort"),EFFORTS),tier(p)]
        if k=="event_msg":
            if e=="thread_settings_applied":
                settings=p.get("thread_settings")
                owner=thread_key(p.get("thread_id"))
                nested=thread_key(settings.get("thread_id")) if isinstance(settings,dict) else None
                if owner is not None and nested is not None and owner!=nested:owner=None
                elif owner is None:owner=nested
                return [end,at,"settings",None,tier(settings) if isinstance(settings,dict) else "invalid",owner]
            if e=="task_started":return [end,at,"start",turn]
            if e=="turn_aborted":return [end,at,"abort",turn]
            if e=="task_complete":return [end,at,"complete",turn,number(p.get("duration_ms")),number(p.get("time_to_first_token_ms")),bool(p.get("error"))]
            if e=="item_completed":
                item=p.get("item")
                kind=choice(item.get("type"),("Reasoning","AgentMessage"),"other") if isinstance(item,dict) else "other"
                return [end,at,"item",turn,thread_key(p.get("thread_id")),kind,number(p.get("started_at_ms")),number(p.get("completed_at_ms"))]
            if e=="token_count":
                info=p.get("info")
                if not isinstance(info,dict):info={}
                return [end,at,"count",None,*counts(info.get("total_token_usage")),*counts(info.get("last_token_usage"))]
        if k=="token_usage_record":return [end,at,"tokens",turn,thread_key(p.get("thread_id")),turn_key(p.get("response_id")),
            *counts(p.get("usage")),*counts(p.get("turn_token_usage"))]
        if k=="response_item":
            types=("reasoning","message","function_call","custom_tool_call","function_call_output","custom_tool_call_output","compaction","agent_message")
            meta=p.get("internal_chat_message_metadata_passthrough")
            turn=turn_key(meta.get("turn_id")) if isinstance(meta,dict) else None
            return [end,at,"response",turn,choice(e,types,"other"),choice(p.get("role"),("assistant","user","system","developer"))]
        if k=="compacted":return [end,at,"compacted",None]
    except (ValueError,TypeError,KeyError,AttributeError,OverflowError):
        # Invalid evidence must not turn into a usable response timing window.
        return [end,0,"compacted",None]
    return None

def archive_prefix(file, size):
    # Owner-checked archive, decoded in memory without extracting plaintext.
    import ctypes, ctypes.util, io
    packed = file.read(64 * 1024 * 1024 + 1)
    if len(packed) > 64 * 1024 * 1024: raise ValueError()
    lib = ctypes.CDLL(ctypes.util.find_library("zstd") or "libzstd.so.1")
    lib.ZSTD_decompressBound.argtypes = [ctypes.c_void_p,ctypes.c_size_t]
    lib.ZSTD_decompressBound.restype = ctypes.c_ulonglong
    bound = lib.ZSTD_decompressBound(packed,len(packed))
    if not size <= bound <= PREFIX_LIMIT: raise ValueError()
    output = ctypes.create_string_buffer(bound)
    lib.ZSTD_decompress.argtypes = [ctypes.c_void_p,ctypes.c_size_t,ctypes.c_void_p,ctypes.c_size_t]
    lib.ZSTD_decompress.restype = ctypes.c_size_t
    length = lib.ZSTD_decompress(output,bound,packed,len(packed))
    if not size <= length <= bound: raise ValueError()
    return io.BytesIO(output[:size])

def read(path, info, request):
    previous = request["previous"]
    offset = request["offset"]
    state = request["carry"]
    models = set(request["models"])
    historical = request["kind"] == "historical"
    archived = historical and path.name.endswith(".zst")
    expected_thread = thread_key(NAME.fullmatch(path.name[:-4] if archived else path.name)[1])
    if historical and request["threadKey"] != expected_thread: return {"status":"replaced"}
    if state["threadKey"] is not None and state["threadKey"] != expected_thread:
        return {"status":"replaced"}
    physical = stats(info)
    before = dict(physical)
    if historical:
        span = request["committed"]
        if not 0 < span <= PREFIX_LIMIT or (not archived and span > physical["size"]):return {"status":"replaced"}
        before["size"] = span
    through = request["workThrough"]
    verify_prefix = request["kind"] in ("read","historical")
    if verify_prefix and (offset and request["prefixDigest"] is None
                          or through is not None and request["workPrefixDigest"] is None):
        return {"status":"replaced"}
    stop = before["size"] if through is None else through
    if stop > before["size"]:
        return {"status":"replaced"}
    if previous is not None:
        if offset > previous["size"] or previous["device"] != before["device"] or previous["inode"] != before["inode"] or before["size"] < previous["size"]:
            return {"status":"replaced"}
        if before["size"] == previous["size"] and previous != before:
            return {"status":"replaced"}
        if previous == before and (offset == before["size"] or request["deferred"]):
            return {"status":"unchanged","bytesRead":0}
    if verify_prefix and max(offset,through or 0) > PREFIX_LIMIT:
        return {"status":"verification_limit"}
    with os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb",buffering=0) as physical_file:
        opened = os.fstat(physical_file.fileno())
        if stats(opened) != physical or not owned(opened, stat.S_ISREG) or opened.st_nlink != 1:
            return {"status":"changed"}
        file = archive_prefix(physical_file,stop) if archived else physical_file
        if historical:
            size = min(ANCHOR,stop)
            file.seek(stop-size)
            if hashlib.sha256(file.read(size)).hexdigest() != request["committedAnchor"]:return {"status":"replaced"}
        if through is not None:
            if verify_prefix and prefix_hash(file,through).hexdigest() != request["workPrefixDigest"]:
                return {"status":"replaced"}
            committed_anchor_size = min(through,ANCHOR)
            file.seek(through-committed_anchor_size)
            if hashlib.sha256(file.read(committed_anchor_size)).hexdigest() != request["workAnchor"]:
                return {"status":"replaced"}
        anchor_size = min(offset, ANCHOR)
        file.seek(offset-anchor_size)
        boundary = file.read(anchor_size)
        if anchor_size and hashlib.sha256(boundary).hexdigest() != request["anchor"]:
            return {"status":"replaced"}
        prefix = prefix_hash(file,offset) if verify_prefix else None
        if verify_prefix and offset and prefix.hexdigest() != request["prefixDigest"]:
            return {"status":"replaced"}
        file.seek(offset)
        data = file.read(min(LIMIT,stop-offset))
        if stats(os.fstat(physical_file.fileno())) != physical or stats(path.lstat()) != physical:
            return {"status":"changed"}
    lines = data.split(b"\n")
    end = offset
    if request["kind"] == "timing":
        events = []
        for line in lines[:-1]:
            end += len(line)+1
            event=timing_line(line,end,models)
            if event is not None:events.append(event)
        if data and end==offset and offset+len(data)<before["size"]:return {"status":"line_limit"}
        anchor=hashlib.sha256((boundary+data[:end-offset])[-ANCHOR:]).hexdigest()
        return dict(status="page",stat=before,offset=end,anchor=anchor,bytesRead=len(data),events=events,threadKey=expected_thread,
            deferred=bool(lines[-1]) and offset+len(data)==before["size"])
    rows = []
    work = []
    quota = []
    rejected_usage = 0
    blocked = False
    for line in lines[:-1]:
        next_end = end + len(line) + 1
        previous_quota = state["weeklyQuota"]
        try:
            row = project(line,next_end,state,models,expected_thread,work)
        except (ValueError,TypeError,KeyError,AttributeError,OverflowError):
            try:
                record = json.loads(line)
            except (ValueError,UnicodeError):
                record = None
            if isinstance(record,dict) and record.get("type") == "token_usage_record":
                # The record boundary and kind are known. Retain a bounded
                # gap and continue with the other valid records in this page.
                rejected_usage += 1
                end = next_end
                continue
            blocked = True
            break
        end = next_end
        if through is not None:
            continue
        observed_quota = state["weeklyQuota"]
        if observed_quota is not None and observed_quota != previous_quota and state["turnKey"] is not None:
            quota.append(dict(**observed_quota,turnKey=state["turnKey"],end=end))
        if row is not None:
            rows.append(row)
    if data and end == offset and (blocked or through is not None or offset+len(data) < before["size"]):
        return {"status":"line_limit"}
    anchor = hashlib.sha256((boundary+data[:end-offset])[-ANCHOR:]).hexdigest()
    prefix.update(data[:end-offset])
    verification_bytes = len(boundary)+offset+(through or 0)+min(through or 0,ANCHOR)
    return dict(status="page",stat=before,offset=end,anchor=anchor,prefixDigest=prefix.hexdigest(),bytesRead=len(data),verificationBytes=verification_bytes,rows=rows,work=work,quota=quota,carry=state,
                rejectedUsage=rejected_usage,deferred=blocked or bool(lines[-1]) and offset+len(data)==before["size"])

def main(request):
    if request["kind"] in ("discover","discover_history"):
        return dict(status="discovered",sources=[
            dict(key=key,stat=stats(info),partition=hint)
            for key, _, info, hint in sorted(files("all",request["kind"]=="discover_history"),key=lambda item:item[0])])
    for key,path,info,_ in files(request["partition"],request["kind"]=="historical"):
        if key == request["key"]:
            return read(path,info,request)
    return {"status":"missing"}

try:
    request = json.loads(sys.stdin.buffer.read(16385))
    print(json.dumps(main(request),ensure_ascii=True,separators=(",",":")))
except Exception:
    print('{"status":"unavailable"}')
`;

const uint = value => Number.isSafeInteger(value) && value >= 0;
const exactKeys = (object, keys) => object !== null && typeof object === "object"
  && !Array.isArray(object) && Object.keys(object).length === keys.length
  && keys.every(key => Object.hasOwn(object, key));

function validStat(value) {
  return exactKeys(value, STAT_KEYS) && uint(value.size)
    && STAT_KEYS.slice(0, 4).every(key => typeof value[key] === "string" && /^\d{1,24}$/u.test(value[key]));
}

function validEvidence(evidence, keys, models) {
  return exactKeys(evidence, keys) && (evidence.model === null || models.has(evidence.model))
    && (evidence.tier === null || TIERS.has(evidence.tier))
    && (evidence.effort === null || EFFORTS.has(evidence.effort))
    && SURFACES.has(evidence.billingSurface)
    && (evidence.weeklyQuota === null || exactKeys(evidence.weeklyQuota, ["resetAt","plan","at","usedPercent"])
      && validUsedPercent(evidence.weeklyQuota.usedPercent) && uint(evidence.weeklyQuota.resetAt) && uint(evidence.weeklyQuota.at)
      && ["pro","prolite","plus"].includes(evidence.weeklyQuota.plan));
}

function validCarry(carry, models) {
  return validEvidence(carry, CARRY_KEYS, models)
    && typeof carry.workForeign === "boolean"
    && [carry.threadKey, carry.turnKey].every(key => key === null || typeof key === "string" && HEX.test(key))
    && (carry.settingsTier === null || TIERS.has(carry.settingsTier))
    && (carry.settingsModel === null || carry.settingsModel === "unknown" || models.has(carry.settingsModel));
}

const initialCarry = () => ({
  threadKey: null, turnKey: null, settingsModel: null, settingsTier: null, model: null, tier: null,
  effort: null, billingSurface: "unknown", weeklyQuota: null, workForeign: false,
});

function validTokens(tokens) {
  if (!exactKeys(tokens, tokenKeys)
      || !tokenKeys.every(key => uint(tokens[key]) || key === "cache_write_input_tokens" && tokens[key] === null)) return false;
  return tokens.input_tokens + tokens.output_tokens === tokens.total_tokens
    && tokens.cached_input_tokens + (tokens.cache_write_input_tokens ?? 0) <= tokens.input_tokens
    && tokens.reasoning_output_tokens <= tokens.output_tokens;
}

const nullableNumber = n => n === null || uint(n);
const nullableKey = key => key === null || typeof key === "string" && HEX.test(key);
const timingTier = tier => tier === null || TIERS.has(tier) || ["absent","invalid","other"].includes(tier);

function timingRecord(values, models, threadKey) {
  if (!Array.isArray(values) || !uint(values[0]) || !uint(values[1]) || values[1] > 8_640_000_000_000_000
      || !TIMING_TAGS.includes(values[2]) || !nullableKey(values[3])) return null;
  const [end, at, tag, turn, a, b, c] = values;
  const timestamp = new Date(at).toISOString();
  const record = (type, payload) => ({ end, record: { timestamp, type, payload } });
  const event = (type, payload = {}) => record("event_msg", { type, ...(turn === null ? {} : { turn_id: turn }), ...payload });
  const tier = value => value === "absent" ? {} : { service_tier: value === "invalid" ? false : value };
  const token = (output_tokens, reasoning_output_tokens) => ({ output_tokens, reasoning_output_tokens });
  switch (tag) {
  case "meta": return values.length === 7 && nullableKey(a) && typeof b === "boolean" && typeof c === "boolean"
    ? record("session_meta", { id: a, ...(b ? { billing_surface: "openai_api" } : {}),
      ...(c ? { forked_from_id: "projected-fork" } : {}), ssh_source_owner: a === threadKey }) : null;
  case "context": return values.length === 7 && (a === null || models.has(a)) && (b === null || EFFORTS.has(b)) && timingTier(c)
    ? record("turn_context", { turn_id: turn, model: a, effort: b, ...tier(c) }) : null;
  case "settings": return values.length === 6 && timingTier(a) && nullableKey(b)
    ? event("thread_settings_applied", { thread_id: b, thread_settings: tier(a) }) : null;
  case "start": return values.length === 4 ? event("task_started") : null;
  case "abort": return values.length === 4 ? event("turn_aborted") : null;
  case "compacted": return values.length === 4 ? record("compacted", {}) : null;
  case "complete": return values.length === 7 && nullableNumber(a) && nullableNumber(b) && typeof c === "boolean"
    ? event("task_complete", { duration_ms: a, time_to_first_token_ms: b, error: c }) : null;
  case "item": return values.length === 8 && nullableKey(a) && ["Reasoning","AgentMessage","other"].includes(b)
      && nullableNumber(c) && nullableNumber(values[7])
    ? event("item_completed", { thread_id: a, item: { type: b }, started_at_ms: c, completed_at_ms: values[7] }) : null;
  case "tokens": return values.length === 10 && nullableKey(a) && nullableKey(b) && values.slice(6).every(nullableNumber)
    ? record("token_usage_record", { turn_id: turn, thread_id: a, response_id: b,
      usage: token(c, values[7]), turn_token_usage: token(values[8], values[9]) }) : null;
  case "count": return values.length === 8 && values.slice(4).every(nullableNumber)
    ? event("token_count", { info: { total_token_usage: token(a,b), last_token_usage: token(c,values[7]) } }) : null;
  case "response": return values.length === 6 && RESPONSE_TYPES.includes(a) && [null,"assistant","user","system","developer"].includes(b)
    ? record("response_item", { type: a, role: b, internal_chat_message_metadata_passthrough: { turn_id: turn } }) : null;
  default: return null;
  }
}

function validUsedPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

function validateReply(value, request, models) {
  if (exactKeys(value, ["status"]) && ["missing", "changed", "replaced", "unavailable", "line_limit", "verification_limit"].includes(value.status)) return value;
  if (["discover","discover_history"].includes(request.kind)) {
    if (exactKeys(value, ["status","sources"]) && value.status === "discovered"
        && Array.isArray(value.sources) && value.sources.length <= 32768
        && value.sources.every(item => exactKeys(item, ["key","stat","partition"]) && typeof item.key === "string"
          && HEX.test(item.key) && validStat(item.stat) && typeof item.partition === "string" && PARTITION.test(item.partition))
        && new Set(value.sources.map(item => item.key)).size === value.sources.length) return value;
  } else {
    if (exactKeys(value, ["status","bytesRead"]) && value.status === "unchanged" && value.bytesRead === 0
        && request.previous !== null && (request.deferred || request.offset === request.previous.size)) return value;
    if (request.kind === "timing") {
      if (!exactKeys(value,["status","stat","offset","anchor","bytesRead","events","threadKey","deferred"])
          || value.status !== "page" || !validStat(value.stat) || !uint(value.bytesRead) || value.bytesRead > PAGE_BYTES
          || typeof value.anchor !== "string" || !HEX.test(value.anchor) || !uint(value.offset) || value.offset < request.offset
          || value.offset > value.stat.size || value.offset - request.offset > value.bytesRead
          || typeof value.deferred !== "boolean" || typeof value.threadKey !== "string" || !HEX.test(value.threadKey)
          || !Array.isArray(value.events)) return { status: "invalid_projection" };
      let prior = request.offset;
      const events = [];
      for (const event of value.events) {
        const row = timingRecord(event,models,value.threadKey);
        if (row === null || row.end <= prior || row.end > value.offset) return { status: "invalid_projection" };
        events.push(row);
        prior = row.end;
      }
      return { ...value, events };
    }
    if (exactKeys(value, ["status","stat","offset","anchor","prefixDigest","bytesRead","verificationBytes","rows","work","quota","deferred","carry","rejectedUsage"]) && value.status === "page"
        && validStat(value.stat) && uint(value.bytesRead) && value.bytesRead <= PAGE_BYTES
        && validCarry(value.carry, models)
        && typeof value.anchor === "string" && HEX.test(value.anchor)
        && typeof value.prefixDigest === "string" && HEX.test(value.prefixDigest)
        && value.verificationBytes === Math.min(request.offset, ANCHOR_BYTES) + request.offset
          + (request.workThrough ?? 0) + Math.min(request.workThrough ?? 0, ANCHOR_BYTES)
        && uint(value.offset) && request.offset <= value.offset && value.offset <= value.stat.size
        && value.offset - request.offset <= value.bytesRead && typeof value.deferred === "boolean" && Array.isArray(value.rows)
        && uint(value.rejectedUsage) && value.rejectedUsage <= value.offset - request.offset
        && Array.isArray(value.quota) && Array.isArray(value.work)
        && (request.workThrough === null || value.rows.length === 0 && value.quota.length === 0 && value.offset <= request.workThrough
          && value.bytesRead <= request.workThrough - request.offset && value.offset > request.offset)) {
      let prior = request.offset;
      for (const row of value.rows) {
        if (!exactKeys(row, ["responseKey","threadKey","turnKey","at","end","tokens","evidence"])
          || !HEX.test(row.responseKey) || !HEX.test(row.threadKey) || !uint(row.at)
          || !nullableKey(row.turnKey)
          || !uint(row.end) || row.end <= prior || row.end > value.offset || !validTokens(row.tokens)
          || !validEvidence(row.evidence, EVIDENCE_KEYS, models) || (row.evidence.weeklyQuota !== null
            && Math.abs(row.at - row.evidence.weeklyQuota.at) > 120_000)) {
          return { status: "invalid_projection" };
        }
        prior = row.end;
      }
      prior = request.offset;
      for (const row of value.quota) {
        if (!exactKeys(row, ["plan", "resetAt", "at", "end", "turnKey", "usedPercent"])
            || !validUsedPercent(row.usedPercent) || !["pro", "prolite", "plus"].includes(row.plan) || !uint(row.resetAt) || row.resetAt === 0
            || row.resetAt > Math.floor(Number.MAX_SAFE_INTEGER / 1000) || !uint(row.at)
            || typeof row.turnKey !== "string" || !HEX.test(row.turnKey)
            || !uint(row.end) || row.end <= prior || row.end > value.offset) return { status: "invalid_projection" };
        prior = row.end;
      }
      prior = request.offset;
      for (const row of value.work) {
        if (!exactKeys(row, ["taskKey","kind","at","end","durationMs"]) || typeof row.taskKey !== "string" || !HEX.test(row.taskKey)
            || !["start", "complete", "abort"].includes(row.kind) || !uint(row.at) || !uint(row.end)
            || row.end <= prior || row.end > value.offset
            || (row.durationMs !== null && (row.kind !== "complete" || !uint(row.durationMs)))) {
          return { status: "invalid_projection" };
        }
        prior = row.end;
      }
      return value;
    }
  }
  return { status: "invalid_projection" };
}

const remoteCommand = "python3 -I -c '" + PROJECTOR.replaceAll("'", "'\"'\"'") + "'";
const sshOptions = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes",
  "-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no"];

/** The caller supplies an explicitly selected SSH destination. */
export function createSshCodexRolloutReader({ executable, alias, reviewedModelIds = [], spawnProcess = spawn, timeoutMs = 20_000 }) {
  if (typeof executable !== "string" || !win32.isAbsolute(executable) || !ALIAS.test(alias)
      || !Array.isArray(reviewedModelIds) || reviewedModelIds.length > 128
      || !reviewedModelIds.every(model => typeof model === "string" && /^[a-z0-9._-]{1,96}$/u.test(model))
      || !uint(timeoutMs) || timeoutMs === 0 || timeoutMs > 60_000) throw new TypeError("Invalid SSH rollout reader configuration");
  const models = new Set(reviewedModelIds);
  let partitions = new Map();
  function invoke(request, signal) {
    signal?.throwIfAborted();
    return new Promise(resolve => {
      const child = spawnProcess(executable, [...sshOptions, alias, remoteCommand], {
        windowsHide: true, stdio: ["pipe","pipe","ignore"], ...(signal ? { signal } : {}),
      });
      const chunks = [];
      let bytes = 0;
      const finish = result => { clearTimeout(timer); resolve(result); };
      const stop = () => {
        finish({ status: "transport_unavailable" });
        child.kill();
      };
      const timer = setTimeout(stop, timeoutMs);
      child.once("error", () => finish({ status: "transport_unavailable" }));
      child.stdin.once("error", stop);
      child.stdout.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > OUTPUT_BYTES) { stop(); return; }
        chunks.push(chunk);
      });
      child.once("close", code => {
        if (code !== 0 || bytes > OUTPUT_BYTES) { finish({ status: "transport_unavailable" }); return; }
        try { finish(validateReply(JSON.parse(Buffer.concat(chunks).toString("utf8")), request, models)); }
        catch { finish({ status: "invalid_projection" }); }
      });
      child.stdin.end(JSON.stringify(request));
    }).then(value => { signal?.throwIfAborted(); return value; });
  }
  return Object.freeze({
    async discover({ signal, historical = false } = {}) {
      const reply = await invoke({ kind: historical ? "discover_history" : "discover" }, signal);
      if (reply.status !== "discovered") return reply;
      partitions = new Map(reply.sources.map(({ key, partition }) => [key, partition]));
      return { status: "discovered", sources: reply.sources.map(({ key, stat }) => ({ key, stat })) };
    },
    readTiming: ({ key, offset = 0, previous = null, anchor = null, deferred = false, signal } = {}) => {
      if (typeof key !== "string" || !HEX.test(key) || !uint(offset) || typeof deferred !== "boolean"
          || (offset === 0 ? anchor !== null && !(typeof anchor === "string" && HEX.test(anchor))
            : typeof anchor !== "string" || !HEX.test(anchor))
          || (previous === null ? offset !== 0 || deferred : !validStat(previous) || offset > previous.size)) {
        throw new TypeError("Invalid SSH timing cursor");
      }
      return invoke({ kind: "timing", key, offset, previous, anchor, deferred, carry: initialCarry(), workThrough: null,
        models: [...models], partition: partitions.get(key) ?? "all" }, signal);
    },
    read: ({ key, offset = 0, previous = null, anchor = null, prefixDigest = null, deferred = false, carry = initialCarry(),
      workThrough = null, workAnchor = null, workPrefixDigest = null, historical = null, signal } = {}) => {
      if (carry && (!Object.hasOwn(carry, "weeklyQuota") || exactKeys(carry.weeklyQuota, ["resetAt","plan","at"]))) carry = { ...carry, weeklyQuota: null };
      if (carry && !Object.hasOwn(carry, "workForeign")) carry = { ...carry, workForeign: false };
      if (typeof key !== "string" || !HEX.test(key) || !uint(offset) || typeof deferred !== "boolean"
          || (offset === 0 ? anchor !== null && !(typeof anchor === "string" && HEX.test(anchor))
            : typeof anchor !== "string" || !HEX.test(anchor))
          || !validCarry(carry, models) || (previous === null ? offset !== 0 || deferred : !validStat(previous) || offset > previous.size)
          || !nullableKey(prefixDigest) || !nullableKey(workPrefixDigest)
          || (workThrough !== null && (!uint(workThrough) || !previous || deferred || workThrough <= offset || workThrough > previous.size
            || typeof workAnchor !== "string" || !HEX.test(workAnchor)))) {
        throw new TypeError("Invalid SSH rollout cursor");
      }
      if (historical !== null && (!exactKeys(historical, ["threadKey","committed","committedAnchor"])
          || !HEX.test(historical.threadKey) || !HEX.test(historical.committedAnchor)
          || !uint(historical.committed) || historical.committed === 0 || historical.committed > 256 * 1024 * 1024
          || workThrough !== null)) throw new TypeError("Invalid historical SSH cursor");
      return invoke({ kind: historical ? "historical" : "read", ...historical, key, offset, previous, anchor, prefixDigest, deferred, carry, workThrough, workAnchor, workPrefixDigest, models: [...models],
        partition: partitions.get(key) ?? "all" }, signal);
    },
  });
}
