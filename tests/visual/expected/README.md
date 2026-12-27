# Declared screen changes

A pull request that changes a screen on purpose adds a file HERE, its own, never
shared: `<branch-or-card>.txt`, one baseline png per line, relative to
`__screenshots__` (e.g. `visual-phone/board.png`). `#` starts a comment.

Do not commit anything under `__screenshots__`: two pull requests rewriting the
same png conflict in the merge queue. The baselines are rewritten on main after
the merge (.github/workflows/visual.yml), which also deletes these files.
