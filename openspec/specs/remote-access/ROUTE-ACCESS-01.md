### Requirement: ROUTE-ACCESS-01 — Every writing route says who may call it

Each POST, PUT, PATCH and DELETE route served by `server/routes` or by the Rust front SHALL be declared in one list with who may call it: the person, an agent, the owner or anyone. The routes SHALL be read off the sources, so a route missing from the list, or a path the reading cannot tie to a route, fails the check. A route declared public SHALL be exactly one the access gate lets through without an identity.

#### Scenario: a new route is not declared
- **GIVEN** a `POST` route added to a router and not to the list
- **THEN** the check SHALL fail and name it

> Tests: `tests/unit/route-access.test.ts`.
