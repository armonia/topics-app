# Delta: machines — tray menu names who is primary and lets a person hand it over by hand

## ADDED Requirements

### Requirement: MACHINE-08 — The tray's "Nodo principale" submenu shows who commands and offers a hand-over with confirmation

The tray SHALL carry a "Nodo principale" submenu built from `GET /api/machines`: one row names
who is primary and since when (a plain duration, never a parsed date). A primary whose heartbeat
is older than the silence threshold SHALL show "non risponde da N minuti" together with a
"Prendi tu" action; a primary that is responding SHALL show neither. Only the machine that is
currently primary SHALL offer one "Passa a <machine>" row per other known machine, since handing
over is the primary's own act and the list of targets to send it to exists only there; choosing
one SHALL ask "Passa a <machine>?" before sending `POST /__daemon/primary-switch`. With no
primary chosen yet, or an empty/malformed machines reply, the submenu SHALL render no rows at
all.

MISURA: `cargo test --lib tray_primary` verde (`desktop-tauri/src-tauri/src/tray_menu_tests.rs`);
`bun test server/routes/machines.primary.test.ts` verde.

#### Scenario: the primary is answering
- **GIVEN** the primary's heartbeat is recent
- **THEN** its row SHALL show who it is and since when, with no silence warning

#### Scenario: the primary has gone silent
- **GIVEN** the primary's heartbeat is older than the silence threshold
- **THEN** its row SHALL show "non risponde da N minuti" and a "Prendi tu" action

#### Scenario: handing over asks first
- **GIVEN** this machine is the current primary
- **WHEN** a person picks another machine from "Passa a ..."
- **THEN** the tray SHALL ask "Passa a <machine>?" before calling `/__daemon/primary-switch`

#### Scenario: no choice, no row
- **GIVEN** `/api/machines` answers with no primary chosen, or an empty or malformed body
- **THEN** the submenu SHALL render no rows
