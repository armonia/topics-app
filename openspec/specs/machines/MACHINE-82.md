### Requirement: MACHINE-82 - Memory history on disk and sustained swap pressure, opt-in

With the `machineHealth` setting's `historyDays` above 0, the server SHALL append one JSON line every 5 minutes to `<APP_DATA_DIR>/machine-health/memory-history.jsonl` with the kernel memory pressure level, swap used, wired, compressed and available memory, the swap-ins since the previous line, the load average and the five heaviest app groups by memory and by CPU, and SHALL prune the lines older than `historyDays`. With `historyDays` at 0 (the default) it SHALL read, write and prune nothing. The machine health verdict SHALL then carry a `pressure` check: `warn` when swap is at least a quarter of physical memory AND pages were read back from swap in every line for at least 2 hours, `unknown` when the newest line is older than 20 minutes, `ok` otherwise; with the history off there SHALL be no `pressure` check. A reading that fails SHALL be `null`, never zero.

MISURA: `bun test server/lib/memory-history.test.ts` green.

#### Scenario: two hours of swap read back
- **GIVEN** 25 lines 5 minutes apart, swap at half of memory and swap-ins growing in each
- **THEN** the `pressure` check SHALL be `warn` and the machine verdict SHALL not be `ok`
