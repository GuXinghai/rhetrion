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
Only explicit projectless markers appear as Non-project tasks; missing or
conflicting membership remains Unassigned. A bounded read of Codex's global-state
file supplies these current assignments without rewriting historical usage.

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
