### Requirement: TURN-CEILING-10 — A chat cut mid-work resumes ahead of new work

A turn that starts by itself in a chat whose last turn ended in error in the past six hours picks up work that already held a place. Sixty seconds after it got in line it SHALL start although the machine is over its ceiling, its CPU full or its load high. Such early starts SHALL be at least sixty seconds apart, so many cuts at once still come back as a line. It SHALL still wait while memory or temperature is at its limit, or while the open turns are a group over twice the cores (a ceiling set by hand SHALL NOT be exceeded). A turn cut by a server restart is not one of these: it waits like the others. When the machine has room, it goes after a chat a person wrote in and before the rest.

#### Scenario: the network drops one chat on a full machine
- **GIVEN** a machine at its ceiling and a chat whose turn ended in error
- **WHEN** its resume has been in line for sixty seconds
- **THEN** it SHALL start, and the other turns SHALL stay in line

#### Scenario: many chats cut together
- **WHEN** two cut chats are in line on a full machine
- **THEN** the second SHALL start at least sixty seconds after the first

> Born on 29/12/2026: two chats cut by the network got their resume accepted in under two minutes and started it twenty minutes later.
> Tests: `server/services/turn-ceiling.test.ts`, `server/boot/turn-ceiling-wiring.test.ts`, `native/server-shared/src/server/turn_ceiling_tests.rs`, `native/server-app/src/wire/turn_ceiling/cut_chat.rs`.
