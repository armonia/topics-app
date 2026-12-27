### Requirement: HUBBR-23 — Quota resets per account, shown on its card and spent only after a confirmation

The server SHALL read the resets of every account from the hub's `/api/overview` (`resetCredits`, the figures the tray draws) and answer them on `GET /api/account-resets`, one entry per account whose plan has resets, with how many are left and when the first lapses. In «Account e quote» the card of such an account SHALL say «Reset disponibili: N», with the date where the hub gives one; at zero the row SHALL be grey and carry no button, and a card of an account without resets SHALL have no row. «Usa un reset» SHALL ask for confirmation, saying that it cannot be undone, before `POST /api/account-resets/use` sends the hub `POST /api/reset-credits/use {provider, account}`. That write SHALL belong to the person, SHALL be refused when a fresh reading shows no reset left and while another use of the same account runs, and SHALL NOT pass through the plain hub bridge. A hub without the command SHALL be reported as such with no reset spent, and an answer that did not arrive as unknown, with the button off until the number changes. Both servers (Bun and Rust) SHALL behave the same.

#### Scenario: Three kinds of account
- **GIVEN** a hub with an account at two resets, one at zero and one whose plan has none
- **WHEN** «Account e quote» opens
- **THEN** the first two cards SHALL carry the row, only the first SHALL carry «Usa un reset», and pressing it SHALL ask for confirmation before the hub hears anything
