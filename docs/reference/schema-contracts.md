---
title: Schema and Contract Lifecycle
date: 2026-08-27
type: reference
status: maintained
last_reviewed: 2026-10-31
---

# Schema and contract lifecycle

The local product uses closed schemas and exact version/hash checks. Legacy
telemetry, contribution preparation, encrypted upload and browser consent
contracts have been removed from source. Existing opt-outs, credentials,
identities, receipts and prepared files are preserved untouched. This source
removal does not change remote services or their data/privacy obligations.

## Ownership map

Personal Pro display names use `prolite` → Pro 100, `pro` → Pro 200 and
`promax` → Pro 500. These names were verified in official Windows Codex package
26.1027.3384.0's numbered-tier billing and usage messages on 2026-10-31.
The local catalog owns the display mapping and generates the browser mirror;
CLI enum display names in the upstream contract ledger remain source evidence,
not an override of these product labels. Names do not establish quota capacity.

Codex quota ingress validates a single app-server response before merging its
canonical `rateLimits` entry with `rateLimitsByLimitId`. Repeated non-null slots
for the same limit must agree on percentage, duration and reset deadline; the
same limit/duration/reset window cannot carry different percentages across slots.
Contradictions fail as `malformed_output` before constructing a collector record,
instead of silently overwriting an entry. This check is local to one response:
successive valid responses may report a lower used percentage, and distinct
limit families or durations are independent observations. Matching duplicates
remain accepted. It does not establish that a contradictory response has been
observed from the provider.

Upstream protocol calls `rateLimits` the historical single-bucket view and
`rateLimitsByLimitId` the multi-bucket view. Both are constructed from the same
usage-read snapshot list, not separate quota requests. With unique limit IDs,
the `codex` entries agree by construction. The public client does not enforce
uniqueness: it appends additional snapshots, selects the first `codex` for the
single view, and collects a last-entry-wins map for the multi view. A duplicate
backend `codex` entry could therefore produce a discrepancy; this is a
conditional source-level path, not an observed backend incident or an expected
quota-recovery condition. See the reviewed
[protocol](https://github.com/openai/codex/blob/f79b26ccbb3116b052544666a181012fb45dc49b/codex-rs/app-server-protocol/src/protocol/v2/account.rs#L356-L368),
[response construction](https://github.com/openai/codex/blob/f79b26ccbb3116b052544666a181012fb45dc49b/codex-rs/app-server/src/request_processors/account_processor.rs#L1220-L1237),
and [snapshot construction](https://github.com/openai/codex/blob/f79b26ccbb3116b052544666a181012fb45dc49b/codex-rs/backend-client/src/client.rs#L642-L680).

Quota RPCs use one process-wide queue, including direct client `request` calls.
The next request starts only after completion, failure or timeout. A timeout
removes its pending response ID, so a late reply cannot resolve a subsequent
read. Closed clients cancel their wait and release their ordered queue slot.
Collection also holds its existing per-state lease. Both account reads bracket
the quota read; known account or plan disagreement rejects the result with a
bounded `request_failed` error. Missing identity remains explicitly unattributed
and cannot establish account-bound calculation continuity.

Local collector record IDs order separate observations sharing a timestamp.
They remain private iteration/publication metadata, including worker transport,
and never enter dashboard DTOs. Current quota publication is independent of
history generation; the overview balance uses the independently published weekly
`codex` window. A new balance invalidates previously computed remaining-hour
outputs until analysis recomputes them. `task-workload-v21` retains recovery
stages and applies proven inclusive usage-gap ranges only to intersecting
receipt windows. Unknown or legacy whole-source gap extents remain unavailable;
missing usage cannot produce zero expected consumption. Daily classification can
use a grade shared by both work-time bounds when an open task is the only
timing gap. This analysis policy uses the existing persisted schema and cache
format. Rolling work-hour estimates aggregate independently closed same-account,
same-plan samples within each lookback across quota cycles; a reset does not
discard earlier valid samples. Pairing never crosses a reset or plan boundary. See
[workload semantics](./local-index-schema.md#source-state).

The local single-account capacity policy permits the selected same-plan
historical fit as an estimation input without assigning it to the current
account. Explicit foreign-account inputs and known account-change boundaries
remain refused/separated. Existing estimate labels, DTOs and persisted formats
are unchanged; the [expected-line contract](../design/composition-aware-expected-line.md#historical-plan-comparison-populations)
records the owner's 2026-11-10 decision.

| Contract | Canonical source | Output and validation |
| --- | --- | --- |
| Current local export v1 | `schemas/local-export-v1/` and `contracts/local-export-v1/field-policy.json` | `generated/local-export-v1-field-dictionary.json`, `generated/local-export-v1-compatibility.json`; `pnpm run export:contract:check` |
| Current local export set v1 | `schemas/local-export-set-v1/manifest.schema.json` | Exact schema digest, compressed artifact and record verification; export tests |
| Local Codex plan/model vocabulary | `packages/codex-catalog/` public root | `apps/web/public/codex-catalog.generated.js`; `pnpm run codex:browser:check` |
| Recoverable export deletion | `schemas/export-deletion-v0.4/journal.schema.json` plus earlier transaction schemas | New v0.4 journals only for local export set v1; original journal/commit validators retained only for exact interrupted-transaction recovery |
| Workspace discard | `schemas/export-workspace-discard-v0.2/` | Exact U64 identity commitments; token-only journal, preflight, marker and receipt. Original v0.1 schema bytes remain frozen; current runtime refuses v0.1 transactions without migration. |
| Historical accounting snapshot | `schemas/provider-accounting-snapshot-v0.1.schema.json` | Retained accounting readback only; no retired provider collection |
| Historical synthetic evidence | `schemas/product-synthetic-v0.1/` | Frozen evidence readback, no preparation or transport entrypoint |
| Release evidence | `schemas/release-evidence-v1/manifest.schema.json` | Exact candidate manifest/artifact validator; release gates remain separate |
| Frozen R7 release/resource evidence | `schemas/r7-release-evidence-v0.1/`, `schemas/r7-resource-benchmark-v0.1/` | Original `generated/r7-*.json` bytes remain historical readback; generation is retired |

Root schemas are canonical, not copies of a telemetry workspace package. The
local export generator inventories exactly six schemas and requires a reviewed
purpose, privacy class, retention class, local-only eligibility, Codex provenance
and limitation for every declared field. Its outputs are deterministic. Change
canonical inputs and run `pnpm run export:contract:generate`; never edit generated
artifacts by hand. The local browser catalog has its own generator and contains
no consent or upload API.

Workspace discard v0.2 commits to canonical decimal U64 Node filesystem
identities read with BigInt stats, through plan, confirmation, recovery and
quarantine/control cleanup. Its commitment domains use v2; no identity passes
through Number. Invalid or out-of-range identities are refused. Native Windows
U128 file identities are a separate contract and are not truncated into this
one. Public token helpers require canonical identity strings. Counts, byte
bounds, fixed removal order and token lengths are unchanged; raw identities and
private paths remain absent from persisted controls. Prior confirmation tokens
cannot authorize a new plan. Current validators admit v0.2 only; prepared,
committed, quarantined and terminal v0.1 controls/receipts are preserved and
refused. Interrupted v0.1 recovery needs a separate protected-copy review;
there is no relabeling, token reinterpretation or permanent legacy writer.

## Local export v1

Complete Codex rollout JSON is decoded once at the provider fact boundary.
Source ownership, declaration states and receipt quantity validation are shared;
accounting finalization and timing qualification remain distinct projections.
Unknown fields and content are omitted. Transient tool/surface/quota annotations
and the separate local cwd channel are not arbitrary raw-record extensions.
An unrecognized model subject also stays in transient private metadata only.
Export injects the existing keyed projector and immediately retains its closed
model descriptor, preserving prior HMAC bytes without serializing the source label.
Same-turn declarations merge one field at a time through the fact core. Omission
keeps that field's evidence and time; an older declaration cannot overwrite a
newer one. Different values at the same time leave only that field unknown until
a later declaration resolves it. Model, effort and tier eligibility cannot borrow
one another's timestamps, and unknown model attribution does not erase independently
proved timing or quantities.

Current scanning uses `codex-log-scan-v17`, export checkpoint scanning uses
`codex-export-checkpoint-scan-v0.12`, and timing parser provenance is 26. Timing
schemas remain primary 14 and supplement 15; available older-parser sources use
the existing bounded staged replacement. Previously blocked local forks can
therefore recover without deleting history. A missing response-speed window
does not itself invalidate an independently proved TTFT or full-turn duration.

Export checkpoint state is `codex-checkpoint-state-v0.4`: its closed state keeps
own-context proof separate from model presence and persists independent model and
tier declaration times with each atomic checkpoint. Older workspace tuples are refused for resume;
the workspace SQL schema does not change.

SSH observation wire version 1 carries only closed observations and digest
identities. Resume `factVersion:2` has 18 closed keys: the established ten, version,
`contextAt`, `settingsAt`, and independent `modelAt`, `tierAt`, `effortAt`,
`settingsModelAt`, `settingsTierAt`. Missing timestamps in legacy ten-key or v1
13-key carry remain unknown; v1 can carry its previously proved model time forward.
New receipts retain quantities while unproved attribution stays unknown. Omitted
fields preserve their own same-turn evidence and time; explicit null clears only
that field. A future tier declaration cannot invalidate an already proved model.
This is resume-state versioning,
not a claim that published older prefixes were replayed. Unknown future carry
versions fail before SSH reads and stay source-local gaps. No new SQL tables
or collector database/checkpoint schema are introduced by this consolidation.
The collector's per-source projection anchor binds the existing cursor and legacy
state to its new evidence fields. A missing or mismatched extension triggers bounded
source-header revalidation; it does not authenticate the account. Original legacy
state can continue independent token/quota updates, while extensions changed by an
older writer lose unproved time or copy-boundary continuity until reconstructed.

Bundles use `local-usage-metadata-bundle-v1`; record and receipt versions also
have distinct local v1 identities. The compatibility tuple is
`local-export-compatibility-v1`, with exact schema/policy/registry hashes and
Codex-only adapter declarations. It carries no sharing consent, enrollment,
hosted destination or retired-provider adapter. Its contract is `local_only`,
`transportReady: false`, `backwardCompatibility: none`.

The current plan allowlist comes from the reviewed Codex vocabulary, including
`sci` and `sci_plus`. The current model vocabulary uses the independent catalog.
Neither registry defines an allowance capacity or entitlement. Unknown models
are withheld/fingerprinted and unknown plans remain explicit. Provider windows
and measured percentages remain observations, never a fixed quota.

Local sets use `local-export-set-manifest-v1`, an independent contract/schema
digest and `local-export-set-manifest-receipt-v1`. Current producers and verifiers
reject prior telemetry bundles, receipts, compatibility tuples and export-set
v0.1/v0.2/v0.3. There is no reader, conversion, retry adapter or relabeling for
those payloads. Regenerating from available source is a new operation; existing
files and identity material are not overwritten or removed by this cutover.
Record/byte/chunk/time/memory ceilings, canonical packing, gzip integrity and
exact replay/deduplication checks remain in force. The source-file ceiling is
100,000. Windows is the only current export platform.

Deletion planning accepts only a currently verified local export set. A new
v0.4 journal binds that version and exact filesystem identities. Previously
committed deletion journals retain their original validators, hashes and fixed
filename resolution so an interrupted transaction can finish against its exact
inventory. This is file-transaction recovery, not acceptance or conversion of
old telemetry payloads. Uncommitted old exports cannot enter a new deletion plan.
Unknown journals, replacement files, digest or identity mismatches fail closed.
No deletion is performed by schema generation or ordinary tests.

## Closed privacy boundary

Export starts with a fresh allowlist, never a copy-and-redact operation. Objects
are closed; fields, strings, timestamps, arrays and numbers are bounded. Unknown
source properties are omitted. Prompt/response content, commands, credentials,
raw identities, private paths and free text stay excluded from derived artifacts.
Negative tests cover nested unknown keys, unsafe values, unsupported versions,
wrong providers and bounded content-free validation errors.

Schema changes require coordinated producers, consumers, policy, public APIs,
generated outputs, rejection/replay tests and maintained documentation. Use a new
version whenever valid bytes would acquire a different meaning. Never silently
reinterpret old versions or weaken a validator to admit invalid state.

## Accounting and retained local state

Local API valuation methodology is `provider-neutral-api-price-equivalent-v0.4`
and replay materialization is `local-replay-safe-accounting-v0.26`. Current
companion readers and writers require `source_native` context behavior: absent
context remains unavailable rather than becoming observed zero. An inferred
input total is usable only when its component observations are complete; known
explicit context, including observed zero, remains authoritative. The memoized
pricer derives context thresholds from the reviewed public cards and falls back
to the full ledger for incomplete evidence. Old materialization is withheld for
rebuild; the retired `legacy_zero` adapter and legacy source mode are refused.
Missing input context cannot become observed zero. This does not
rewrite stored source observations or alter retained price-card evidence.
Old formats are accepted only by the explicit one-time copy converter;
v0.24/v0.25 results are retained losslessly as historical evidence in a new envelope,
not interpreted by runtime compatibility or relabelled as v0.26. Settings v7 adds a closed billing policy with two booleans. Exact v6 records
load with both adjustments enabled and are persisted as v7 on the next save.
Settings v5 still require explicit conversion. The local pricing version
separates cached amounts, work reports and retained dashboard projections. The selected unknown-speed policy
and active custom ratio are part of cache calculation identity. Missing or empty token observations
are unavailable, while explicitly observed zero remains zero. Valid `Date`
timestamps and their canonical ISO strings select the same event-time prices.
The accounting cache may carry a `local-accounting-freshness-v1` envelope with
`windows`, `timeline`, `quota`, `calibration`, `weeklyApiIntervals`, and
`planScope` components; once present, every component and the window digest
proof are validated. `weeklyCalibrationInput.analysisMethodVersion` identifies
the quota analysis method. Results without the current method are withheld from
current analytics and rebuilt atomically in the same v0.26 container. Passive
reset continuity v0.2 retains each track's high-water and pending drop across
restarts. The reader can replay the bounded observations saved in v0.1.
The incremental window cache is a collector-state
`accounting_window_cache` meta row (envelope v1, cache v3), never a separate
file. The calibration interval is a closed collector-state
`accounting_calibration_settings` meta row (`local-accounting-calibration-settings-v1`)
with exactly `intervalHours` (6, 12, 24, 72, or 168) and `changedAtMs`; a
missing or invalid row reads as the 24-hour default, and the next accepted
write replaces it with a validated row. Price-card provenance is bounded at 256
distinct cards per period. A
period that exceeds the bound fails construction with
`accounting_price_card_provenance_limit`; a larger stored period is invalid
rather than truncated.

The accounting fast path can publish a fresh `weeklyApiIntervals` component
while the fitted calibration remains retained. If the chart projection is
unavailable, the previous curve keeps its own calculation time and evidence
cutoff in the freshness envelope.

`weekly-api-interval-v2` records observed quota-axis endpoints and a
report-local cycle ordinal in each row's `quotaPosition`. Explicit `null`
means the endpoints or cycle cannot be established. A known quota position
can coexist with an unavailable cost. `apiUsd` is the interval amount and
`weeklyUsd` is the interval's full-week equivalent. The chart uses the same
validated accounting generation in both views. A cached v1 projection is an
outdated derived result. The first ordinary refresh rebuilds and replaces the
accounting cache from the committed index, including when ingestion adds no
facts. The persisted index and historical preservation envelopes retain their
existing formats. The runtime validators accept only the current interval
format.

Quota interval calculation retains source occurrence order privately. A rollout
timestamp records when a cached reading was logged; it does not establish a
shared provider measurement across sessions. A same-window value disagreement
between independently consistent sources leaves a gap. The first subsequent
clean reading establishes a new absolute anchor; a later increasing reading
from a common advancing source can resume positions in the original cycle.
Neither the missing deduction nor its cost is allocated to the resumed interval.
Missing provenance, material drops, unresolved plan/reset boundaries and positive
account conflicts do not use this local recovery. Legacy unattributed evidence
keeps its existing conditional status. Calculation method v2 invalidates older
derived caches even when indexing adds no facts; raw observations and the
persistent index schema are unchanged.

Generic reset evidence assigns distinct cycle identities when a provider
reuses a scheduled deadline. Exact duplicate observations retain coverage
from each contributing dataset. A rolling forecast uses only distinct cycles
whose last observation precedes the new cycle's first observation.

The quota-analysis public API owns `SSH_QUOTA_RESET_TOLERANCE_MS` (60,000 ms).
SSH trajectory admission and weekly API projections use this same tolerance
for inferred reset timestamps; explicit reset evidence retains its exact match
requirement. This does not change reset classification or persisted formats.


## Local model performance

`model-performance-daily-v1` groups qualified measurements by UTC completion
day, provider, model, reasoning effort, speed method, speed mode/evidence source
and API tier. Its independent TPS, TTFT and full-completion histograms retain
eligible sample counts, conservative integer extrema and speed token/duration
sums. Completion is positive integer milliseconds; measured zero TTFT is valid. `performance-histogram-v1` fixes the bucket
edges for every contributor/client and includes explicit tails. Counts and integer units remain bounded by
JavaScript's safe-integer range. Typed storage retains only populated bucket
indexes/counts, typed cohort dimensions and the bounded integer summaries.

The helper merges already-qualified distributions and returns approximate
Type-7 P10/P25/median/P75/P90 estimates with bounds and method metadata. Bands
are null below five observations; a sparse median remains available. It does
not deduplicate turns across devices. Compatible reports may be pooled as
reported samples; copied histories can overlap. No per-turn membership artifact
is collected. A measurement digest identifies canonical content, not unique
source membership.

This family is staged independently of usage v1.2. Its source includes separate
capability and authorization routes, encrypted report delivery, typed cohort and
bucket storage, idempotent per-device report revisions, and owner-erasure/restore
coverage. Usage consent cannot authorize performance. Local timing source and
scheduler integration are qualified separately from hosted chart publication.
Timing SQLite schemas are primary 14 and supplement 15. Measurement methods
remain 2 and 3. The correlation-key record retains
`usage-monitor-timing-identity-v1`. Each source keeps its own turn observation
and independently staged replacement. The projection selects one observation
per logical turn or withholds conflicting measurements. Only a verified local
rollout can associate a retained pre-v23 turn key with its current key.

Ordinary opens inspect the store read-only before SQLite write configuration.
Unknown schemas, parser revisions, or identity markers are refused. The explicit
[protected timing copy transition](../decisions/2026-11-29-timing-source-observations.md)
admits schemas 12 and 13, preserves the predecessor, and verifies the copied
observations, cursor state and projection. Ordinary startup performs no schema
transition. Older writers refuse the successor schema.

Dashboard performance schema 8 (method 6) carries exact model IDs without
display labels. The Codex catalog defines the ordered performance subset
independently of pricing. Reporting reads it from the public package, and
the dashboard resolves names from its generated mirror. The parser also
retains the timing-only `auto-review` identity outside that subset.
Source-scoped v8 snapshots keep older files untouched. Only response-timed
turns contribute to speed. Full-turn estimates are disjoint from speed
and may appear without any measured speed. For each model, timedResponses
counts segments used in speed and observedResponses counts recorded response
opportunities, including untimed ones. Counts cannot exceed 512 per turn.
Coverage is unavailable when no responses were observed.

Timing parser revision 28 keeps the eligibility of revision 27 for the reviewed
catalog except the forecast placeholder and automatic review. Available
sources replay through staged replacement for both timing stores. No date
or price can establish a missing model. Earlier parsers refuse newer
checkpoints. Restoring only a dashboard snapshot cannot downgrade them.

Local dashboard buckets qualify each TPS and TTFT measurement against the
snapshot bounds before aggregation. An out-of-range measurement is omitted
from its metric while the turn count and other qualified measurements remain.

SQLite error 776 can invoke the separate native hot-journal recovery capability.
It holds exclusive original main and journal byte locks, recovers a bounded
protected copy and verifies schema, key, parser and integrity before restoring
through the held handles. The original main bytes are flushed and verified
before invalidating the journal. Normal read-only admission repeats afterward.

Plain and Zstd representations share a logical source. Plaintext wins when both
are present. The stores share a bounded in-memory decoder and retain cursors
and staging through restart. An unchanged compressed source skips decoding.
Verified sources can replay their rows in bounded chunks. Missing sources and
failed or incomplete replacements retain their last published observations and
parser provenance. Previously unavailable measurements remain unavailable.
Receipt timing wins when qualified, with tool-free timing as a single-sample
fallback. The retired upload field dictionary is outside the local runtime.
The [performance specification](../design/2026-09-20-performance-telemetry-contract.md)
records the measurement, overlap, policy, delivery, erasure, restore and UI requirements.
Those gates must not delay continuity collection or alter cache calculations.


### Exact local filesystem identities

Collector source plan v0.3 and supplemental source plan v3 serialize `device`
and `inode` as canonical unsigned decimal strings, bounded to U64 and U128
respectively. Native path and held-handle identity remain exact before any
source content is read. The primary Codex and collector plan validators share
the reviewed field-aware identity normalization. New collector and supplemental
plans reject Number identities, older versions and unknown versions. Their
commitment domains advance together; restart reconstruction preserves the exact
current plan and digest. Private source-plan bundles use v0.3 and reject old
envelopes before invoking source verification. Account/session pseudonym
derivation, quota occurrence identity and secrets are unchanged.

Local export workspace v2 uses physical schema 8. Both primary and supplemental
identities use exact canonical decimal TEXT with distinct U64/U128 SQL bounds,
without a supplemental `u64:` codec. These are private workspace bindings and
do not enter the public source summary. Numeric affinity must never coerce
either identity. Existing retired-provider metadata never enables source access
or resume, and no retired-provider plan can be created.
Only physical schema 8 is executable in the current reader. Earlier schema 4/5/6/7 workspaces
are refused before writable configuration and retained unchanged as archives;
there is no compatibility reader, conversion or schema relabeling. Start new
preparation from available sources, retaining any earlier sealed evidence and
identity metadata. Source ordinals remain stable. The completed tier scan stores
its exact line count atomically with the phase transition; a resumed auxiliary
scan reserves that count durably before reading. An interrupted attempt can
consume its reservation but cannot evade the cumulative line budget. Missing
or contradictory counts fail closed. Committed deletion recovery remains
available for its exact records.


## Evidence and validation

`pnpm run export:contract:check`, `pnpm run codex:browser:check`, isolated export,
privacy, deletion/recovery and browser tests, architecture checks and documentation
preflight establish source behavior. Runtime, native Windows filesystem/credential,
installed application, CI, signed artifact and remote deployment gates remain
separate. R7 is frozen historical readback: no new receipt/evidence generation or v0.2 schema
is supported. Frozen R7 receipt bytes are never regenerated to accommodate this change;
see the [R7 preservation runbook](../runbooks/2026-08-19-r7-release-evidence-receipt-maintenance.md).
