### Requirement: PERFMEDIA-01 — No picture takes a percentage height in the flow of a box that keeps a proportion

An `<img>` or `<video>` with a percentage height, laid out in the flow of a box
that keeps a proportion, stops WebKit inside the board's panels: the layout never
ends and the window freezes, while Chromium draws it. Under `client/src` such a
picture SHALL be anchored to its box (`absolute inset-0`) or sit in a box of plain
height or stretched itself on its own, and `check:media-height` SHALL fail on any other. A box the check cannot
read SHALL be declared in the check with the number of pictures and the reason.

#### Scenario: A thumbnail loses its anchor
- **WHEN** the picture of a milestone, or the clip player, goes back to `h-full` in the flow
- **THEN** `check:media-height` is red and names the file and the line

#### Scenario: An avatar
- **GIVEN** a picture with `h-full` in a box of `h-5 w-5`
- **THEN** `check:media-height` SHALL pass

> Tests: `scripts/check/check-media-height.test.ts`. Not covered: a milestone with twelve pictures opened in WebKit, and the single-file viewers, never measured.
