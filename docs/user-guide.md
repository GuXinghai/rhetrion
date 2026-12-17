---
title: Local application guide
date: 2026-10-23
type: guide
status: maintained
---

# Local application guide

衡川 · Rhetrion is an unpublished local Windows x64 usage monitor. No public
download or update feed is configured. Build, native, GUI and installed-release
qualification remain separate; see [current status](./current-status.md).

## Local analysis

The Electron window presents the loopback companion's validated usage evidence.
The source companion can also serve the local dashboard for development.
Codex is the only supported usage provider. Claude collection, callbacks,
transcript export and provider-specific pricing are retired. Existing Claude
profiles, settings, ledgers and credentials are left untouched; retained
records in existing versioned formats can only appear as historical readback.
That preservation does not change their original contract status or imply
current provider support.
Choose the intended Codex folders, then use Refresh to advance bounded indexing.
Long histories can need more than one pass. Keep unknown, partial, stale,
unpriced and unattributed states visible; an unavailable observation is not zero.
If a refresh reports a failure, select **Details** to view its error codes and
**Copy** to copy them.

With automatic updates enabled, the app checks quota every minute. Within the
same account, plan and weekly reset window, a new balance updates the 1-, 3-
and 7-day estimates using the last analyzed rates. An unchanged balance keeps
the estimates. Usage and rates are recalculated at the configured interval
(five minutes by default). When both
are due, one refresh handles both. A running analysis can delay a quota check.
Pausing stops both schedules. After three consecutive quota read errors, select
**Details** for the error or **Retry** to check quota alone. A successful update
clears the warning. Earlier readings retain their original observation time.

In **Settings → Data & diagnostics → Pricing**, profiles without saved settings
start with long-context pricing on and the Astra adjustment off. Existing
settings retain their choices. Long-context rates
follow each model's own thresholds and prices. Turn them off to use the
corresponding short-context token prices. The GPT-6.3 Astra switch applies
one third of Standard token prices in either band. Turn it off for full
Standard prices. **Apply pricing** restarts the local service and recalculates
historical estimates on refresh. If paused, resume refresh to recalculate.
Recorded tokens, tool prices and observed quota stay unchanged.

Rollout logs with stable hardlink aliases are read-only inputs. File identity,
link count and source state are checked around reads; an alias alone does not
discard previously indexed history. A verified complete replay can restore
records excluded by an earlier quarantine and repair its matching integrity gap.
Event times come from validated records, not filenames or filesystem timestamps.
Unproved gaps remain explicit; missing evidence is never classified as idle time.
Damaged lineage groups are isolated while unrelated sources refresh with partial
coverage. A successfully published partial index completes the refresh;
skipped-source coverage remains visible separately from quota request or index
publication failures. Cancellation, resource limits and unresolved scan races
still stop the pass and preserve dated last-good results. No Codex source file
is changed.

Overview, usage, allowance and model-performance views describe recorded
observations and estimates. They are not provider-authoritative billing or quota
formulas. Changing the display period does not delete accumulated evidence.
Local analysis works offline and the HTTP service binds only to loopback.

Model performance treats completed turns, response-speed samples, TTFT samples
and full-turn durations separately. A fork can contribute its own proved work;
copied parent history does not add turns. A missing speed window leaves a speed
gap while independently proved latency and turn duration remain usable. Parser
updates replay available history in bounded batches and preserve the previous
published results until replacement completes. Missing sources remain visible
as coverage gaps and can be retried when they return.

In Allowance, the Weekly API equivalent chart opens on Time. Switch to Quota
to see each observed interval as a bar. Its width shows the quota used in
percentage points and its height shows the weekly API equivalent, calculated
by dividing the interval's API-price-equivalent cost by the share of weekly
quota it used. Select a bar to read its weekly equivalent and quota range, or
open its details for the interval cost. Hatching marks an interval whose quota
positions are known and whose full amount is unavailable. With at least four
priced intervals in view, the dashed line averages the weekly equivalents for
the displayed intervals after excluding unusually high or low values.
Quota intervals follow chronological order within the selected time window,
including intervals across weekly resets. Percentage labels restart with each
cycle. A small break separates cycles and gaps in time, and bar widths retain
their observed quota consumption.
The Time and Quota views share the selected interval when it can be located.
Conflicting readings leave a gap. When later evidence supports another interval,
the chart continues at its recorded used percentage in the same cycle; it does
not restart at zero or fill the missing consumption. New intervals follow the
latest selection until you select a historical interval yourself. Retaining an
older interval chart during an update does not freeze independent quota readings.

Codex `sessions`, `archived_sessions`, bounded thread metadata in `state_5.sqlite`,
local `config.toml` and the app-server methods `account/read`,
`account/rateLimits/read` and `account/usage/read` have distinct coverage and
privacy boundaries. Prompts, responses, raw commands, credentials and session
contents must not enter derived reports. Private paths stay in the owner-only
local index. Projects & threads labels are local-display metadata and are not
exported or uploaded. Project grouping uses explicit Codex assignments,
including non-Git projects, and verified parent inheritance for subworkers.
Side chats keep their own usage rows and can inherit the verified parent’s
project or Non-project tasks status. Explicit assignments take priority.
The SSH remote tasks group shows remote sessions without matching local context.
Missing or conflicting local membership remains Unassigned. Current Codex
settings can change the grouping without rewriting historical usage.

## Settings and optional features

General, tray, notifications, data, X and About are the settings categories.
Source selection, language, appearance, refresh and tray preferences belong to
their existing owners. The optional X reader uses a separate protected session;
its network activity does not include local usage evidence. A missing native or
notification capability stays unavailable instead of being inferred from the UI.

English, Simplified Chinese and Spanish are supported interface languages.
The product name and icon are presentation only; internal package IDs, executable
names and profile paths do not change with language or future branding.

There is no community sharing, contribution upload, hosted sign-in or remote
administration surface in this product. Saved opt-outs, salts, identities and
receipts remain intact. Source retirement does not delete former remote data.

## Data and recovery

The executable composition fixes independent profile paths under
`%APPDATA%/UsageMonitor/profiles/<profile>` before Electron readiness. Existing
state is not automatically imported by an old brand name. Real cutover requires
its separate verified backup and migration workflow; it is not yet accepted.

Keep original data and all backups. Do not relabel SQLite versions, destructively
downgrade, wipe AppData or reset credentials to resolve an error. Diagnose and
rehearse on a copy. A rollback must preserve data written after activation.
See [local recovery](./runbooks/local-index-recovery.md),
[local data and privacy](./reference/local-data-and-privacy.md) and
[support](../SUPPORT.md). Diagnostics can be reviewed and copied locally; no
external support form or private reporting destination is configured.

### GPT-6.3 Astra pricing and performance

The [Standard rates](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
for input, cached input, 30-minute cache writes and output are respectively
$8, $0.40, $10 and $40 per million tokens through 272,000 request input
tokens. Above that threshold the rates are $16, $0.80, $20 and $60.
The optional one-third estimate scales these token rates only. Other service
tiers remain outside this price card. Estimates do not determine invoices
or subscription allowances.

Model performance lists reviewed models with measurements for the selected
window and speed mode. The first scan after upgrading reprocesses available
sources in the background. A missing or ambiguous model stays unattributed.
Output speed estimates generation from local response timing, including
measured reasoning. Each turn contributes at most one speed sample. Gaps
between responses are excluded. Full-turn estimates include initial waiting
and are listed separately. Measurement details show timed and untimed
responses and the fraction timed. Previously saved results from the same
algorithm may appear while the scan is running. Older apps
that lack this parser revision cannot reopen the upgraded timing stores.
