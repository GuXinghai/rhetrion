---
title: Classify projects by explicit Codex membership
date: 2026-10-27
type: decision
status: accepted
---

# Explicit Codex project membership

The owner approved this classification on 2026-10-27. A Codex project does not
require a Git repository. Git availability and repository membership do not
determine whether a task belongs to a Codex project.

The local work view reads the project registry, explicit thread assignments,
host restrictions and explicit projectless markers from owner-controlled Codex
settings. A valid direct assignment wins. An explicit projectless marker remains
Non-project tasks even inside a repository. Conflicting, unsupported or dangling
assignments stay Unassigned. Missing evidence is not a projectless marker.

A subworker without its own explicit assignment inherits the nearest explicit
ancestor's assignment only along a verified collaboration chain. The index's
retained source paths locate bounded session headers; arbitrary paths, titles,
task content, directory similarity and rollout-fork lineage cannot establish a
parent. Cycles, missing parents, conflicting source headers and depth limits
leave ancestry unresolved. Direct assignments are independent of ancestry.

These are current observed project assignments, not proof of historical
ownership at the time of usage. Reclassification changes the read projection;
it never rewrites usage facts, prices, totals, source cursors or original Codex
metadata. Project identifiers are device-keyed handles. Names and raw IDs remain
transient local metadata and never enter saved reports, exports or telemetry.

Selected settings are limited to 8 MiB. JSON reads revalidate identity, size
and timestamps. SQLite reads use guarded read-only transactions. Project and
assignment counts and ancestor traversal are bounded. The
indexed source-header relation path never opens Codex's live SQLite database or
its WAL/SHM coordination files. Existing display-name readers have their own
separate source-access contract.

## 2026-12-15 amendment — current settings, Sidechats and SSH

Prefer the version 1 global settings database. Use legacy JSON only when
the database and its sidecars are absent. Never merge generations. Restrict
assignment reads to the global scope and reject remote host overrides.

An attached Sidechat retains its own row, navigation and worker family.
An independent, guarded thread-store read must corroborate the source fork
with an explicit attachment to a terminal user thread and matching nonempty
creator account and user fields. Compare inside SQLite and project neither
identifier. Require a single matching index scope for the participating
threads. An unknown usage account stays unknown. This check authorizes
project inheritance only. Own assignments, projectless markers and conflicts
take precedence. A title, prompt prefix, ordinary fork or directory is
insufficient. The source-only collaboration reader retains its access boundary.

Group effective SSH sessions separately as SSH remote tasks. This is a
source category with unknown project identity. Retain local context when
an exact local witness already identifies the same response. Reclassification
never changes the fact, price, account, family or deduplication key.

Source tests and a read against retained real data are separate evidence gates;
neither alone proves adoption by an installed or currently running artifact.
