### Requirement: ASK-13 -- Una domanda che parla di foto le porta con sé

Una domanda che nomina foto, schermate, screenshot o immagini, e non ne ha
nessuna allegata, SHALL essere rifiutata prima di arrivare alla persona, col
nome del campo dove allegarle: in chat (`ask_user_question`,
`ask_open_question`) e sulla card (`comment_task` con `options`). In
`ask_user_question` la regola vale per ogni singola domanda. Le parole dentro
codice e link NON SHALL contare. Una domanda che parla di immagini senza niente
da guardare SHALL passare dichiarandolo con l'elenco vuoto (`images: []`,
`media: []`). Un commento le cui opzioni sono tutte azioni della board
(«Landa su main») è una consegna, non una domanda, e NON SHALL essere fermato.

#### Scenario: foto nominate e non allegate
- **GIVEN** una domanda «Quale schermata preferisci?» senza immagini
- **WHEN** l'agente la pone, in chat o sulla card
- **THEN** lo strumento SHALL fallire e nulla SHALL arrivare alla persona

#### Scenario: allegate, o niente da guardare
- **GIVEN** la stessa domanda con le immagini allegate, oppure con l'elenco vuoto
- **WHEN** l'agente la pone
- **THEN** la domanda SHALL partire
