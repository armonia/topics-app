### Requirement: USAGE-42 — A project that stays over its weight gets one card

The server SHALL open one card in Backlog per project and cause (processor or memory), naming the heaviest process, when for 15 minutes the project is over 1.5 times its normal AND over it by at least 300 MB or 10% of a core. The normal compared is the lower of the last 14 days and of the best week of the last eight, so a slow growth does not become normal. A ceiling fixed by hand SHALL be checked without learning and SHALL never be raised by the server. When the weight goes back the server SHALL say it on the card and archive it if nobody took it.

#### Scenario: Over for fifteen minutes, then back
- **GIVEN** a project with a learned normal
- **WHEN** it stays over the threshold for 15 minutes and then goes back
- **THEN** exactly one card SHALL be opened and then closed

#### Scenario: A short spike
- **WHEN** one reading is over the threshold and the next is not
- **THEN** no card SHALL be opened

#### Scenario: Slow growth and hand-set ceiling
- **GIVEN** a project whose last two weeks grew well past its best week, or that passes the ceiling fixed by hand
- **WHEN** it stays there for 15 minutes
- **THEN** a card SHALL be opened
