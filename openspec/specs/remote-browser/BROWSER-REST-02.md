### Requirement: BROWSER-REST-02 - Every browser the server launches SHALL take the same priority band

The second engine, the one for local addresses, SHALL be put in the background band like the first whenever no person is using the browser.

#### Scenario: a local address opened by an agent
- **GIVEN** nobody is watching any pane
- **WHEN** the engine for local addresses is launched
- **THEN** every browser process of the server goes to the background band
