### Requirement: RUSTSRV-12 - What the Bun server does is listed by a command, item by item

Before the Bun server is removed, one command SHALL list what it does, read
from the sources: routes, agent tools, events, written tables, environment
variables, settings columns, periodic work and source files. Each row SHALL
carry where the item is in Rust and, for routes, tools, events and tables, the
test that exercises it. A row without them SHALL count as open unless a written
reason says why the item is not needed, and the check mode SHALL fail while a
row is open.

#### Scenario: a route no test asks for
- **GIVEN** a write route of the Bun server
- **WHEN** no test that runs against Rust requests it with its method
- **THEN** its row SHALL have no proof

#### Scenario: a test asks for the route
- **GIVEN** a test that requests a path the route accepts, naming its method
- **WHEN** the list is generated
- **THEN** the row SHALL name that test and its line
