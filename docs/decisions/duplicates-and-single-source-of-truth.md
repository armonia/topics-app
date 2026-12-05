# Duplicates and a single source of truth

The standard (rule, three levels, reviewer questions) is dimension D23 of
`STANDARD.md` in the spec-flow repository. That file is the only owner; this
repo keeps no second copy of the text.

What Topics enforces today: exact clones through `bun run check:dup` (jscpd,
ratchet baseline in `scripts/dup-baseline.json`, lowered with
`--update-baseline` after a cleanup). Near clones and duplicated knowledge are
advisory, handled in review.
