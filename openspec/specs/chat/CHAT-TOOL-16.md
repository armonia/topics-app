### Requirement: CHAT-TOOL-16 - An open command row is never empty: it says why nothing is there

While a command has no output to show, its open row SHALL say in words what is
happening, from the first frame and with no spinner of its own, on the line under
the command (`shell-silent-status`, `data-phase`):

- `queued`: behind the calls before it in the round;
- `line`: in the machine-wide line of heavy commands, and for how long;
- `frozen`: stopped by Topics under load, for how long, and that it resumes by
  itself. SHALL be said under the output too: a tail that stands still looks stuck;
- `silent` (native engine) or `waiting` (the others): running, with nothing to show
  yet; for how long is on the row (CHAT-TOOL-13).

The process that runs a native command SHALL say `line` and `frozen` on the last
line of the running tail (`shared/held-command.ts`), within a second of a wait in
the line and at once on a freeze, whichever brake asked for it, and SHALL take it
back when the command starts or resumes. The row SHALL show the words and never
the line that carries them. The height of the tail stays that of CHAT-TOOL-08.

#### Scenario: a suite waits for its place

- **GIVEN** a native `bash` whose command is heavy, and the line full
- **WHEN** one second has passed
- **THEN** the row reads «In fila da 1 s: il Mac è carico, parte da solo»
- **AND** once the place is free the words are those of a running command

#### Scenario: a command frozen halfway

- **GIVEN** a native command that has printed three lines
- **WHEN** a brake stops it for 20 s
- **THEN** the three lines stay and under them the row reads «Fermo da 20 s: il Mac è carico, riprende da solo»
- **AND** on the thaw the words leave and the output goes on
