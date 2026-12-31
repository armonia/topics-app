### Requirement: LEAK-06 — A `topic:updated` costs no memory in proportion to board × bell

Every `topic:updated` recomputes the bell, the sidebar signals and the search
scope. The bell SHALL read each board card a fixed number of times per
computation, the project root SHALL be resolved once per distinct folder and not
once per topic, and the topic list SHALL be read from the copy shared per map
(`topicList`).

On a bench of 5,000 topics and 1,320 cards, one hundred events allocated 897 MB,
over 400 of them in the bell: for every card in review it walked all the counted
rows, building two strings per comparison. WebKit collects late, and the window's
footprint carries that garbage with it.

#### Scenario: a board full of cards in review
- **GIVEN** 400 cards in review waiting for the person
- **WHEN** the bell is computed again
- **THEN** each card SHALL be read fewer than ten times
