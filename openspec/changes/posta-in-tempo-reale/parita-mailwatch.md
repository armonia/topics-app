# Elenco di parità: mailwatch contro Topics (passo 7)

Fonte: la descrizione in `proposal.md` e in `posta-per-gli-agenti`. Il sorgente di `mailwatch.py` non era leggibile
nella macchina dove è stato fatto questo passo: le righe segnate **da confermare** vanno riscontrate sul sorgente
prima del passo 8 (settimana in ombra). Nessuna riga resta senza prova o senza destinazione.

Le classi sono scritte in inglese nel codice: importante = `important`, conferma = `confirmation`, risorsa = `resource`,
offerta = `offer`, candidatura = `application`.

| Funzione di mailwatch | In Topics | Prova |
|---|---|---|
| Classificare con un modello economico | `server/mail/rules/classify.ts` (comando della casella, mai il corpo) | `rules.test.ts` «commandClassifier» |
| Classe importante, conferma, risorsa, offerta, candidatura → avviso | una regola `alert` per classe, `seedMailwatchClasses` | `mailwatch-classes.test.ts`, una prova per classe |
| Avviso una volta sola per mail | chiave `mail-rule-action:<id>` | `mailwatch-classes.test.ts` (due giri, un avviso) |
| Mail senza classe riconosciuta: nessun avviso | il classificatore dà `null` | `mailwatch-classes.test.ts` «fuori elenco» |
| Soglia e testo dell'avviso per classe | **da confermare** sul sorgente: oggi un solo testo generico | nessuna |
| Avviso su WhatsApp | `alert` passa dal canale del proprietario; durante l'ombra solo un canale di prova | passo 8 |
| Preparare bozze | azione `draft` esistente | `rules.test.ts` |
| Mail del cliente al thread del lavoro | azione `chat`, passo 6 | passo 6 |
| Archiviare il rumore, risposte standard alle candidature, outreach, support desk | **fuori**: restano in mailwatch (vedi «Fuori») | non applicabile |
| Leggere la PEC | adattatore IMAP, passo 1 | passo 1 |

Limite dichiarato: la regola dice solo la classe, non cambia l'urgenza dell'avviso per classe. Se il sorgente mostra
che `importante` e `offerta` si avvisano in modo diverso (orari, canale), si aggiunge un'azione con parametri: non
inventata qui.
