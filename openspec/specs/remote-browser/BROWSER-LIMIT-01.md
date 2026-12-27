### Requirement: BROWSER-LIMIT-01 — At the page ceiling the server SHALL close an unused page before refusing, and refuse in words

When the ceiling of live contexts is reached, the server SHALL close the page
left alone longest only if it has no viewer, no screencast, no agent driving it,
has been idle for ten minutes and holds no text somebody typed and has not sent.
In any doubt the page stays. When nothing can be closed, the pane SHALL say that
too many pages are open and what to do, never the raw server error.

#### Scenario: an unused page makes room
- **WHEN** one more page is opened at the ceiling and one page has been left alone for ten minutes
- **THEN** that page is closed and the new one opens

#### Scenario: nothing may be closed
- **GIVEN** every page is watched, driven, recently used or holds unsent text
- **WHEN** one more page is opened
- **THEN** the person reads that too many pages are open, and how to free one
