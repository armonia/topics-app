### Requirement: RUSTSRV-15 - What the Bun server does is listed by a command, item by item

Before the Bun server is removed, one command SHALL list what it does, read
from the sources: routes, agent tools, events, written tables, environment
variables, settings columns, periodic work, what the boot starts and source
files. Each row SHALL carry where the item is in Rust and, in every section but
the source files, the test that exercises it. A route SHALL count as present
only with the line that declares it: a match of words is shown as a lead and
counts as open. A row without them SHALL count as open unless a written reason
says why the item is not needed, and the check mode SHALL fail while a row is
open.

#### Scenario: a route only spelled somewhere
- **GIVEN** a Rust file that holds the words of a route and declares none
- **WHEN** the list is generated
- **THEN** the row SHALL say `words only` and count as open

#### Scenario: a route no test asks for
- **GIVEN** a write route of the Bun server
- **WHEN** no test that runs against Rust requests it with its method
- **THEN** its row SHALL have no proof

#### Scenario: a test asks for the route
- **GIVEN** a test that requests a path the route accepts, naming its method
- **WHEN** the list is generated
- **THEN** the row SHALL name that test and its line

#### Scenario: a pair read by hand no longer holds
- **GIVEN** a row whose Rust line or test was written down by hand with an anchor
- **WHEN** that anchor is no longer in the file
- **THEN** the command SHALL stop and name the row
