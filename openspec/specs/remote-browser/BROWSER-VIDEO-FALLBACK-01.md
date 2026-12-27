### Requirement: BROWSER-VIDEO-FALLBACK-01 — A direct video that cannot connect SHALL give way to the rebuilt page at the first failure

The video transport has no relay: outside the home network its connection never
completes. The pane SHALL make one attempt, then show the rebuilt page (DOM
mirror) and say so in words. While it tries, it SHALL say what it is doing. The
manual retry SHALL stay available.

#### Scenario: signalling works and the connection does not
- **GIVEN** a pane in video mode whose peer connection stays on `checking`
- **WHEN** the connect budget runs out once
- **THEN** within 15 seconds the pane shows the rebuilt page and a line saying why
