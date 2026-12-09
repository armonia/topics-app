## ADDED Requirements

### Requirement: PROJECT-TABS-01 — Project Window Pane Management

The system SHALL support opening, switching, and closing pane tabs within a project window context.

#### Scenario: Project window displays its own tab bar
- **GIVEN** the user opens a project from the sidebar
- **WHEN** the project window loads
- **THEN** a tab bar is visible within the project window
- **AND** at least one default pane tab is shown

#### Scenario: Add pane via project window add-pane menu
- **GIVEN** a project window is open with its tab bar visible
- **WHEN** the user clicks the add pane (+) button in the project tab bar
- **THEN** a dropdown menu appears with available pane types (Files, Terminal, Browser, Git, etc.)
- **AND** selecting a pane type adds a new tab to the project window

#### Scenario: Switch between project pane tabs
- **GIVEN** a project window has multiple tabs open (e.g., Files and Terminal)
- **WHEN** the user clicks a different tab in the project tab bar
- **THEN** the content area switches to show the selected pane
- **AND** the clicked tab becomes the active tab

#### Scenario: Close a project pane tab
- **GIVEN** a project window has multiple tabs open
- **WHEN** the user clicks the close button on a tab
- **THEN** the tab is removed from the project tab bar
- **AND** the adjacent tab becomes active

### Requirement: PROJECT-TABS-02 — Project Tab State Persistence

The system SHALL persist project window tab layout and restore it when the project is reopened.

#### Scenario: Project pane tabs persist after reload
- **GIVEN** the user has opened specific pane tabs in a project window (e.g., Files, Terminal, Git)
- **WHEN** the user reloads the page
- **THEN** the project window restores with the same pane tabs
- **AND** the active tab is the one that was active before reload

#### Scenario: Project layout with splits persists after reload
- **GIVEN** the user has split the project window into multiple pane groups
- **WHEN** the user reloads the page
- **THEN** the split layout is restored with the same groups and tabs

#### Scenario: An archived project reopens without the tabs it had
- **GIVEN** a project window has a Git preview open in the background next to a browser, and another tab shares the project's group
- **WHEN** the user archives the project from the sidebar menu, the project is restored and reopened in the same page
- **THEN** the reopened project window does not show the Git preview
- **AND** the project's local tab snapshot does not list it

### Requirement: PROJECT-TABS-03 — Project Tab Status Badges

The system SHALL display status badges on project tabs indicating git status and running processes.

#### Scenario: Project tab shows git modified file count
- **GIVEN** a project has modified files tracked by git
- **WHEN** the project tab is visible in the tab bar
- **THEN** the tab displays a badge or indicator showing the number of modified files

#### Scenario: Project tab shows running process count
- **GIVEN** a project has running processes (e.g., dev server)
- **WHEN** the project tab is visible in the tab bar
- **THEN** the tab displays a badge or indicator showing the number of running processes

### Requirement: PROJECT-TABS-MOBILE-01 — A project flattens to one pane at a time on a phone

The system SHALL render a project window's panes through `SplitTree` on desktop and
SHALL flatten them below the mobile breakpoint into a single chromeless layout (no
strip of tabs of its own since 08/12: the window's commands sit on the title row)
holding the same set of panes, with no split cells and no pane lost in the transition.

#### Scenario: The same panes survive the switch to a phone viewport
- **GIVEN** a project window is open with at least two panes in it (for example a chat and a browser)
- **THEN** the project window shows at least one split group cell on desktop
- **AND** the set of pane ids the project window holds is recorded
- **WHEN** the viewport is shrunk to a phone size (390×844)
- **THEN** no split group cell is rendered anywhere on the page
- **AND** no tab bar is visible inside the project window
- **AND** the set of pane ids the project window holds equals the set recorded on desktop

### Requirement: NOSTRIP-01 — The phone draws no tab strip over a topic, and names the surface instead

Below 768px the topics column is full screen and already lists the open surfaces,
so the system SHALL NOT draw the top tab strip and SHALL show the name of the
current surface in its place (a project window draws no strip either, see PROJECT-TABS-MOBILE-01).

#### Scenario: A topic on a phone viewport
- **WHEN** a topic is open at a phone viewport
- **THEN** no `panel-tab-bar` is visible
- **AND** the name of the current surface is shown in the mobile pane title

### Requirement: NOSTRIP-02 — On the phone the surface is switched from the list

The system SHALL keep switching surface possible from the topics list when the strip is absent.

#### Scenario: Switching from the drawer list
- **GIVEN** a topic with two surfaces on a phone viewport
- **WHEN** the user picks the other surface in the list
- **THEN** that surface is shown and the pane title changes to its name

### Requirement: NOSTRIP-03 — The board carries no strip either

The system SHALL apply the same rule with the board in front: no tab strip on the phone.

#### Scenario: Board on a phone viewport
- **WHEN** the board is open at a phone viewport
- **THEN** no `panel-tab-bar` is visible
