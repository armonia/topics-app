### Requirement: MACHINE-84 - Quota that renews unused while the cloud is idle fails a check

`bun scripts/check-expiring-quota.ts` SHALL exit 1 when all three hold: an account in state `ok` with week left below the spending threshold renews within 72 hours (`--hours`), the cloud row is on with at least one free seat (under `--cap` when given), and the backlog holds a free card: not a step, not tied to the machine, not behind an open card, not parked, not asking a person to choose, not written around a home folder. It SHALL name the accounts, the seats and the first cards. It SHALL only read. It SHALL exit 2, never 0, when the server or the cloud row cannot be read.

MISURA: `bun test scripts/check-expiring-quota.test.ts` green.

#### Scenario: quota about to expire with an idle cloud
- **GIVEN** an account with 70% of its week left renewing in 40 hours, a free cloud seat and a free backlog card
- **THEN** the command SHALL exit 1 and name the account, the seats and the card

#### Scenario: nothing to waste
- **GIVEN** the same state with the renewal past the window, or no free seat, or no free card
- **THEN** the command SHALL exit 0
