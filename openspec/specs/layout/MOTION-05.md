### Requirement: MOTION-05 — A looping animation costs no repaint, and nothing loops out of sight

An infinite animation under `client/src` SHALL touch only `opacity` or `transform`
(with `translate`, `rotate`, `scale`), and `check:animation-paint` SHALL fail on any
other property, or on a loop whose keyframes it cannot read.

The cue of work in progress (the live timer, the turn phrase) SHALL stay legible when
still, in light and in dark.

A looping animation SHALL be paused while its element is off screen and while the
window is in the background.

#### Scenario: a sweep on background-position comes back
- **WHEN** an infinite animation moves `background-position`
- **THEN** `check:animation-paint` is red and names the file, the line and the property

#### Scenario: a live row is scrolled out of view
- **GIVEN** a row with a looping cue
- **WHEN** it leaves the viewport
- **THEN** its animation is paused, and it resumes when the row is back
