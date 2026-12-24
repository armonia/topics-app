### Requirement: KANBAN-TURN-CEILING-01 — Turns that start on their own wait under a machine-wide ceiling

Topics SHALL keep one count of the turns open on the machine, chats and cards together. A turn that starts on its own (boot resume, wake, scheduled job, sub-agent, card turn, an agent writing to a chat) SHALL wait in one line while the machine is above the ceiling: as many open turns as cores, a one-minute load of 1.5 per core, or a full group of starts in the last window, so that after a restart chats come back a group at a time. A message a person wrote SHALL start at once. With nothing running the head of the line SHALL start, and a turn that waited too long SHALL start anyway. A waiting chat SHALL say so in one line. A caller over HTTP SHALL NOT be left hanging: it gets 202 and the turn goes later.

#### Scenario: resumes above the ceiling
- **GIVEN** as many turns running as the ceiling allows
- **WHEN** twenty resumes are asked and a person writes in another chat
- **THEN** none of the twenty SHALL start, and the person's turn SHALL start at once

#### Scenario: an idle machine after a restart
- **WHEN** twenty chats are resumed on an idle machine
- **THEN** only one group SHALL start, the others SHALL wait in line

#### Scenario: a message written while a resume waits
- **WHEN** a person writes in a chat whose resume is in line
- **THEN** their turn SHALL start and the resume SHALL NOT be sent
