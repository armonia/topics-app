### Requirement: USAGE-40 — The Usage page answers three questions from one reading, and never promises what it did not read

`GET /api/usage/quota?days=1|7|30` SHALL count the points of the Claude week (100 is the whole week of one account) from the quota history alone, and SHALL give them grouped by project, account, model and person. The four views SHALL add up to the same total, to the thousandth: calls with no name and points of an hour with no call seen SHALL each have a row of their own. The same answer SHALL carry each of the last seven days against the average of the same day in the four weeks before, and the pace of the last 24 hours with whether it can be relied on. A day that is over SHALL be counted once and kept; the answer SHALL be ready when asked. Both servers SHALL give the same answer.

With the hub, the page SHALL show, in this order: what waits for the person, with its button; how much is left and whether it lasts until it renews; one list of who is using it; one chart against the usual; the technical details, closed. It SHALL show no money.

#### Scenario: The four views say the same total
- **GIVEN** calls of several people, projects, models and accounts, some without a project or an author, and an hour with a rise and no call
- **WHEN** the window is 1, 7 or 30 days
- **THEN** the rows of each view SHALL add up to the total, and an open row's parts to the row

#### Scenario: Several accounts end one after the other and one reaches its renewal
- **GIVEN** three accounts that end today, one after the other, and a fourth that reaches its renewal
- **WHEN** the page says that the quota lasts
- **THEN** the sentence SHALL name the fourth, and its row SHALL be among those in sight
- **AND** the folded accounts SHALL say how many still have quota when one of them has none, never «at least 0%»

#### Scenario: No promise without readings
- **GIVEN** fewer than 12 of the last 24 hours read, or a last reading older than an hour, or the week of the account in use not read
- **WHEN** the page opens
- **THEN** it SHALL say it cannot tell whether the quota lasts, and why, and SHALL NOT say that it does

#### Scenario: A single false zero is not a reset
- **GIVEN** an account read at 55%, then 0%, then 56% within half an hour
- **WHEN** the points are counted, on either server
- **THEN** the hour SHALL count 1 point, not 56

#### Scenario: A failed reading is not a zero
- **GIVEN** the quota cannot be read
- **WHEN** the page opens
- **THEN** each part that depends on it SHALL say so with «Retry», and no part SHALL show 0% in its place
