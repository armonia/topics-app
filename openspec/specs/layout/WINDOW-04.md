### Requirement: WINDOW-04: Closing a window loses nothing, and a restart brings it back

Closing a torn-off window SHALL bring its tabs back to the main window, a
project's chat into its project. The processes behind them SHALL keep running. A
group made by the user SHALL stay a group, drawn in the main window again.

At the next start the four windows used last SHALL open again with their tabs, size
and position. The tabs of the others SHALL be in the main window, a project's in
their project, with the text typed in their files and not saved. A window whose display is gone SHALL open on one that is
there. A torn-off group without a window SHALL be brought back to the main one.

#### Scenario: close a torn-off window
- **GIVEN** a window with a chat and a terminal at work
- **WHEN** the user closes it
- **THEN** both SHALL be in the main window, and the terminal's process SHALL be the same

#### Scenario: a display was disconnected
- **GIVEN** a window saved on a display that is no longer connected
- **WHEN** the app starts
- **THEN** the window SHALL open inside a connected display

#### Scenario: more windows than a restart opens
- **GIVEN** nine windows at the last stop, the one used longest ago with text not saved in a file
- **WHEN** the app starts
- **THEN** four SHALL open, the tabs of the other five SHALL be in the main window, and that text SHALL be in its file
