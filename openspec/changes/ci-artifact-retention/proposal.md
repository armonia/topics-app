# CI artifact retention

Every workflow upload declares how long it is kept: at most 3 days, except the visual proof a card
review reads (`e2e-screens`, `visual-diff`, `clip-webm`, the macOS `tear-off-check` and
`tray-menu-pictures`) and the `topics-server-rs-*` binaries, which stay 7 days. On an all-green merge
group the per-shard copies of the screens are deleted once merged, so they are not stored twice.
