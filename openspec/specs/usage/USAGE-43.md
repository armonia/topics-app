### Requirement: USAGE-43 — A project row says when it is not in its norm

In the Processes view each project row SHALL say, in words and with an icon, when the project is over its normal weight (the figure of now beside the usual one, or beside the hand-set ceiling) and when its normal is still being learned. A project in its norm SHALL say nothing. A project over its weight SHALL NOT be gathered among the light rows. When the report cannot be read no row SHALL carry a flag. `GET /api/usage/project-weight` SHALL say which weight is over and against what.

#### Scenario: Over, learning and in the norm
- **GIVEN** a project over its usual memory, one still being learned and one in its norm
- **WHEN** the Processes view is open
- **THEN** the first SHALL read «1,6 GB, di solito 0,4», the second «Sto imparando», the third nothing

#### Scenario: Over and almost idle
- **GIVEN** a project over its memory that takes no processor
- **WHEN** the rows are gathered
- **THEN** it SHALL keep its own row
