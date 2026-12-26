### Requirement: NAV-TRAIL-01 — Back and forward go through the tabs this window showed

Each window SHALL keep the tabs that were in front in it, in order, a tab inside
a project counting as its own. Going back SHALL show the one before, going
forward the one after; showing another tab from there SHALL drop what was ahead.
A tab that is closed, or that lives in another window, SHALL be stepped over and
SHALL be there again once it is open here. A step SHALL never land on the tab
already in front. A reload of the window SHALL keep the list.

#### Scenario: a closed tab in the middle
- **GIVEN** three tabs visited in order
- **WHEN** the second is closed and back is pressed on the third
- **THEN** the first SHALL be in front

#### Scenario: a tab taken to another window
- **GIVEN** a tab visited here and then dragged out into a window of its own
- **WHEN** back is pressed here
- **THEN** that tab SHALL be stepped over, and its window SHALL NOT be raised

#### Scenario: inside a project
- **GIVEN** two tabs of a project visited, then a tab outside it
- **WHEN** back is pressed twice
- **THEN** the project SHALL be in front on its second tab, and then on its first
