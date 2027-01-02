### Requirement: NATIVERETURN-01 — A browser page that comes back on screen is woken and resized

On a WKWebView shell, when a native browser page comes back on screen (its tab is
shown, its window is reopened, restored, uncovered or focused again) the pane
SHALL wake the page with an evaluation and SHALL change the view's size and put it
back: the gesture that cures a page left black after a tab switch.

The resize SHALL go out when the page answers, or after 400 ms without an answer;
an answer that comes later, up to a minute, SHALL get its own, and no return SHALL
send more than three. A window looked away from for less than ten seconds SHALL
move nothing, unless it cut a return short. A view that is parked, hidden, under a still,
paused, or whose tab changed meanwhile SHALL NOT be moved or brought on screen
(`NATIVEPARK-01`); a return found under a still SHALL run when the still comes off,
and the return of a view shown before it has a place SHALL run when it gets one.

A window the shell keeps awake while nobody can see it (`IDLE-08`) counts as left,
though its document says visible: that SHALL NOT use up the return, which SHALL
run when the window is seen or focused again.

A slot that changes size during a return SHALL send the view its new size and
SHALL NOT end the return: a page that had not answered yet still gets its resize.

A return that took more than 700 ms to answer, or whose slot changed size between
0.7 and 15 seconds after it, SHALL leave one line in the server log with the answer
time, the minutes away, the number of resizes and by how many points the slot
moved, and no address or title. The line SHALL call it a resize by hand only when
the slot also came back, within five seconds, to a size it had held: a change that
stays is the layout settling.

The desktop shell SHALL do the same, once, for any caller that shows a pane: it
resizes when the page answers, within a minute, and not on a delay. One second
after the show it SHALL read how many surfaces the page holds, how many are
empty and whether the page is suspended, without changing them. It SHALL leave
that reading in the server log, one line for a return and no address or title,
when the page holds no surface or an empty one, when it is suspended, or when the
pane changes size in the seconds after; a page that is drawn and left alone
SHALL write nothing.

#### Scenario: coming back to a tab
- **GIVEN** a page hidden behind another tab
- **WHEN** its tab is shown again
- **THEN** the view SHALL be shown, woken, made a few points shorter and put back at its place

#### Scenario: the tab changes again
- **GIVEN** a return whose page has not answered yet
- **WHEN** the person switches to another tab
- **THEN** no later step of that return SHALL reach the view

#### Scenario: work starts while the window is covered
- **GIVEN** a page on screen in a window the person has left behind another app
- **WHEN** the shell keeps the window awake for some work, and the person comes back later
- **THEN** the page SHALL be woken and resized when they come back

#### Scenario: a slow page
- **GIVEN** a page that answers after 1.2 seconds
- **WHEN** it comes back
- **THEN** it SHALL be resized once without the answer and once with it
- **AND** one line SHALL reach the server log

#### Scenario: the layout settles before the page answers
- **GIVEN** a return whose page has not answered yet
- **WHEN** its slot changes size and the page answers later
- **THEN** the view SHALL get the new size at once, and a resize when the page answers

#### Scenario: a live page taken over by a remount
- **GIVEN** a live page shown by a pane that has not measured its slot yet
- **WHEN** the slot is measured
- **THEN** the page SHALL be woken and resized at that place

#### Scenario: a hand and a layout that settles
- **WHEN** the slot changes size two seconds after a return and stays
- **THEN** the line in the server log SHALL say the slot moved, and not by hand
- **WHEN** it is put back where it was a moment later
- **THEN** the line SHALL say it was resized by hand

#### Scenario: a page that came back black
- **GIVEN** a page whose surfaces the system emptied
- **WHEN** it has been back on screen for a second
- **THEN** one line in the server log SHALL say how many surfaces are empty, and whether the pane was resized after
