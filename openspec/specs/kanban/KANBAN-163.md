### Requirement: KANBAN-163 - A simulator an agent boots is heavy work and runs in the background

A command that boots a simulator (`simctl boot`, `bootstatus -b`) SHALL wait in
the line of KANBAN-114, and only one simulator SHALL boot at a time. On macOS the
server SHALL watch for the simulator that command boots, move it and all its
processes to background priority, and keep the place taken after the command has
ended, until the boot has settled or five minutes have passed. A simulator that
was already on, or of a device the command does not name, SHALL NOT be touched.
The Bun server and the Rust server SHALL behave the same.

#### Scenario: an agent boots a simulator
- **WHEN** the command of an agent boots a device and its simulator appears
- **THEN** its processes SHALL run in the background and the place SHALL stay taken until they calm down

#### Scenario: a second boot
- **WHEN** another command boots a simulator while one is still booting
- **THEN** it SHALL wait, and other heavy commands behind it SHALL NOT be held by it

#### Scenario: the person's simulator
- **WHEN** a simulator was on before the command, or belongs to another device
- **THEN** its processes SHALL keep their priority

#### Scenario: the boot fails
- **WHEN** the command ends and no simulator appears
- **THEN** the place SHALL be freed
