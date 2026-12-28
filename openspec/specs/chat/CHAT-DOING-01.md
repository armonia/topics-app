### Requirement: CHAT-DOING-01 — Ciò che un agente sta facendo si legge in parole

Ogni superficie che dice cosa fa un agente (riga del turno, righe dei comandi,
strisce degli agenti, colonna, card e scheda del task) SHALL usare un catalogo
solo: `shared/tool-phrase.ts` dà la chiave e l'oggetto, `client/src/lib/doing.ts`
la frase nella lingua della persona (`doing.*`). Il nome di uno strumento con i
trattini bassi NON SHALL comparire mai, né l'id di una card: la card si chiama
col suo titolo, o «una card» se la finestra non lo conosce.

- Uno strumento noto dice cosa fa e su cosa («Aggiorna il piano: Righe della
  colonna», «Legge App.tsx», «Avvia un agente: Righe della colonna»).
- Ogni strumento che Topics offre a un agente (`tool-surface.golden.json`) SHALL
  avere parole sue nelle due lingue: `update_goal_steps` dice «Aggiorna il piano».
- Un comando di shell SHALL essere letto in locale, senza chiamare un modello
  (`shared/shell-reading.ts`): vince il pezzo che conta (pubblicare più che
  provare, provare più che modificare, modificare più che leggere), con il
  secondo se ne fa due. Dei due si dice prima ciò che serve a chi legge: un
  fatto leggibile («Legge lo stato della PR 5196») davanti al nome di uno script
  o di una tabella, e ciò che si è salvato davanti alla pubblicazione. Catene,
  variabili, cicli, heredoc, `ssh` e comandi avvolti da un altro si leggono fino a
  ciò che lanciano davvero.
- Se il modello ha scritto a cosa serve il comando (`description`), vince quella.
- Il comando vero resta accanto, più quieto, e intero a un tocco.
- Il server NON SHALL leggere i comandi: ne manda l'inizio, fino a 2.048
  caratteri e con i suoi a capo, e li legge il client. La soglia è una sola
  (`COMMAND_PREVIEW_CHARS`, `shared/command-preview.ts`) per la cronologia, la
  striscia sotto la chat e la card. Su 20.793 comandi veri la frase cambia rispetto
  al comando intero nel 24,5% dei casi con 512 caratteri, 11,4% con 1.024, 4,9%
  con 2.048, che costa 269 byte in più a comando.
- Quei caratteri NON SHALL comparire a schermo: la riga resta una, e il riquadro
  del comando ne mostra sei righe.

MISURA: `bun test shared/shell-reading.test.ts shared/tool-phrase.test.ts
client/src/lib/doing.test.ts tests/integration/command-preview.test.ts` verde. Su 300 comandi veri presi a caso: 262 dicono
cosa fanno, 37 solo il nome dello script, 1 nulla (prima 50, in inglese e solo al
passaggio del mouse); 0,04 ms a comando.

#### Scenario: un comando in corso
- **GIVEN** un turno che lancia `cd client && rg -n "HeatRow" src | head`
- **WHEN** la riga del turno lo mostra
- **THEN** dice «Cerca «HeatRow» in src»

#### Scenario: il pezzo che conta è in fondo a un comando lungo
- **GIVEN** un comando di 1.900 caratteri che pubblica un ramo dopo i primi 1.024
- **WHEN** lo mostrano la cronologia ricaricata, la striscia o la card
- **THEN** tutte e tre dicono «Pubblica il ramo topics/column»

#### Scenario: uno strumento di Topics
- **GIVEN** un turno che chiama `update_goal_steps` con un passo in corso
- **THEN** la riga dice «Aggiorna il piano: » e il passo, mai `update_goal_steps`
