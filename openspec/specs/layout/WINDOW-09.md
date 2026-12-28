### Requirement: WINDOW-09: A tab that comes back keeps its row in the column

A tab that goes back from its own window SHALL keep one row in the column, where it
was: by "Riporta", by the entry of its menu, by a drag, by its window closing or by a
restart. This holds for a loose chat, a project's chat, a whole project, a terminal,
a browser, a file and the board. A file of a project has a row only while it is out.

- the tab SHALL be there once, not archived, with its unsaved text and its process;
- asked back by "Riporta", the menu or a drag, it SHALL be in front;
- a window that has not read the chats yet SHALL take a tab handed to it only once it
  has: a project's chat SHALL NOT arrive there as a loose one;
- the window that takes it SHALL save the move at once, so that a save of the window
  that gives it up does not undo it;
- it SHALL NOT matter whether its project is mounted, closed in the column or behind
  another tab, nor how many tabs of the project come back together. The main window
  SHALL hold a project's tab until the project has it, chats included;
- while it is out, its row SHALL stay, say that it is in another window, and a click
  SHALL bring that window forward (WINDOW-03).

#### Scenario: a chat, a second time
- **GIVEN** a project's chat torn off, brought back and torn off again
- **WHEN** the user presses "Riporta"
- **THEN** the chat SHALL be in front in its project and its row in the column

#### Scenario: the project is not mounted
- **GIVEN** a project's chat in its own window, and the main window restarted on another tab
- **WHEN** the chat is brought back
- **THEN** its project SHALL open with the chat in front, and its row SHALL be there
