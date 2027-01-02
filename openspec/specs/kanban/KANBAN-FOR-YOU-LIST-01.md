### Requirement: KANBAN-FOR-YOU-LIST-01 — «For you» is one list, one row a thing to answer

The board's page «For you» SHALL show what waits for the person as ONE list, newest first, with no group heading: each row is one card. A row that is more than a question (something to look at, or to do by hand) SHALL say so with a small icon in its second line, before the project, with the same word for a screen reader; a plain question SHALL have no icon. A question SHALL take up to three lines. Cards of one subject SHALL NOT be folded into one row. The number of the Board button, of the bell for its cards, and of «N of M» SHALL be the number of rows still asking.

After the last request, scrolling with the list and never pinned, there SHALL be one closed row «not waiting for you», with its count, holding who is at work first and then the cards that wait but not for the person, each once and each by the card's own name, never by a question or its asker's advice; above it, when there are any, a closed row «to be rewritten» with its count, holding the person's questions that cannot be understood by themselves (HOLD-31), which are never counted as «not waiting for you»; and, when there are news (which ask nothing and are in no number), their own closed row. Nothing else.

An answer SHALL be given only to the question it was pressed on. The buttons of a request, or of the next question of the same card, that come where others were SHALL take no press for the same moment the keys wait (400 ms), and SHALL say so (`aria-disabled`) without changing their look: the second tap of a quick two answers nothing. A press that began on one question and ends on the next SHALL answer neither.

The Board tile SHALL show its number at all times, under the pointer and the keyboard focus too: the circle that closes its open tab SHALL stand after the number, never over it.

A card SHALL speak with one voice: where its question still stands, the reason for sending it back because the agent did not deliver SHALL NOT be shown; a card with no question of its own is not in the list.

On «For you» the bar SHALL hold the two pages and the search, and no filter and no other command; where the bar has no room for one of the two, a menu SHALL hold it. On a project's own board the list SHALL say whose project it is. «All cards» SHALL be one click away; the way back SHALL find the same request and the same point of the list, and «All cards» SHALL be found scrolled as it was left.

#### Scenario: one list
- **GIVEN** fifteen cards asking, of several projects
- **THEN** the list SHALL show fifteen rows and no heading, and the Board button and the bell SHALL say fifteen

#### Scenario: a question on a delivery the agent did not make
- **GIVEN** a card in review that the system delivered, asking «publish this line?»
- **THEN** the request SHALL show the question and its recommendation, and no line saying to send it back

#### Scenario: all cards and back
- **GIVEN** the list read down and a request open
- **WHEN** the person opens «All cards», scrolls a column and goes back
- **THEN** the same request SHALL be open and the list at the same point, and «All cards» opened again SHALL keep its column's scroll

> Tests: `client/src/components/Board/forYou/forYouModel.test.ts`, `client/src/components/Board/cardAsk.test.ts`, `tests/e2e/board-for-you.spec.ts`.

The glyph of a tile of the nav row (Board, Agents) SHALL NOT shrink, whatever the column's width and the figures. What does
not fit SHALL give way whole: the second figure (work in progress) first, never the figure that asks for the person. Under
the pointer or the keyboard focus the closing circle takes the second figure's place, and where there is none it stands in a
place of its own after the figure that asks, covering neither.
