# Elenco di parità: mailwatch contro Topics (passo 7)

**Stato: riscontrato sul sorgente** di `mailwatch.py` (righe citate sotto). Nessuna riga resta senza prova o destinazione.

Classi in inglese nel codice: importante = `important`, conferma = `confirmation`, risorsa = `resource`,
offerta = `offer`, candidatura = `application`.

| Funzione di mailwatch | In Topics | Prova |
|---|---|---|
| Classificare con un modello economico | `classify.ts` (comando della casella, mai il corpo) | `rules.test.ts` «commandClassifier» |
| Classe importante → avviso al proprietario | regola `alert`, `seedMailwatchClasses` | `mailwatch-classes.test.ts` (un avviso per mail) |
| Classe conferma → chiude i promemoria, nel dubbio avvisa (l.56) | **Fuori** dal seme `alert`: chiudere un promemoria è una scrittura (`remindctl`); nel dubbio mailwatch avvisa, e quel caso resta a mailwatch finché non c'è un'azione di chiusura | `mailwatch-classes.test.ts` (nessun avviso per `confirmation`) |
| Classe risorsa → link nel canale Discord delle risorse | **Fuori**: non è un avviso al proprietario; serve l'azione `chat` (passo 6) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe offerta → risposta ai fornitori e canale offerte | **Fuori**: scrive una risposta (Topics resta in sola lettura) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe candidatura → risposta standard | **Fuori**: come sopra | `mailwatch-classes.test.ts` (nessun avviso) |
| Avviso una volta sola per mail | chiave `mail-rule-action:<id>` | `mailwatch-classes.test.ts` (due giri, un avviso) |
| Mail senza classe riconosciuta | il classificatore dà `null`, nessun avviso | `mailwatch-classes.test.ts` «fuori elenco» |
| Registrazione non attesa avvisa (l.45-48); attesa si tace | **Fuori**: «attesa» si decide su `state/registrazioni.jsonl`, stato di un agente che Topics non legge; resta a mailwatch, che avvisa | non applicabile |
| «Sospetta» = allarme phishing aggiunto all'avviso (l.2397, 2435), mai per risposte a mail del proprietario (l.2385-2389) | **Fuori**: è un testo in più dell'avviso, non una classe; la regola `important` avvisa comunque | non applicabile |
| `agire=false` (informative: avviso + archiviata) | l'avviso è la regola `important`; l'archiviazione è **Fuori** (scrive nella casella) | `mailwatch-classes.test.ts` (avviso) |
| Prefiltro senza modello (`prefilter`, l.778) | **Fuori** dal passo 7: riduce solo le chiamate al modello, non cambia gli avvisi; il classificatore di Topics vede solo ciò che il comando della casella gli passa | non applicabile |
| Avviso su WhatsApp | `alert` verso il canale del proprietario; in ombra solo un canale di prova | passo 8 |
| Preparare bozze | azione `draft` | `rules.test.ts` |
| Mail del cliente al thread del lavoro | azione `chat` | passo 6 |
| Archiviare il rumore, outreach, support desk | **Fuori** (vedi «Fuori» nella change) | non applicabile |
| Leggere la PEC | adattatore IMAP | passo 1 |

## Dove si chiama il seme

`seedMailwatchClasses` non è collegato al boot di proposito: seminare accende regole `alert` e, prima della settimana
in ombra, avviserebbe due volte con `mailwatch`. Sarà chiamato al passo 8, da `startMailRules` in
`server/mail/rules/wiring.ts`, una volta per casella dichiarata, nel momento in cui le regole passano al canale di prova.
