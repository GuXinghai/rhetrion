import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { decodeSshRolloutObservation, SSH_ROLLOUT_OBSERVATION_VERSION,
  SSH_ROLLOUT_PROJECTION_PYTHON } from "./ssh-codex-rollout-projection.js";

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
const LEGACY_CARRY_KEYS = ["threadKey", "turnKey", "settingsModel", "settingsTier", "model", "tier", "effort", "billingSurface", "weeklyQuota", "workForeign"];
const V1_CARRY_KEYS = [...LEGACY_CARRY_KEYS, "factVersion", "contextAt", "settingsAt"];
const FIELD_TIME_KEYS = ["modelAt", "tierAt", "effortAt", "settingsModelAt", "settingsTierAt"];
const CARRY_KEYS = [...V1_CARRY_KEYS, ...FIELD_TIME_KEYS];
const EVIDENCE_KEYS = ["model", "tier", "effort", "billingSurface", "weeklyQuota"];
const tokenKeys = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "output_tokens", "reasoning_output_tokens", "total_tokens"];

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

${SSH_ROLLOUT_PROJECTION_PYTHON}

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
    models = set(request["models"])
    historical = request["kind"] == "historical"
    archived = historical and path.name.endswith(".zst")
    expected_thread = project_id("thread",NAME.fullmatch(path.name[:-4] if archived else path.name)[1])
    if historical and request["threadKey"] != expected_thread: return {"status":"replaced"}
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
    observations = []
    for line in lines[:-1]:
        end += len(line)+1
        observation = project_observation(line,end,models)
        if observation is not None: observations.append(observation)
    if data and end==offset and offset+len(data)<before["size"]:return {"status":"line_limit"}
    anchor=hashlib.sha256((boundary+data[:end-offset])[-ANCHOR:]).hexdigest()
    prefix_digest = None
    if prefix is not None:
        prefix.update(data[:end-offset])
        prefix_digest = prefix.hexdigest()
    verification_bytes = len(boundary)+offset+(through or 0)+min(through or 0,ANCHOR) if verify_prefix else 0
    return dict(status="page",version=OBSERVATION_VERSION,stat=before,offset=end,anchor=anchor,
        prefixDigest=prefix_digest,bytesRead=len(data),verificationBytes=verification_bytes,
        observations=observations,threadKey=expected_thread,
        deferred=bool(lines[-1]) and offset+len(data)==before["size"])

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
    && carry.factVersion === 2
    && ["contextAt", "settingsAt", ...FIELD_TIME_KEYS].every(key => carry[key] === null || uint(carry[key]) && carry[key] <= 8_640_000_000_000_000)
    && typeof carry.workForeign === "boolean"
    && [carry.threadKey, carry.turnKey].every(key => key === null || typeof key === "string" && HEX.test(key))
    && (carry.settingsTier === null || TIERS.has(carry.settingsTier))
    && (carry.settingsModel === null || carry.settingsModel === "unknown" || models.has(carry.settingsModel));
}

const initialCarry = () => ({
  threadKey: null, turnKey: null, settingsModel: null, settingsTier: null, model: null, tier: null,
  effort: null, billingSurface: "unknown", weeklyQuota: null, workForeign: false,
  factVersion: 2, contextAt: null, settingsAt: null,
  modelAt: null, tierAt: null, effortAt: null, settingsModelAt: null, settingsTierAt: null,
});

function validTokens(tokens) {
  if (!exactKeys(tokens, tokenKeys)
      || !tokenKeys.every(key => uint(tokens[key]) || key === "cache_write_input_tokens" && tokens[key] === null)) return false;
  return tokens.input_tokens + tokens.output_tokens === tokens.total_tokens
    && tokens.cached_input_tokens + (tokens.cache_write_input_tokens ?? 0) <= tokens.input_tokens
    && tokens.reasoning_output_tokens <= tokens.output_tokens;
}

function validUsedPercent(value) {
  return Number.isFinite(value) && value >= 0 && value <= 100;
}

const nullableKey = value => value === null || typeof value === "string" && HEX.test(value);
function validateReply(value, request, models) {
  if (exactKeys(value, ["status"]) && ["missing", "changed", "replaced", "unavailable", "line_limit", "verification_limit"].includes(value.status)) return value;
  if (["discover", "discover_history"].includes(request.kind)) {
    if (exactKeys(value, ["status", "sources"]) && value.status === "discovered"
        && Array.isArray(value.sources) && value.sources.length <= 32768
        && value.sources.every(item => exactKeys(item, ["key", "stat", "partition"]) && typeof item.key === "string"
          && HEX.test(item.key) && validStat(item.stat) && typeof item.partition === "string" && PARTITION.test(item.partition))
        && new Set(value.sources.map(item => item.key)).size === value.sources.length) return value;
    return { status: "invalid_projection" };
  }
  if (exactKeys(value, ["status", "bytesRead"]) && value.status === "unchanged" && value.bytesRead === 0
      && request.previous !== null && (request.deferred || request.offset === request.previous.size)) return value;
  const timing = request.kind === "timing";
  if (!exactKeys(value, ["status", "version", "stat", "offset", "anchor", "prefixDigest", "bytesRead", "verificationBytes", "observations", "threadKey", "deferred"])
      || value.status !== "page" || value.version !== SSH_ROLLOUT_OBSERVATION_VERSION
      || !validStat(value.stat) || !uint(value.bytesRead) || value.bytesRead > PAGE_BYTES
      || typeof value.anchor !== "string" || !HEX.test(value.anchor)
      || !(timing ? value.prefixDigest === null && value.verificationBytes === 0
        : typeof value.prefixDigest === "string" && HEX.test(value.prefixDigest)
          && value.verificationBytes === Math.min(request.offset, ANCHOR_BYTES) + request.offset
            + (request.workThrough ?? 0) + Math.min(request.workThrough ?? 0, ANCHOR_BYTES))
      || !uint(value.offset) || value.offset < request.offset || value.offset > value.stat.size
      || value.offset - request.offset > value.bytesRead || typeof value.deferred !== "boolean"
      || typeof value.threadKey !== "string" || !HEX.test(value.threadKey) || !Array.isArray(value.observations)
      || request.workThrough !== null && (value.offset > request.workThrough
        || value.bytesRead > request.workThrough - request.offset || value.offset <= request.offset)) return { status: "invalid_projection" };
  if (request.carry?.threadKey !== null && request.carry?.threadKey !== undefined && request.carry.threadKey !== value.threadKey)
    return { status: "replaced" };
  let prior = request.offset;
  const observations = [];
  for (const item of value.observations) {
    const observation = decodeSshRolloutObservation(item, models);
    if (observation === null || observation.end <= prior || observation.end > value.offset) return { status: "invalid_projection" };
    observations.push(observation);
    prior = observation.end;
  }
  return { ...value, observations };
}

function validProjectedPage(page, request, models) {
  if (!exactKeys(page, ["rows", "work", "quota", "carry", "rejectedUsage"]) || !validCarry(page.carry, models)
      || !uint(page.rejectedUsage) || page.rejectedUsage > request.pageEnd - request.offset
      || !Array.isArray(page.rows) || !Array.isArray(page.quota) || !Array.isArray(page.work)
      || request.workThrough !== null && (page.rows.length !== 0 || page.quota.length !== 0)) return false;
  let prior = request.offset;
  for (const row of page.rows) {
    if (!exactKeys(row, ["responseKey", "threadKey", "turnKey", "at", "end", "tokens", "evidence"])
        || typeof row.responseKey !== "string" || !HEX.test(row.responseKey)
        || typeof row.threadKey !== "string" || !HEX.test(row.threadKey) || !nullableKey(row.turnKey)
        || !uint(row.at) || !uint(row.end) || row.end <= prior || row.end > request.pageEnd || !validTokens(row.tokens)
        || !validEvidence(row.evidence, EVIDENCE_KEYS, models) || row.evidence.weeklyQuota !== null
          && Math.abs(row.at - row.evidence.weeklyQuota.at) > 120_000) return false;
    prior = row.end;
  }
  prior = request.offset;
  for (const row of page.quota) {
    if (!exactKeys(row, ["plan", "resetAt", "at", "end", "turnKey", "usedPercent"])
        || !validUsedPercent(row.usedPercent) || !["pro", "prolite", "plus"].includes(row.plan)
        || !uint(row.resetAt) || row.resetAt === 0 || row.resetAt > Math.floor(Number.MAX_SAFE_INTEGER / 1000)
        || !uint(row.at) || typeof row.turnKey !== "string" || !HEX.test(row.turnKey)
        || !uint(row.end) || row.end <= prior || row.end > request.pageEnd) return false;
    prior = row.end;
  }
  prior = request.offset;
  for (const row of page.work) {
    if (!exactKeys(row, ["taskKey", "kind", "at", "end", "durationMs"])
        || typeof row.taskKey !== "string" || !HEX.test(row.taskKey) || !["start", "complete", "abort"].includes(row.kind)
        || !uint(row.at) || !uint(row.end) || row.end <= prior || row.end > request.pageEnd
        || row.durationMs !== null && (row.kind !== "complete" || !uint(row.durationMs))) return false;
    prior = row.end;
  }
  return true;
}

const remoteCommand = "python3 -I -c '" + PROJECTOR.replaceAll("'", "'\"'\"'") + "'";
const sshOptions = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "StrictHostKeyChecking=yes",
  "-o", "UpdateHostKeys=no", "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no"];

/** The caller supplies an explicitly selected SSH destination. */
export function createSshCodexRolloutReader({ executable, alias, reviewedModelIds = [], spawnProcess = spawn, timeoutMs = 20_000, projectObservations }) {
  if (typeof executable !== "string" || !win32.isAbsolute(executable) || !ALIAS.test(alias)
      || !Array.isArray(reviewedModelIds) || reviewedModelIds.length > 128
      || !reviewedModelIds.every(model => typeof model === "string" && /^[a-z0-9._-]{1,96}$/u.test(model))
      || !uint(timeoutMs) || timeoutMs === 0 || timeoutMs > 60_000
      || projectObservations !== undefined && typeof projectObservations !== "function") throw new TypeError("Invalid SSH rollout reader configuration");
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
      const { carry: _carry, ...wireRequest } = request;
      child.stdin.end(JSON.stringify(wireRequest));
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
      return invoke({ kind: "timing", key, offset, previous, anchor, deferred, workThrough: null,
        models: [...models], partition: partitions.get(key) ?? "all" }, signal);
    },
    read: ({ key, offset = 0, previous = null, anchor = null, prefixDigest = null, deferred = false, carry = initialCarry(),
      workThrough = null, workAnchor = null, workPrefixDigest = null, historical = null, signal } = {}) => {
      if (carry?.factVersion !== undefined && ![1, 2].includes(carry.factVersion)) {
        throw Object.assign(new TypeError("SSH fact resume version is unavailable"), { code: "codex_ssh_fact_version_unavailable" });
      }
      if (carry && (!Object.hasOwn(carry, "weeklyQuota") || exactKeys(carry.weeklyQuota, ["resetAt","plan","at"]))) carry = { ...carry, weeklyQuota: null };
      if (carry && !Object.hasOwn(carry, "workForeign")) carry = { ...carry, workForeign: false };
      if (exactKeys(carry, LEGACY_CARRY_KEYS)) carry = { ...carry, factVersion: 2, contextAt: null, settingsAt: null,
        modelAt: null, tierAt: null, effortAt: null, settingsModelAt: null, settingsTierAt: null };
      else if (exactKeys(carry, V1_CARRY_KEYS) && carry.factVersion === 1) carry = { ...carry, factVersion: 2,
        modelAt: carry.model === null ? null : carry.contextAt, tierAt: null, effortAt: null,
        settingsModelAt: null, settingsTierAt: null };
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
      if (typeof projectObservations !== "function") throw new TypeError("SSH fact projection is required");
      const request = { kind: historical ? "historical" : "read", ...historical, key, offset, previous, anchor,
        prefixDigest, deferred, carry, workThrough, workAnchor, workPrefixDigest, models: [...models],
        partition: partitions.get(key) ?? "all" };
      return invoke(request, signal).then(async page => {
        if (page.status !== "page") return page;
        const sourceBinding = { threadKey: page.threadKey, identityEncoding: "ssh-projected-v1" };
        let projected;
        try { projected = await projectObservations({ observations: page.observations, sourceBinding, carry, request }); }
        catch { return { status: "invalid_projection" }; }
        signal?.throwIfAborted();
        if (!validProjectedPage(projected, { ...request, pageEnd: page.offset }, models)) return { status: "invalid_projection" };
        return { status: "page", stat: page.stat, offset: page.offset, anchor: page.anchor, prefixDigest: page.prefixDigest,
          bytesRead: page.bytesRead, verificationBytes: page.verificationBytes, deferred: page.deferred, ...projected };
      });
    },
  });
}
