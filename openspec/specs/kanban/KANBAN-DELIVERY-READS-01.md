### Requirement: KANBAN-DELIVERY-READS-01 — «Delivery» reads as a list to open, and its numbers are legible

«Delivery» is a button that opens a list, not a switch. It SHALL keep one shape whether there is something to deliver or not: its name and the arrow of the bar's other lists, and it SHALL say to assistive technology that it opens one. Rose SHALL mean closed cards whose work is not on main, amber commits to publish; neither SHALL be used for «on». Each number SHALL have a contrast of at least 4.5 on its own ground, in both themes.

#### Scenario: closed cards not on main
- **GIVEN** two closed cards whose work is not on main
- **THEN** the button SHALL be rose with a legible «2», in light and in dark, and a press SHALL open the list with the two cards

> Tests: `tests/e2e/board-search-hint.spec.ts`.
