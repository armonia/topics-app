### Requirement: PLUS-01 - With the tabs at the side the only «+» is at the top of the column

With the tabs at the side a cell's title row SHALL hold no «+»: not alone, not in
a split, not on a chat, a browser, a terminal or a project, not on a tablet and
not with the column closed. The one of the window is in the column's header; a
project's is on its row in the column. With the tabs on top the strip SHALL keep
its own.

#### Scenario: a split with a chat and a browser

- **GIVEN** the tabs at the side and a grid of two cells, a chat and a browser
- **THEN** no title row holds a «+» and the column's header holds one
- **WHEN** the column is closed
- **THEN** no title row holds one either
- **WHEN** the column is open and its «+» is pressed
- **THEN** a new tab opens and the two cells stay

#### Scenario: the tabs on top

- **WHEN** the tabs move to the top bar
- **THEN** the strip holds its «+»
