### Requirement: PROJECT-LISTED-01 - A project made on purpose is in the sidebar before anyone opens it

A project created with `POST /api/projects` SHALL be marked `listed` on its row, and the sidebar SHALL show a listed project as a closed row, with no tab, no pin and no chat, until it is opened or archived. The mark is durable: a window that was not connected when the project was made SHALL show the row at its next load. A project registered by itself (a folder resolved for a board or a dispatch) and one registered before this rule SHALL NOT be marked.

A folder registered as a project below an agent's home (`~/.topics/agents/<id>/...`) SHALL be a project like the others in the sidebar. The home itself, and a folder below it that is not registered, SHALL stay the agent's.

#### Scenario: No window was connected
- **GIVEN** no window of the owner is connected
- **WHEN** an agent creates a project and the owner later opens Topics
- **THEN** the sidebar SHALL show the project as a closed row

#### Scenario: The project is in the agent's own folder
- **GIVEN** a folder below the home of an agent
- **WHEN** it is registered with `POST /api/projects`
- **THEN** the sidebar SHALL show it as a project, and SHALL NOT show the agent's home as one

#### Scenario: The person archives it
- **GIVEN** a listed project with a closed row
- **WHEN** the person archives it
- **THEN** the row SHALL be gone, also after a reload
