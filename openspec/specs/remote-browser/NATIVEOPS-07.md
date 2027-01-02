### Requirement: NATIVEOPS-07 — Una pagina che rifiuta gli script e caricata lo stesso

L'apertura di una pagina in una pane nativa SHALL giudicare il caricamento anche
quando il documento rifiuta ogni script (un HTML servito con
`content-security-policy: sandbox`): in quel caso indirizzo e fine del
caricamento SHALL essere letti dalla webview. `sandbox` NON SHALL essere tolto.

#### Scenario: si apre un file HTML in sandbox
- **GIVEN** una pagina caricata che rifiuta ogni `eval`
- **WHEN** un agente la apre con `browser_open`
- **THEN** la risposta SHALL essere ok, con l'indirizzo della pagina e `ready` vero
