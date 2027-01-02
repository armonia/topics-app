### Requirement: NAV-TRAIL-01 — Back and forward go through the tabs this window showed

Each window SHALL keep the tabs that were in front in it, in order, a tab inside
a project counting as its own. Going back SHALL show the one before, going
forward the one after; showing another tab from there SHALL drop what was ahead.
A tab that is closed, or that lives in another window, SHALL be stepped over and
SHALL be there again once it is open here. A step SHALL never land on the tab
already in front. A reload of the window SHALL keep the list.

A card open on a board, the general one or a project's, SHALL be a place of its
own: back SHALL close it and stay on the board, forward SHALL open it again.
Closing it by hand SHALL be that same step. A card opened by a link SHALL go back
to where the link was.

#### Scenario: a closed tab in the middle
- **GIVEN** three tabs visited in order
- **WHEN** the second is closed and back is pressed on the third
- **THEN** the first SHALL be in front

#### Scenario: a tab taken to another window
- **GIVEN** a tab visited here and then dragged out into a window of its own
- **WHEN** back is pressed here
- **THEN** that tab SHALL be stepped over, and its window SHALL NOT be raised

#### Scenario: a card open on the board
- **GIVEN** a chat, then the board, then one of its cards opened
- **WHEN** back is pressed twice
- **THEN** the card SHALL be closed with the board still in front, and then the chat SHALL be in front

#### Scenario: a card opened from a link in a chat
- **GIVEN** a chat in front and a link of its that opened a card on the board
- **WHEN** back is pressed
- **THEN** the chat SHALL be in front
- **WHEN** forward is pressed
- **THEN** the board SHALL be in front with that card open

#### Scenario: inside a project
- **GIVEN** two tabs of a project visited, then a tab outside it
- **WHEN** back is pressed twice
- **THEN** the project SHALL be in front on its second tab, and then on its first
