### Requirement: LOOP-SPAWN-02 — The heartbeat skips a system command that does not answer

The heartbeat re-reads the cloud credential gate on every beat, and that read
asks the system (`security` on macOS). On a saturated machine such a command
can hang for minutes. The modules the heartbeat runs through SHALL NOT spawn
synchronously: every system command it launches is asynchronous and bounded by
a deadline. When the command does not answer in time, the beat SHALL skip that
datum, SHALL say so in the log, and SHALL NOT ask again until a pause has
passed; the server loop stays free in the meantime. At most one such command is
in flight at a time.

The only synchronous read of the credential left is the one at boot, before the
server listens.

> **Why.** On 20/12 an iCloud upload took the load to 153 on 12 cores; a
> synchronous `security` call in the beat hung, and the single event loop
> stopped for 190 s (`[LAG] loop stopped 190190ms`): no board, chat or
> `spawn_agent` call was answered.

#### Scenario: the command does not answer for 30 s
- **GIVEN** a system command that sleeps 30 s
- **WHEN** the heartbeat re-reads the cloud gate
- **THEN** a 50 ms timer on the server loop is never delayed by more than 1 s, and the beat logs that the read was skipped

#### Scenario: a synchronous spawn in the heartbeat modules
- **WHEN** `spawnSync`, `execSync` or `execFileSync` appears in a module the heartbeat runs through
- **THEN** `server/boot/heartbeat-async.test.ts` is red
