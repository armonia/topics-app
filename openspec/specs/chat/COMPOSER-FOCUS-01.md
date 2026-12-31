### Requirement: COMPOSER-FOCUS-01: The keyboard stays with what the person opened

A chat that comes to the front SHALL give the keyboard to its message field, so that one
writes at once. It SHALL do so only while the person has opened and touched nothing else:
the chat of a link, and one whose history is slow, get there after them.

- While a menu, ⌘K, a dialog or a confirmation is open the field SHALL NOT take the
  focus, wherever the browser has left it: WebKit gives none to a clicked button.
- The field a person is writing in SHALL keep it. A key or a press that leaves the field
  (Enter, a shortcut that changes tab, a press on another row) SHALL let it go.
- The second hand-over, when the chat turns out empty and its field moves to the middle,
  SHALL NOT take the focus from what got it after the arrival.
- A chat already in front SHALL NOT be activated again.
- Going to a page (the Settings, a web page, a terminal) SHALL end the defence of a link:
  its chat SHALL NOT come back in front.

#### Scenario: a menu opened while the chat loads
- **GIVEN** a chat opened by a link, its history not in yet
- **WHEN** the user menu is opened and the chat then turns out empty
- **THEN** the focus SHALL still be on the menu

#### Scenario: the Settings opened after a link
- **GIVEN** a chat opened by a link a moment ago
- **WHEN** the Settings are opened
- **THEN** they SHALL stay in front

#### Scenario: a chat opened and nothing else
- **GIVEN** a chat opened by a link, its history not in yet
- **WHEN** the person writes, and the chat then turns out empty
- **THEN** every letter SHALL be in its field
