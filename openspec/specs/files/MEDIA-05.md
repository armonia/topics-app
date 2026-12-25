### Requirement: MEDIA-05 — A clip opened in Topics SHALL start stopped and muted

Whoever works next to the app SHALL NOT hear a video or audio file it opens:
the person presses play.

A NAVIGATION to a video or audio file of `/api/media` SHALL receive a page with a
player that is paused and muted, never the bytes (the web engine's own media
document autoplays with sound). A subresource (`<video src>`, a download link)
SHALL keep receiving the bytes. The evidence viewer of the board SHALL open a
clip paused and muted. Real web sites opened in the pane SHALL NOT change.

#### Scenario: an agent opens a clip in the pane
- **GIVEN** an .mp4 with a sound track in an allowed folder
- **WHEN** it is opened with the pane tool
- **THEN** the player is paused and muted

#### Scenario: a clip in the evidence viewer
- **WHEN** the person opens a clip in the evidence viewer
- **THEN** it is paused and muted
