---
title: Per-source timing observations and protected copy transition
date: 2026-11-29
type: decision
status: accepted
---

# Per-source timing observations

The owner approved successor timing stores and a protected copy conversion on
2026-11-29. This covers source implementation and validation against disposable
synthetic inputs. Reading an active profile, converting it, and activating a
converted copy each require authorization for the exact targets.

Primary schema 14 and supplement schema 15 retain one bounded observation per
source and logical turn, with independently staged replacements. The published
projection counts each logical turn once. A verified replacement of a source
recomputes the affected projection from surviving observations in the same
transaction as the source cursor. Incomplete, cancelled and failed replacements
preserve prior published rows. Conflicting eligible observations withhold their
metrics until the conflict is resolved by evidence from the affected sources.

Timing parser version 24 can associate a retained pre-v23 key with a current
turn when a verified local rollout proves both keys. The aliases are keyed
digests. A matching timestamp or unavailable identity supplies no association.
Unseen alternative observations cannot be reconstructed from the old database.
An available source is eligible for bounded replay. Retained observations from
unavailable sources keep their prior provenance.

## Copy and verification

`node scripts/prepare-timing-store-transition.mjs` takes an explicit cold copy
directory, separate protected destination, expected SHA-256 of the source
database, and timing role. The supported flags are `--source-root`,
`--destination-root`, `--expected-source-sha256`, and `--method primary|supplement`.
The predecessor is 12 for primary or 13 for supplement. The conversion preserves
the correlation key, source rows, selected measurements and staged rows. It
verifies the successor against those rows before issuing a private receipt.
Both roles of a scope keep their existing key and can be checked together with
the paired timing reader. The receipt does not establish previously discarded
source observations or publication to a running profile.

A completed matching destination can be verified again. A conflicting or
incomplete destination is refused and kept for inspection. The predecessor
remains the rollback evidence. The conversion and any later activation follow
the preservation rules in the [pre-release state migration decision](./2026-10-27-pre-release-state-migration.md).
