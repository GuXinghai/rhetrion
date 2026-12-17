---
title: Current product and qualification status
date: 2026-11-25
type: status
status: current
source_commit: d0c89e83d97d57c0d88160025134d1974d03730b
observation_date: 2026-11-25
---

# Current product and qualification status

衡川 · Rhetrion is an independent, unpublished local Windows x64 product.
Source version 0.1.27 is a development identifier, not a published release.
Codex is the only supported usage provider. The owner accepted the
[Codex-only scope](./decisions/2026-10-27-codex-only-product.md) on 2026-10-27;
active provider cleanup and the subsequent debt repairs are included at the
source revision above. Historical format readback does not enable a retired
provider. The committed repairs and their isolated validation do not establish
release qualification.
The [identity and cloud-retirement decision](./decisions/2026-10-23-local-product-identity-and-cloud-retirement.md)
supersedes inherited service and publication wiring. No download website,
update feed, signing account or external support destination is configured.
No remote resources were modified by the source retirement.

## November 25 source work

The remediation work on top of the checkpoint covers local-index file admission,
scoped SSH quota evidence and recovery, and separate performance-window
projections. The working-tree results belong to the
[integrated remediation plan](./plans/2026-11-22-integrated-remediation.md).
The Windows root-suite observation below remains tied to its November 15
revision. Installed and signed release status still comes from its own records.

## Windows root-suite baseline

On 2026-11-15 JST, revision
`b390cf1d5aaecd5193cb9c2dcf9bdb710dda9d93` passed the complete isolated
root suite on GitHub's `windows-2025` x64 image with Node.js 26.2.0 and
pnpm 11.9.0: **4,781 tests, 4,713 passed, zero failed, 68 skipped and zero
cancelled**, in 1,214.988 seconds. The
[complete run](https://github.com/GuXinghai/rhetrion/actions/runs/43632866673)
verified that tracked source and index remained unchanged. The final
[focused run](https://github.com/GuXinghai/rhetrion/actions/runs/43632866698)
passed 126/126 tests and the original metadata/cache sample passed 54/54,
both with zero failures or skips. OSV, documentation and release-trust jobs
also passed at that revision.

This supersedes the earlier failing root-suite observations below. Valid new
synthetic source/state fixtures now use native ownership boundaries; deliberate
unsafe-state tests retain their refusal conditions. Bounded process fixtures use
PowerShell 7, and the historical synthetic Windows path namespace is fixed
independently of the runner drive. The frozen golden bytes, public synthetic
salt, native admission policy and global safety flags remain unchanged. The CLI
retains only reviewed fixed failure codes, with privacy-safe fallback for
arbitrary exceptions.

The complete-root workflow runs for every pull request and every push to
`main`, without path filters, and remains manually dispatchable. It uses
read-only repository permissions, pinned inputs and isolated synthetic state.
The separate admission diagnostic is a focused workflow, not the general
regression gate.

The 68 skips remain outside this passing invocation's coverage. Separate
Electron/local delivery-surface lanes, credential qualification, physical
desktop, packaged/installed lifecycle, signing and release gates retain their
own evidence requirements. No live profile or credential was changed. The
older candidate/service observations below retain their original dates; this
CI result does not requalify those artifacts or deployments.

## Evidence boundaries

GPT-6.2 Sol and GPT-6.2 Astra have separate reviewed identities and published
Standard, Batch, Fast and Ultrafast API-equivalent prices. Requests above 272,000
input tokens use the long-context rates. The Ultrafast multiplier changes from
3× to 6× at midnight Pacific time on March 1, 2027. Flex remains unpriced.
The model recognition revision queues eligible previously unknown records for
bounded replay. [OpenAI API pricing](https://developers.openai.com/api/docs/pricing)

The [2026-11-11 final-review repairs](./receipts/2026-11-11-final-review-repairs.md)
bind export/discard removal to exact native file identity and content, preserve
dated same-scope workload results on real quota-history read failures, and
supersede proved excluded API sources' legacy coverage gaps. Windows controls
use the existing protected native creator; general production/path policy
remains disabled. Isolated validation is separate from packaged/live activation.

The [2026-11-11 regression closeout](./receipts/2026-11-11-regression-closeout.md)
repairs synthetic candidate/project fixtures, profile ownership inventory and
localized copy, and closes the direct retired R7 matrix-generation bypass.
Source acquisition distinguishes sharing/lock contention from access refusal
without relaxing handle, ACL or timeout boundaries. Focused checks and isolated
Electron source rendering pass; the receipt records the complete-root gate
separately. This work does not change the active desktop/profile or qualify a
packaged, installed or released artifact.

The [2026-11-11 Windows export repair](./receipts/2026-11-11-windows-export-repair.md)
closes export-set file/directory ACL admission and protects the temporary
uniqueness database/journal. Windows pair publication uses a protected regular
lock and exact-identity stale removal; crash cleanup proves published hardlink
counterparts before deleting manifestless stage links. Obsolete identity tests
use an explicit memory port while production selection and file-backed rotation
remain refused. This is source and isolated synthetic Windows evidence, with no
live-profile mutation, candidate switch or installed/release qualification.

The [workspace-discard identity repair](./receipts/2026-11-11-workspace-discard-exact-identity.md)
uses the existing exact U64 Node stat boundary through confirmation and
quarantine/control recovery. The versioned v0.2 token contract preserves and
refuses v0.1 controls rather than reinterpreting rounded commitments. This is
isolated synthetic evidence; no live cleanup, native U128 qualification or
production filesystem-policy approval is implied.

The [collector source-identity repair](./receipts/2026-11-11-collector-source-identity-repair.md)
preserves U64 volume and U128 file identities through collector plan v0.3,
supplemental plan v3 and workspace v2 / physical schema 8. The old supplemental
`u64:` codec and numeric-version inference are removed. Older executable formats
remain preserved/refused, with no live conversion or new compatibility layer.
This is isolated Windows evidence, including committed-batch crash recovery;
it does not qualify the running desktop or establish a refresh-speed improvement.

Refresh diagnostics expose process-local, closed stage timings for index
discovery, classification, replay, maintenance, model fitting and work projection.
Rescan reasons and changed cache-proof components use fixed category codes only;
no source paths, session identities or content enter these diagnostics. Inclusive
and parallel spans must not be summed as independent wall time. Cold-start
measurement preserves existing user data and caches; it does not mean a cleared
operating-system file cache or a destructive first-use rebuild.
Fine-grained diagnostics additionally separate discovery walking/stat/header
inspection, source open/verification and history seeds, corpus read/projection/
consumption, and origin path/open/read/validation. High-frequency durations are
aggregated before reporting; parallel totals are not critical-path durations.

Timestamp-only changes to a fully indexed, uncompressed source can preserve its
facts after stable full-byte verification against all segment and tail digests.
This leaves quota and lineage relationships intact and avoids changing the
accounting proof merely for file timestamps. Missing digest evidence, partial
cursors, parser/model repairs and actual byte changes retain the replay path.
This source change does not qualify the running packaged candidate or establish
an improvement to the previously observed real refresh duration.

Accounting reuse distinguishes stable missing-thread origin evidence from failed
metadata reads. A bounded versioned certificate in the protected collector meta
store binds the exact cache bytes to its input digest. Cache and certificate are
published in one transaction; ordinary cache replacement invalidates the old
certificate. Certificates contain no session identities, paths or content.
Cold startup may verify this certificate without a prior in-memory calculation.
Existing caches without certificates remain preserved but need one qualified
calculation before cross-process reuse. No old artifact is relabeled as proven.
Historical calculations invalidate on facts, origins, speed evidence, effective
settings, calculation rules or future-record admission changes, not 30-minute
wall-clock age. Stable unknown evidence remains unknown. Moving windows and
current-time projections update separately from historical fitting; observation
freshness remains independent. This change does not migrate or delete history.
Public weekly-summary timestamps label the moving-window evaluation; durable
historical calculation timestamps remain original. Snapshot recent periods use
the current index projection rather than old disk-window totals.

The working tree uses a local event stream for startup snapshot, refresh, and
independent report completion notifications. The dashboard re-reads the relevant
validated state after a notification; an event does not itself prove that a
particular report or refresh succeeded. Lease renewal, request deadlines and
fault recovery remain separate from waiting for a report to become ready. A
broken stream is shown as disconnected while reconnection proceeds. This is source-level
work under validation, not evidence for an installed application or release.

The event-driven boundary repair keeps preparation leases independent of progress
queries, revalidates collecting performance results after notifications, and
bounds refresh observation by its remaining deadline. Observer timeout does not
establish backend failure. These repairs require isolated regression checks and
independent review before packaging; existing user state is outside their scope.

GPT-6.1 Terra support is added in the working tree: reviewed model identity,
independent Standard/Batch/Flex/Fast API-equivalent prices, strict above-272K
context selection, and performance labels. Sources:
[official model page](https://developers.openai.com/api/docs/models/gpt-6.1-terra)
and [official pricing](https://developers.openai.com/api/docs/pricing), reviewed
2026-10-28 JST. No vendor-effective date or Ultrafast price is invented. Existing
price cards remain byte-identical. Model-recognition revision 2 reuses the bounded
recovery queue for unknown-model sources; missing sources remain unknown and
replays preserve token and occurrence identity. The retired cloud history roster
remains frozen independently of the local catalog. Validation uses isolated
synthetic state. The unsigned local stable build `2026102802` adopted Terra
support at candidate revision `5acae835f7977c3892ef0dfe0c92f8c9b50e596c`;
startup and the served catalog were verified separately from source tests.
The X reader defers protected image requests until the saved session is ready
and retains a decorative initial when loading fails. The working-tree retry
repair retries failed avatars only on newer automatic-refresh timestamps, after
1/2/4/8/16/30-minute backoff (capped at 30 minutes); ordinary status polls cannot
trigger retries. Manual refresh bypasses the delay, including when post fetching
is still pending. Loaded or in-flight avatars remain unchanged; hidden readers
and unauthenticated sessions cannot retry. No extra retry timer or persisted
state is introduced. Author and quoted-author
loading, recovery and disposal use synthetic tests; it does not clear caches or
change authentication. The bare custom-protocol image path also loaded a
synthetic image in an isolated Electron profile. This does not establish the
precise network failure of the owner's prior cached image requests.
The focused model/pricing/recovery suite passed 89 checks; targeted browser,
response attribution and performance checks also passed. Contract generation,
schema/browser mirrors, architecture and preflight passed. At that earlier
observation, the broader root suite reported failures
(including native publication, file-identity and old export-list checks) and
was stopped after the failure gate. The passing current root-suite baseline
is recorded above. A read-only GPT-6 Luna xhigh review found no confirmed
defect in the Terra diff. No real user state or backups were changed for this work.

The owner-approved [Codex project-membership contract](./decisions/2026-10-27-codex-project-membership.md)
is implemented in the working tree: explicit assignments take precedence,
verified subworkers inherit their nearest assigned parent, and non-Git projects
remain projects. Focused isolated synthetic checks and a read-only projection of
an existing retained real-data copy passed. The copy was verified unchanged;
the readback did not open the active index or Codex's live SQLite/WAL/SHM files.
At that observation, the wider frozen Standard report and historical
work-identity checks failed;
the same 133 report differences and 12 work-identity differences were reproduced
with the original implementation at `b5c737ceebad5240392bc8bc8712675cf8504567`
under isolated synthetic data. Their fixture was not rewritten. The project
repair was adopted by the unsigned local stable candidate at
`e059d12d4a5481355b2127b1c01632155e285667`; that package predates Terra support.

The [2026-11-11 golden repair](./receipts/2026-11-11-historical-golden-repair.md)
restores the original synthetic salt and separates historical Standard results
from the accepted desktop policy, versioned cache analysis and catalog additions.
Its isolated source tests close this historical-equivalence gate without
regenerating the fixture or changing production calculation/data. This does not
qualify a packaged or running candidate. The current root-suite baseline is
recorded above.

Brand configuration, neutral package identity and explicit profile paths are
implemented in source. The approved editable SVG and raster/ICO/tray variants
are included. Source staging has completed on Windows with Node 26.2.0.
This is not installed-app, signing, updater or migration acceptance.

The native binary's manifest deliberately retains `productionSafe: false` and
`pathWalkRaceSafe: false`. Narrow source-read, release-operation and browser-profile
capabilities do not establish full profile migration or general production safety.
Unexpected credential prompts remain a release blocker.

Ordinary tests now use disposable synthetic homes and state; real credential
qualification is a separate explicit gate. Earlier testing exposed an unsafe
default-backend test, so earlier assertions that local audit state was unchanged
are not verified. The repair does not inspect, recover, or roll back that state.

The source includes the separate `windows-report-publication-v1`
capability. Its exact Node 26.2.0 native build passed isolated Windows
synthetic tests for protected creation/replacement, ACL/link/path refusal,
bounded bytes, concurrent writers and no-clobber failure cleanup. The default
CLI JSON/Markdown writer uses this capability, with no JavaScript filesystem
fallback. Missing or mismatched capability still fails before destination
creation. The capability covers fixed local drives and cooperating writers in
one Windows session, not hostile same-user conditional replacement or
power-loss durability. Global safety flags and installed/release gates remain
unchanged.

Expanded synthetic native regression exposed an existing timing SQLite
hot-journal recovery gap: the read-only schema preflight returns
`SQLITE_READONLY_ROLLBACK` (776) before writable guarded recovery. A separately
rebuilt baseline binding reproduces the same failure. The report-specific
tests passed at that point; the broader native failure is preserved as
point-in-time evidence. On 2026-11-10 the
uncommitted source adds an optional manifest-bound timing-recovery capability:
hold native original-file byte locks, recover and validate a protected copy,
then restore through the same handles before clearing the hot journal.
The formerly failing native test and negative synthetic recovery tests pass;
see the [recovery receipt](./receipts/2026-11-10-timing-hot-journal-recovery.md).
This closes the reproduced source failure, not installed/live qualification.
Those regression runs used synthetic databases.
The subsequent migration investigation read real database headers only, without
opening a SQLite connection or changing data.

The repair adds local-index schema 9 without guessing missing historical tier
provenance, and export workspace v0.6 / physical schema 6 with exact private
Windows identities and durable auxiliary-read reservations. Older export
workspaces are refused before writable configuration, not converted or relabeled.
Collector SQLite files now require native protected-DACL creation/checks;
unprotected older state is preserved and refused, not repaired implicitly.
Those source and isolated-test results are separate from the real index upgrade
recorded below; they do not qualify all repairs in a packaged release.
The owner scoped remaining ACL/workspace compatibility to a
[one-time controlled pre-release migration](./decisions/2026-10-27-pre-release-state-migration.md).
It does not require permanent old-format writers. The concrete upgrade from
local-index schema 8 to 9 is complete, with collector schema 1 preserved. No old export
workspace has been found in the bounded filename-only checks; that is not proof
of absence elsewhere and is not a reason to run a speculative workspace upgrade.
The standalone [index-copy upgrade step](./runbooks/2026-10-27-pre-release-index-copy-upgrade.md)
is implemented and has isolated Windows synthetic acceptance. It is not a
combined fresh-backup/activation tool or actual-profile admission evidence.
The [HTTP cache backport gate](./runbooks/2026-10-27-http-cache-backport-verification.md)
replaces the expired build dependency exception without any OSV suppression;
an actual scanner run and hosted CI remain separate evidence.

The prior brand/usage cutover is complete, separately from this new format
upgrade. On 2026-10-27 the owner relayed another chat's read-only verification of
the historical `activated_verified` receipt, restored-permission receipts and
the current `activated / existing_only` startup policy. Its execution tools are
ignored local files under the candidate checkout's `.release-build/brand-cutover`;
checking out a commit alone does not recover those tools or receipts. This
source-status update does not independently requalify that historical operation.

The authoritative source for the completed format upgrade was the active stable profile's
`companion-state`, under the neutral `UsageMonitor` state root, plus only the
reviewed calculation settings from its sibling `desktop-settings`. The older
TiboTattle source and its prior backup/conversion are historical preservation,
not a substitute for a new cold backup containing post-cutover history. The
initial read-only header observation found index schema 8 and collector schema 1
while the application was active. A new protected cold backup was subsequently
made after normal shutdown, including its retained WAL and current history.

The previous candidate source revision `de8edcc8` accepts index versions only
through 8 and rejects schema 9 with `local_index_newer_version`, including on
read-only opens. It must not be used as the upgraded index reader. Preparing a
compatible exact candidate is a prerequisite, not a post-upgrade repair. Its
later desktop changes and the current source diverge; a whole-branch merge
requires separate integration review and cannot be treated as a routine build.
The copy-only entrypoint now runs the shared v8→v9 transaction on a protected
PERSIST connection, without entering the ordinary WAL writer. Native synthetic
tests cover its source preservation, exact known DDL, typed row equality,
sidecar protection and cleanup, no-clobber, unsafe ACL/link and hot-state
refusal. Other historical DDL variants remain refused, not guessed.

The candidate owner supplied schema 9 candidate revision `6c5a55f8`. Its ASAR
SHA-256 was independently matched to the handoff receipt, and the converter's
output passed an isolated packaged-candidate run before real execution.
Its source selectively adopts the schema 9
store/refresh/worker contract and is not a full merge of the current source;
its UI/runtime test results and six reproduced baseline index failures remain
the candidate owner's separate evidence.

On 2026-10-27 the owner explicitly authorized the simplified one-time migration.
The protected cold backup was read back byte-for-byte; only another working
copy was checkpointed and converted. The actual schema differed from fresh
creation only in the exact historical ALTER-created `store_state` SQL spelling;
that spelling was reproduced and admitted with isolated synthetic tests.
Every original table/column retained its typed logical digest and row count;
the new provenance remained NULL. Other admitted usage files were copied
unchanged, and the active databases passed integrity checks.

After native writer exclusion and final source/target checks, the original
usage directory and previous package were retained at explicit sibling paths.
The verified schema 9 copy and compatible package now occupy the existing
active paths. Runtime files also matched the prior working package; the new
ASAR and executable matched their independently pinned candidate hashes.
Normal startup reached desktop and snapshot ready. Operational readback
confirmed schema 9, unchanged originals/backups, original salt, source selection,
pause/preferred-model settings and existing startup policy. Exact paths,
identities, hashes and recovery records remain in owner-only local receipts,
not in repository evidence. No original deletion, registry change, credential
qualification, old brand replay or new migration framework was performed.

The [usage-only scope](./decisions/2026-10-25-usage-only-state-cutover.md) remains
in force. Fresh backup/readback, copy-only conversion, semantic continuity and
compatible candidate admission were completed for this activation. Do not
repeat the migration against accumulated new history, replay the old brand activation or alter
its existing startup policy implicitly. X, background and generic Chromium
state remain outside this upgrade. The legacy continuity-copy bundle is not
the selector for either the active usage bundle or this format upgrade.

Current work and exact outstanding gates are tracked in the
[cutover plan](./plans/2026-10-23-rhetrion-brand-identity-and-local-state-cutover.md).
Passing a source gate never proves physical Windows, packaged, installed,
signed-release, updater or public deployment behavior. Retained historical
receipts apply only to their own original project, source, bytes and dates. No
user-owned Claude profile/source content, settings, ledger, callback state,
credential, or file has been inspected, moved, or cleaned up for this decision.

## Desktop calculation separation and format activation

The desktop calculation and unknown-speed policy are committed in `36755be1`;
`c15bf496` adds exact v0.24 historical preservation. The ordinary path does not
execute complete research analysis. Settings v7 accepts exact v6 preferences with both pricing switches enabled. Cache v0.26 remains current-only,
with Standard as the default unresolved-speed assumption.

On 2026-10-28, the owner-authorized one-time conversion of the active stable
usage state was activated after cold backup, copy conversion and readback.
The entire old cache remains in its historical envelope with its original
version and time. Typed collector rows were equal after normal application
startup. The original usage directory, complete cold backup, previous program
and private operation receipts are retained. Index bytes, salt, saved usage
snapshots and unrelated settings were preserved; the existing startup policy
and X/browser state were not changed. Do not replay the old brand or schema 9
migration, or automatically restore earlier history.

The active unsigned local candidate was built from `045f7a53`, build
`2026102807`, with ASAR SHA-256
`f6934174486840050b98eece129c965960baf5836a7c6ba9f3f858e6bca7fc96`.
Normal startup and a ready local snapshot were read back separately from the
isolated automated gates. New-format active accounting is published only by
a real calculation; preserved historical results are never relabelled as a new
calculation. All automated tests and interruption rehearsals used synthetic
profiles, including the full 30-item migration bundle. Operational readback is
not a real-data test, and no installed, signed-release or publication gate is
claimed. See the [decision](./decisions/2026-10-28-desktop-calculation-and-unknown-speed.md)
and [preservation inventory](./plans/2026-10-28-desktop-calculation-preservation.md).
