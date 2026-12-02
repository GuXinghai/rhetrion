---
title: Marked plan-period inference in overview history and work-hour estimates
date: 2026-10-19
type: decision-record
status: accepted
---

# Marked overview plan-period inference

Owner-approved on 2026-10-19 for the local overview. This narrowly permits
missing plan labels to be inferred in a recomputable projection under the
single-account continuous-subscription assumption. It does not establish
account identity, a provider billing formula, or the exact upgrade time.

The first explicit observation of each changed plan starts a new period.
Missing labels thereafter inherit that period's plan, with an inferred marker.
No label is filled before the first anchor. Explicit labels take precedence;
conflicting simultaneous labels and explicit account changes break continuity.
Repeated returns to the same plan start separate periods. Original observations
are retained unchanged, and new historical evidence can recompute the periods.

Historical daily consumption retains all periods. Same-day plans render as
separate groups because their percentage points are not equivalent. Pairing
never crosses a reset or plan-period boundary. Remaining work hours use only
the latest period of the current plan under the original policy.

As approved on 2026-10-19, this exception applied only to overview history and explicitly qualified
estimates. At that time the strict startup comparison, provider normalization, raw local
index, accounting ledger, calibration and other report attribution do not gain
inferred account or plan evidence. The current projection and compatibility
contract are maintained in the [local index schema reference](../reference/local-index-schema.md).

On 2026-10-21 the owner approved first-quota-change historical segmentation.
Repeated equal balances retain their interval's original anchor. Closed intervals
use complete priced usage for date/class allocation; uncertain cross-day totals
remain separate by plan at the bottom of Overview. Unclosed tails do not supply
zero-consumption rate samples. Weekly cycle resolution is shared with the strict
startup comparison, without granting inferred history its identity authority.
This changes the recomputable projection, not original observations or prices.

On 2026-10-23 the owner requested that the startup actual-versus-expected
comparison reuse the overview's plan-observation logic. That comparison now
shares the same preceding-anchor projection and marks accepted pairs that use
inferred plan attribution. This supersedes its exclusion above, solely for plan
labels. Account continuity, explicit plan/family changes, conflicts and reset
authority retain their checks. A projected plan cannot authorize an otherwise
ambiguous reset. The saved baseline retains its source label so a later refresh
cannot mistake an inferred label for an explicit observation. Raw index facts,
the accounting ledger and calibration attribution remain unchanged.

On 2026-11-26 the owner approved 1-, 3- and 7-day windows for the remaining
work-hours card, with 3 days selected initially. A complete Overview rebuild
calculates all three at the same instant. Each uses only complete observation
pairs inside the rolling window with explicitly observed current plan and
confirmed current account and weekly cycle. Independently closed pairs from
different collector epochs can contribute when their account and cycle are
confirmed. Pairs never span an account gap, plan change, or reset. The three
windows share classification cuts trained on eligible current-cycle samples.
The current-cycle and latest-plan-period restrictions in that policy are
superseded by the owner's 2026-12-02 decision below.

On 2026-12-02 the owner clarified that Pro 200 historical samples need not
belong to the current quota cycle and approved the cross-cycle repair.
`task-workload-v21` selects independently closed samples of the current explicit
plan and confirmed current account within each 1-, 3- or 7-day window, including
earlier quota cycles and earlier periods of the same plan. A reset, recovery,
conflict, plan change or identity gap still cuts consumption pairing; it does
not invalidate earlier independent samples. Each sample preserves its own
reset and plan-period identity. Composite and classified rates use total sampled
points divided by total sampled work time. The existing minimum work-time and
coverage checks remain; no smoothing or maximum-hours clamp is introduced.
This changes only the derived forecast policy, not source facts, storage schema,
or the live-balance publication guards.
