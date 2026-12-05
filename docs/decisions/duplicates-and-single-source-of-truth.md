# Standard: duplicates and a single source of truth

Status: proposed for the spec-flow STANDARD (a new dimension next to D14, leanness).
The standard text lives in the spec-flow package, outside this repo; this file is
the wording to upstream and the record of what Topics already enforces.

## Rule

Every fact, rule or value has ONE owner in the code. Everything else derives from
it or imports it. A copy that can drift is a bug waiting for a date.

## What the standard asks, in three levels

1. **Duplicated code (measured).** Exact clones are ratcheted: the number of
   duplicated lines may only go down. Topics: `bun run check:dup` (jscpd, baseline in
   `scripts/dup-baseline.json`, lowered with `--update-baseline` after a cleanup).
2. **Duplicated knowledge (declared).** Constants, enums, route names, limits, copy
   and schemas are defined once, in `shared/` or the owning module, and imported
   by server, client and tests. A second literal of the same fact is a violation
   even when the lines differ (renamed or reformatted clones).
3. **Duplicated documents.** A rule lives in one place (a gate, a spec or
   `docs/`); everywhere else links to it. Generated files are never edited by hand
   and say which command regenerates them.

## Reviewer questions (the contract for authors, human or agent)

- Does this fact already have an owner? Extend it, do not add a second one.
- If two places must agree, is one derived from the other (type, import,
  generated file), or is there a test that fails when they diverge?
- Is a new copy justified (different lifecycle, process boundary)? Say why in a
  comment on the copy and name the owner.

## Enforcement today and gap

| Level | Control | State |
|---|---|---|
| Exact clones | `check:dup`, ratchet | blocking |
| Near and renamed clones | none | advisory, jscpd `--kind` semantic is too noisy to block |
| Same fact in two places | review plus contract tests | not automated |

The gap is deliberate: a blocking detector for knowledge duplication has no
reliable signal yet (HERO: do not ship a check that would mostly fire on false
positives). When a divergence bug shows up, the fix is a contract test that
derives both sides from one source, and the case is added here.
