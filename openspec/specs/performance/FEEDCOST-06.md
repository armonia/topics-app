### Requirement: FEEDCOST-06 — No list answer is larger than one page

The list routes (a project board, the feed of every board, the scheduled jobs,
a chat's messages) SHALL answer at most 256 KB to the product's own readers,
however much data is behind them. The board lists and the jobs SHALL answer one
page from the offset `from`, with `next` for the following one; a chat's
messages with `fit=1` SHALL keep the newest that fit. Without those parameters
a route answers as before, so an older client loses nothing. A board SHALL read
its open cards and the capped closed ones, and the older closed cards only when
asked, and a reader of the open cards alone (`doneLimit=0`) SHALL never get a closed
one, not even when none is open. The measure of 2026-12-28 behind this: 2.3 GB read in an hour by one
window, one board answer of 6.6 MB.

#### Scenario: a list far larger than a page
- **GIVEN** more data than 256 KB on each list route
- **WHEN** a reader follows `next` to the end
- **THEN** no body SHALL exceed 256 KB and every row of the unpaged answer SHALL come

#### Scenario: show more past the rows on hand
- **GIVEN** a board holding closed cards the server has not sent
- **WHEN** the person asks the Done column for more
- **THEN** the board SHALL read one more page of them
