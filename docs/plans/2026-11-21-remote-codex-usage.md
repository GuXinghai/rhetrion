---
title: Incremental statistics for Codex SSH sessions
date: 2026-11-21
type: plan
status: implementation-started
---

# Outcome and evidence

Count usage from explicitly selected Codex SSH sources in both the current-load
view and full history. Use the timestamped rollout path for exact response
accounting and historical coverage. Retain the cumulative account RPC sampler
as separate experimental evidence because the live RPC did not return per-thread
usage. Source status and unaudited coverage must remain visible.

Starting checkout `d8bd8b7f` has an existing GPT-6.2 working diff. Preserve it.
Read-only investigation identified two active Codex SSH targets and found
rollout candidates in both by directory metadata. It did not verify the
contents, current owner, history coverage, or cross-host handoff. The upstream
[account protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/account.rs)
and [thread breakdown](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/thread_usage.rs)
expose an optional cumulative response per thread. Actual remote availability,
reporting delay, group completeness, and access under the production client
remain qualification requirements.

The first implementation includes the per-thread request, strict usage
projection, difference calculation, due-time/concurrency controls, and a
versioned SQLite checkpoint/interval schema on a caller-owned connection.
Synthetic tests cover unchanged counters, restart, missed polls, cancellation,
stale writers, and atomic rollback. No production profile opens this store yet.

A read-only retry against both SSH targets found running Codex app-server
processes but no owner-owned socket at the default or explicit Unix listener
paths examined. Neither existing proxy completed the probe. The probe did not
distinguish which stage failed. The local app-server returned no `threadUsage`
for one thread identified through remote filename metadata. A control query
for one thread from the local current-account list returned `threadUsage: null`.
The [upstream handler](https://github.com/openai/codex/blob/main/codex-rs/app-server/src/request_processors/account_processor.rs)
maps backend 403 and 404 responses to missing thread usage, so a null RPC field
alone cannot identify the backend cause. This leaves the read path unqualified. A
future positive response proves availability for the selected thread; it does
not assign a cumulative interval to a remote host after handoff. Qualify
continuous attribution before admitting it. Keep precise backfill separate.

## Rollout extraction evidence

The [upstream rollout policy](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/policy.rs)
persists response-level `token_usage_record`, legacy `event_msg/token_count`,
and `turn_context`. Rhetrion already handles these forms. Response accounting
checks logical response identity and suppresses duplicate and legacy overlap.
Legacy accounting carries the cumulative baseline and uses model evidence from
the record or its preceding context. A tail sample can expose usage records
without establishing their model, baseline, owner, or exact coverage.

On 2026-11-21, five isolated parser and index test files passed 83 tests with
one Windows replacement test skipped. The evidence covers GPT-6.2 Astra model
recognition, checkpoint recovery across reopen, unchanged refresh, exact append
offset, incomplete tails, and overlap correction. A committed-prefix rewrite or
new modern accounting evidence can require reprocessing the affected rollout.
These tests use local synthetic data. The first SSH inventory checked metadata
only. After subsequent explicit authorization, read-only probes processed the
newest active rollout on each of the two existing SSH targets in remote memory.
Each probe read at most 4 MiB plus one boundary byte. Both samples contained
response-level and legacy usage records. One contained 139 distinct responses
with positive token counts, valid timestamps, and same-turn GPT-6.2 Astra
context in the sample. The latest such record was 29 minutes old at observation,
with none in that sample's last 15 minutes. This is a bounded spot check using
the remote clock and a conservative model-context filter. The other sample
contained records associated with GPT-6.2 Sol by the initial context probe.
On repeat metadata checks neither file had changed, so both read zero additional
payload bytes. Only numeric aggregates left the hosts.

The original experiment validated a closed response projection and staged
pages of up to 4 MiB. It checked the incoming 4 KiB boundary and attached
the byte cursor to each staging transaction. In the installed local
index at generation 478, neither of the sampled remote rollouts had a matching
committed response fingerprint (701 and 232 distinct responses in the samples).
The synthetic overlap test exercises identical and conflicting local matches
and conservatively holds a known thread with no matching exact response.
The refreshed reader and in-memory stage later ingested the same 701 and 232
responses. Five consecutive checks of each source observed no change and did
zero payload reads, zero boundary reads and zero SQLite writes. No natural
append occurred in that observation window. Synthetic append and replay
fixtures cover checkpoint advancement and duplicate suppression.

The companion now accepts an explicit comma-separated list of up to two SSH
aliases through `USAGE_MONITOR_CODEX_SSH_TARGETS`. The normal unified-index
refresh publishes exact remote response facts and their source cursor in one
transaction. Transport runs outside the foreground work and a completed page
can publish on a later index refresh. The full-history report and current workload read the same
committed facts. Matching local and remote response fingerprints count once.
Quota comparisons with unverified SSH account attribution remain partial.
An unchanged remote cursor produces no fact or publication update.
Each SSH refresh checks the newest discovered rollout before rotating through
older files. A failed rollout read leaves its cursor in place and does not
block another file on the same host. A transport failure defers that host.
An append verifies the whole committed prefix on the host, up to 256 MiB.
A detected replacement replays from zero into a separate physical generation.
Ambiguous overlap and reads over the verification budget leave a coverage gap.
The rollout filename and first matching session header bind the source.
Copied ancestor headers cannot replace that identity or contribute their
responses. The SSH projection can carry a weekly reset and plan. Local quota
attribution requires additional evidence tying the observation to the source
registration and the local account. Legacy interval receipts and the global
shared-account setting do not qualify retained SSH facts for local quota.

An owner can declare an exact interval using
`USAGE_MONITOR_CODEX_SSH_QUOTA_BINDINGS`. The value is a JSON array with at most
32 entries. Each entry has `alias`, `sourceKey`, `accountScopeToken`, `planType`,
`resetAtMs`, `fromMs` and `throughMs`. The alias must still be configured.
The source key is the lowercase hex of `source.source_local` for the confirmed
generation in the owner-only index. The account scope token is the collector's
local pseudonym derived by `localCollectorQuotaRecordScopeToken`. Keep both
values private. Time bounds use UTC epoch milliseconds within one weekly
cycle, with an exclusive upper bound. A declaration alone never proves shared
quota. The collector needs direct observations bracketing the interval in one
account and plan era, and the rollout needs a compatible weekly receipt for
the same turn. Remove the declaration and refresh to withdraw admission.
When unverified SSH usage intersects a weekly API-equivalent interval, the
local quota change and local usage subtotal remain available. The interval
withholds the extrapolated weekly value until the quota-account alignment is
known. Local declared speed does not apply to those SSH records.
Overview also keeps a quota interval with unverified facts unclassified.
Project-level speed pricing keeps newly collected SSH speed unknown when the
remote source lacks evidence. Standard API-equivalent pricing remains available
where the source establishes the model and token components.

The response projection
now carries reviewed model, speed, reasoning and billing evidence when present
and checkpoints same-turn context across page boundaries. Live qualification
of the first model-context version attributed 503 of 701 responses to Astra
and 230 of 232 to Sol. The sampled direct turn records supplied no recognized
tier or explicit billing surface; those values remained unknown. Repeated
copies can supply missing evidence at staging without adding another response.
Legacy-only remote reports, compressed/archive continuity and account
attribution remain qualification gaps. Unmatched remote rows are held when a
local legacy thread prevents proving overlap. When exact remote responses were
already committed and legacy-only local evidence appears later, the unsafe
legacy overlap is held and exposed through incomplete history coverage.
Verify a natural append with a saved cursor and a real overlapping session
before claiming live deduplication. Calibration still requires compatible
account scope and pricing evidence.

# Scope and sampling contract

- Preserve offline Windows x64 analysis and the loopback companion. Remote
  collection is a separate, opt-in capability. Prefer the supported Codex RPC
  for known thread IDs. Use a reviewed port for remote discovery and access.
  Treat active process/SSH alias matching as a candidate hint until a target
  is explicitly selected and verified. Do not use process command lines as a
  permanent connection API or silently probe every configured host.
- Persist opaque source, account/workspace, thread and collection epoch keys
  in owner-only state. A thread/host label may be displayed only through an
  approved local projection. Keep raw IDs, paths, filenames, commands,
  transcripts and credentials out of diagnostic, export and dashboard data.
  Use trusted host keys and non-interactive authentication for scheduled reads.
- Sample due threads once per 15-minute cadence. Persist each accepted
  endpoint's actual observation time. Establish a baseline on the first
  valid read. Apply only compatible monotonic differences by model, speed and
  reasoning group and preserve null token fields. Treat missing, duplicate,
  counter regression, group changes, account changes and out-of-order samples
  explicitly. Never infer a zero baseline for a newly observed group unless
  the protocol qualifies the earlier snapshot as complete for that group.
- Represent a difference as an observation interval. Do not present the poll
  time as the underlying request time. A late provider update is labelled as
  observed during the sampling interval. Preserve a missed poll as a longer
  interval, excluded from an exact or nominal 15-minute grade. Do not split an
  interval across time buckets without a separately approved estimate policy.
- Keep token deltas, provider-estimated credits and API-equivalent dollars
  distinct. A complete 15-minute observed interval can feed the short-term
  view when its pricing basis and source coverage qualify it. Exact API
  pricing requires the applicable model, speed, token components, context band
  and price epoch. For unresolved inputs, retain the tokens and show an
  unavailable amount or a separately qualified estimate. Do not add estimated
  credits or provider dollars to the API-equivalent series.
- Give each thread interval one admitted usage source. Use existing canonical
  response identity where exact local and remote receipts can be reconciled.
  For cumulative snapshots, require a proven ownership boundary or suppress
  the overlapping interval. Reuse scoped account identity evidence before
  allowing quota comparison or forecast participation. Unknown sources retain
  their own statistics and cannot borrow the local account's scope or rate.

# Implementation sequence

1. **Provider and difference primitives.** Add the explicit per-thread
   app-server request, an allowlisted bounded projection, and a pure comparison
   for interval deltas. Verify nulls, duplicate polls, reordered groups,
   absent groups, regressions, counter bounds and identity mismatches with
   synthetic evidence. This step does not enable polling or change reports.
2. **Discovery and live capability proof.** Identify approved hosts and
   threads independently of rollouts. For one existing test thread, check a
   bounded account/workspace match, two consecutive snapshots, provider lag
   and behavior across reconnects. Keep discovery independent of the poll hot
   path; use a bounded active set plus periodic reconciliation so inactive
   threads with late reporting can still be seen. Qualify transport and runtime
   behavior on a supported Windows host before enabling a production route.
3. **Durable polling and admission.** Use a versioned, owner-only local store.
   Bind each source to a checkpoint and atomically commit accepted delta,
   baseline, overlap decision and revision. Bound host and thread concurrency,
   bytes, request time, retries and history lookback. Use backoff and cancel
   with shutdown. Successful no-change checks can advance freshness and sample
   baselines without invalidating usage totals. Failed or missing samples do
   not advance the last successful cursor. Rehearse forward conversion on a
   protected copy if an existing schema needs to change.
4. **Incremental reports and UI.** Extend the existing companion projection
   with compatible interval evidence and per-source coverage. Maintain only
   the affected aggregates and reuse the existing accounting owner. Cache
   fitted grades by eligible sample values, coverage and pricing basis. An
   advancing clock updates window membership without rereading history.
   The offline surface shows the last committed remote coverage, and local
   refresh still publishes when remote polling is unavailable. Keep account
   allowance observations independent. Update authoritative privacy, schema,
   architecture and user docs with the implemented contract and validate the
   packaged settings and overview with synthetic sources.
5. **Exact backfill qualification.** Resolve an explicitly selected thread
   on its host using the effective Codex home and thread identity. Treat the
   nullable `thread.path` as a hint. Verify ownership, file identity, matching
   headers, active/archive and compressed representations, reassignment,
   rotation and handoff. Parse bounded deltas at the source, send only allowed
   accounting fields, and use stable response/checkpoint identities. Keep the
   exact reader separate from the snapshot sampler. Explicitly mark ambiguous,
   ephemeral, missing and unqualified sources. Replace or exclude overlapping
   sampled intervals atomically before exact facts contribute to combined totals.

# Performance acceptance

| Scenario | Required behavior |
|---|---|
| Identical snapshots within unchanged display membership | Zero usage inserts, zero history file opens, zero pricing or grade refits, and no usage revision bump. |
| One thread grows | Update only that thread's checkpoint and affected intervals. No unrelated history scan or historical repricing. Refit only if eligible training input changes. |
| Clock advances, counters unchanged | Age affected display intervals; reuse old accounting and any unchanged fit input. |
| Timeout or blocked authentication | Bound the cost to that source; local refresh can publish and last committed remote facts remain readable. |
| Crash, retry, duplicate, archive, or handoff | Idempotent publication. Same interval is never charged twice. Unproven overlap is explicit. |
| Full replay on a disposable copy | Match incremental token totals and accepted interval membership under the same basis. |

Record work counters (requests, bytes, facts, affected intervals, window
updates and fits), wall time, local refresh latency, peak memory and SQLite
writes. Compare local-only, unchanged remote, one changed thread, growing host
count and a disconnected remote fixture. Use repeated runs and report median
and tail latency. Establish numerical latency budgets from the Windows baseline
before a production rollout. Do not make private live workloads part of tests.

# Rollout and rollback

Keep activation off until runtime and migrated-state gates pass. A disabled or
unreachable source stops new pulls and preserves its already collected state.
It must be possible to stop using remote evidence without changing local source
facts or removing historical records. Validate the source, synthetic runtime,
Windows package and installed behavior separately. Do not connect to production
accounts, publish, or mutate remote files as part of normal code validation.
