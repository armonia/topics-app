### Requirement: LOOPLAG-07 - Background reads over many files or rows SHALL give the loop back

Watching a project's icon folders SHALL NOT register an operating system folder watch on the event loop: the folders are listed off the loop. Reading the memory stores for the system health and the chats waiting on a question for the machines overview SHALL hand the turn back to the event loop while they walk.

#### Scenario: arming the icon watch of a project
- **GIVEN** a project whose icon folders must be watched
- **WHEN** they are armed
- **THEN** no `fs.watch` SHALL be registered, and a change SHALL still be seen

#### Scenario: a store with hundreds of cards
- **GIVEN** a memory store with more cards than one slice
- **WHEN** the health report reads the stores
- **THEN** other work queued on the loop SHALL run before the read ends, with the same cards
