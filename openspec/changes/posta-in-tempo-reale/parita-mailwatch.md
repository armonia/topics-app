# Elenco di parità: mailwatch contro Topics (passo 7)

**Stato: riscontrato sul sorgente** di `mailwatch.py` (righe citate sotto). Nessuna riga resta senza prova o destinazione.

Classi in inglese nel codice: importante = `important`, conferma = `confirmation`, risorsa = `resource`,
offerta = `offer`, candidatura = `application`.

| Funzione di mailwatch | In Topics | Prova |
|---|---|---|
| Classificare con un modello economico | `classify.ts` (comando della casella, mai il corpo) | `rules.test.ts` «commandClassifier» |
| Classe importante → avviso al proprietario | regola `alert`, `seedMailwatchClasses` | `mailwatch-classes.test.ts` (un avviso per mail) |
| Classe conferma: chiude i promemoria (scrive al proprietario, l.1884) e nel dubbio avvisa (l.1888) | Il dubbio: classe `confirmation_doubt`, avviso. **Fuori**: chiudere i promemoria (scrive). | `mailwatch-classes.test.ts` «conferma dubbia e registrazione inattesa avvisano» |
| Classe risorsa → link nel canale Discord delle risorse | **Fuori**: non è un avviso al proprietario; serve l'azione `chat` (passo 6) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe offerta → risposta ai fornitori e canale offerte | **Fuori**: scrive una risposta (Topics resta in sola lettura) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe candidatura → risposta standard | **Fuori**: come sopra | `mailwatch-classes.test.ts` (nessun avviso) |
| Avviso una volta sola per mail | chiave `mail-rule-action:<id>` | `mailwatch-classes.test.ts` (due giri, un avviso) |
| Mail senza classe riconosciuta | il classificatore dà `null`, nessun avviso | `mailwatch-classes.test.ts` «fuori elenco» |
| Registrazione non attesa avvisa, attesa tace (mailwatch.py l.45-48, 2347-2358: prima del modello) | Classe `unexpected_registration`: avvisa. Contratto: il comando del classificatore risponde `null` per una registrazione attesa (la lista delle attese è sua, non del repo) | `mailwatch-classes.test.ts` «conferma dubbia e registrazione inattesa avvisano» |
| «Sospetta» = «SOSPETTA, non aprire link o allegati» in testa all'avviso (l.2397, 2435); mai per risposte a mail del proprietario (l.2385-2389) | Classe `suspicious`: il titolo dell'avviso porta l'allarme; una risposta a una mail del proprietario scende a `important` (`answersOwnMail`) | `mailwatch-classes.test.ts` «sospetta…» (due test) |
| `agire=false` (informative: avviso + archiviata) | l'avviso è la regola `important`; l'archiviazione è **Fuori** (scrive nella casella) | `mailwatch-classes.test.ts` (avviso) |
| Prefiltro prima del modello (`prefilter` l.778-790, 2351-2358): scarta no-reply e Aggiornamenti/Forum/Promozioni/Social (mai avvisate), fa passare «servizio critico» (l.784-786, 1011) | `prefilter.ts`: i mittenti automatici non arrivano al modello, salvo oggetto critico (la richiesta porta `critical`). Le etichette Gmail non sono nel messaggio salvato: le scarta il comando del classificatore | `mailwatch-classes.test.ts` «prefiltro» |
| Avviso su WhatsApp | `alert` verso il canale del proprietario; in ombra solo un canale di prova | passo 8 |
| Preparare bozze | azione `draft` | `rules.test.ts` |
| Mail del cliente al thread del lavoro | azione `chat` | passo 6 |
| Archiviare il rumore, outreach, support desk | **Fuori** (vedi «Fuori» nella change) | non applicabile |
| Leggere la PEC | adattatore IMAP | passo 1 |

## Dove si chiama il seme

`seedMailwatchClasses` non è collegato al boot di proposito: seminare accende regole `alert` e, prima della settimana
in ombra, avviserebbe due volte con `mailwatch`. Sarà chiamato al passo 8, da `startMailRules` in
`server/mail/rules/wiring.ts`, una volta per casella dichiarata, nel momento in cui le regole passano al canale di prova.
