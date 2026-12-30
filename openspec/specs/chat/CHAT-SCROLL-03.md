### Requirement: CHAT-SCROLL-03 — A view never rests past the end of the transcript

When the transcript changes size and the view is found more than one pixel past its end, the view SHALL be put
back at the end, also for a reader who had scrolled up. It SHALL NOT be moved while the reader's hand is on the
scroll, so the elastic bounce stays theirs.

#### Scenario: A shorter list leaves the scroll offset where it was

- **GIVEN** a reader who scrolled up, and a scroll offset left past the end of the list
- **WHEN** the foot of the list changes size
- **THEN** the view is at the end of the list
