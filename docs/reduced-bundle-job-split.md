# Reduced bundle split for the node dry run (card a0a12e3b)

Status: PARTIAL. No job has been moved and the node probe (exit 0) has not run, so the acceptance bar of card a0a12e3b is NOT closed. The two lists below are the FIRST pass (name based) and are superseded by the section "Second pass" at the end.

First-pass criterion: a job that touches customers, mail, invoices, logins or payments stays out of the dry run on the node, only because the node disk is not encrypted (a limit of this round, not a verdict: customer jobs are still the goal of the card and need an encrypted disk or a secret-free recipe). Ids only: titles are kept out of the public repo.

## Dry-run candidates
- f6c9bd82 (no job line yet)
- 649368a0 (no job line yet)
- fd4c35a4 (manifest job line)
- 18d23379 (no job line yet)
- 6dffad88 (no job line yet)
- d5293785 (no job line yet)
- salute-c (manifest job line)
- 30248f2b (no job line yet)
- da399458 (no job line yet)
- 27139d3d (no job line yet)
- 707ee8cf (no job line yet)
- 4a84162c (no job line yet)
- 09040cd0 (no job line yet)
- 5cbfd293 (manifest job line)
- 17d7f5ce (no job line yet)
- 415631ff (no job line yet)
- 6622da41 (no job line yet)
- 72f52ccf (no job line yet)
- 43c95ba2 (no job line yet)
- 55dee6dd (no job line yet)
- e0f044ce (no job line yet)
- 0e93043a (no job line yet)
- dd2d883d (no job line yet)
- 79201d4a (no job line yet)
- 039eb565 (no job line yet)
- f0caa9fb (no job line yet)
- 7fe54609 (no job line yet)
- 635b96aa (no job line yet)
- 6cbc4b36 (no job line yet)
- ad96daee (no job line yet)
- 4a5b4e60 (no job line yet)
- d73baa98 (no job line yet)
- e8b83d23 (no job line yet)
- 2b59b3dd (no job line yet)

## Stay on the Mac
- c34dcc15 (manifest job line)
- 2c8a76d5 (manifest job line)
- 3b066a72 (no job line yet)
- dd97e33d (no job line yet)
- 346f57dc (manifest job line)
- 6987e1f6 (no job line yet)
- d29ebde2 (no job line yet)
- b8f7e7e1 (no job line yet)
- 0adfe7c6 (manifest job line)
- d7bf60f6 (manifest job line)
- ad9d8c02 (no job line yet)
- 4538b0ce (no job line yet)
- c1395819 (no job line yet)
- 87e1b238 (no job line yet)
- 51c136de (no job line yet)
- ec409111 (manifest job line)
- dd0f5c40 (no job line yet)
- 362929f6 (no job line yet)
- 27ddff44 (no job line yet)
- 7817483a (no job line yet)
- 70f474ba (no job line yet)
- bfaf0573 (no job line yet)
- 5907ebaf (no job line yet)
- a1b08503 (no job line yet)
- da460ce0 (no job line yet)
- 7de2b32b (no job line yet)
- bd773b66 (manifest job line)
- 50b0da84 (manifest job line)
- 49608cdb (no job line yet)
- d574fde1 (no job line yet)
- 444254fc (manifest job line)
- b70da219 (no job line yet)
- 5451319c (no job line yet)
- 1fdde1aa (no job line yet)

## Second pass (final classification, supersedes the lists above)

Source: the live job file of the scheduler, read command by command. Of the 34 first-pass candidates: 14 stay candidates, 5 are to be read, 12 go back to `mac`. The other 34 stay `mac`.

- 12 back to `mac`. Scheduler binary or `jc` (exists only on the Mac): salute-c, 4a84162c, 6622da41, 039eb565, 55dee6dd. Keychain login or a real person, invoice, mobile line or bank statement: 4a5b4e60, 415631ff, 635b96aa, e8b83d23, 79201d4a, 7fe54609. macOS-only process tool: d73baa98.
- 14 real candidates (synced scripts, node or python3, no customer data): f6c9bd82, 649368a0, fd4c35a4, 18d23379, 6dffad88, d5293785, 30248f2b, da399458, 09040cd0, 5cbfd293, 72f52ccf, 43c95ba2, 6cbc4b36, f0caa9fb.
- 5 to read before the probe (prompts cite paths outside the synced folders): 27139d3d, 707ee8cf, 17d7f5ce, e0f044ce, dd2d883d.

## Open work (bar not closed)

- A `job` line per candidate in the handoff manifest and a script answering `JARVIS_SECRETS_PROBE`: they live in a separate repo, tracked by a separate card (b9021874, to be moved to the right board).
- The probe on the node (exit 0) for the 14 + 5, only when the node load is below 8.
- The customer jobs named by the card stay on the Mac until a bundle without customer data or secrets, or an encrypted node disk, exists. The list of what stops when the Mac is off is the `mac` set above, to be confirmed by the owner.
