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
(`NATIVEPARK-01`); a return found under a still SHALL run when the still comes off.

A return that took more than 700 ms to answer, or that the person followed with a
resize within ten seconds, SHALL leave one line in the server log with the answer
time, the minutes away and the number of resizes, and no address or title.

The desktop shell SHALL do the same, once, for any caller that shows a pane: it
resizes when the page answers, within a minute, and not on a delay. One second
after the show it SHALL write how many surfaces the page holds, how many are
empty and whether the page is suspended, without changing them.

#### Scenario: coming back to a tab
- **GIVEN** a page hidden behind another tab
- **WHEN** its tab is shown again
- **THEN** the view SHALL be shown, woken, made a few points shorter and put back at its place

#### Scenario: the tab changes again
- **GIVEN** a return whose page has not answered yet
- **WHEN** the person switches to another tab
- **THEN** no later step of that return SHALL reach the view

#### Scenario: a slow page
- **GIVEN** a page that answers after 1.2 seconds
- **WHEN** it comes back
- **THEN** it SHALL be resized once without the answer and once with it
- **AND** one line SHALL reach the server log
