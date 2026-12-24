### Requirement: E2E-VIDEO-02 — On a Mac, nothing records unasked or behind a locked screen

On macOS outside CI, with the browsers on that machine, the E2E bench and the
walk scripts SHALL NOT record frames (video, `recordVideo`, trace
`screenshots`) unless a run asks for it (`E2E_VIDEO=1`, `E2E_EVIDENCE=1`,
`E2E_TRACE_SCREENCAST=1`, or `--video` for a script), and SHALL NOT record
when the screen is locked or off as the run starts, saying so in one line. A
run that films SHALL keep the display awake until it ends. DOM snapshots and
screenshots stay. In CI, on Linux and with remote browsers nothing changes.

A recording WebKit leaves one IOSurface per frame in WindowServer while the
screen is locked, and at 65535 WindowServer aborts
(microsoft/playwright#43066, 2026-12-24).

#### Scenario: a plain run on the Mac records nothing

- **GIVEN** a Mac outside CI and a run that asks for no video
- **WHEN** the config resolves its recording options
- **THEN** video is off and the trace has no screenshots

#### Scenario: a clip asked behind a locked screen

- **GIVEN** a Mac outside CI whose screen is locked
- **WHEN** a run asks for video
- **THEN** the tests run without recording, one line says why and where to film, and no `caffeinate` starts
