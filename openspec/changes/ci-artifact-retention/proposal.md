# CI artifact retention

Workflow artifacts expire after at most 3 days, except the visual proof a card review reads
(`e2e-screens`, `visual-diff`, `clip-webm`), which stays 7 days. On an all-green merge group the
per-shard copies of the screens are deleted once merged, so they are not stored twice.
