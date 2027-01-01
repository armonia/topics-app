### Requirement: USAGE-41 — The server learns each project's normal weight

Every five minutes the server SHALL read the consumption tree and keep, per project, its processor (the mean over 60 seconds) and memory, apart for a project at work and at rest. The server's own share divided among chats, work on other machines and builds or tests in progress SHALL NOT be counted. The normal SHALL be the median and the 95th percentile of the last 14 days, valid after three days of readings; before that the state is "learning". `GET /api/usage/project-weight` SHALL give each project's normal, current weight and state. Opening the consumption view SHALL show the last measured reading at once.

#### Scenario: A build is not the project's weight
- **GIVEN** a chat of the project runs a test build and a server, and has a share of the server's engine
- **WHEN** the project is weighed
- **THEN** only the server SHALL count
