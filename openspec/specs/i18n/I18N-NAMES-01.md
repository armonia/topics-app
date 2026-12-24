### Requirement: I18N-NAMES-01 — Anche i nomi che compaiono al passaggio o si sentono seguono la lingua scelta

Un `title`, un `aria-label` e le prop che lo diventano SHALL passare dalle traduzioni, in
italiano e in inglese. Un controllo SHALL fallire se ne compare uno scritto a mano, anche
di una parola sola, dentro un testo composto o in una costante. Ciò che resta scritto a
mano SHALL stare in un elenco con il motivo, e una voce che non serve più SHALL far fallire
il controllo.

#### Scenario: un tasto nuovo con un nome scritto a mano
- **GIVEN** un tasto con `title` «Search (Ctrl+K)» scritto nel componente
- **WHEN** gira il controllo sulla lingua
- **THEN** SHALL fallire e dire file, riga e testo

#### Scenario: l'app in italiano
- **GIVEN** l'app in italiano
- **WHEN** il puntatore si ferma sulla lente in testa alla barra laterale
- **THEN** il suggerimento SHALL dire «Cerca»
