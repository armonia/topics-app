# Elenco di parità: mailwatch contro Topics (passo 7)

**Stato: riscontrato sul sorgente** di `mailwatch.py` (righe citate sotto). Nessuna riga resta senza prova o destinazione.

Classi in inglese nel codice: importante = `important`, conferma = `confirmation`, risorsa = `resource`,
offerta = `offer`, candidatura = `application`.

| Funzione di mailwatch | In Topics | Prova |
|---|---|---|
| Classificare con un modello economico | `classify.ts` (comando della casella, mai il corpo) | `rules.test.ts` «commandClassifier» |
| Classe importante → avviso al proprietario | regola `alert`, `seedMailwatchClasses` | `mailwatch-classes.test.ts` (un avviso per mail) |
| Classe conferma: chiude i promemoria (scrive al proprietario, l.1884) e nel dubbio avvisa (l.1888) | **NON PARITÀ**: non è nel seme; Topics non chiude promemoria e non avvisa sul dubbio. Una conferma dubbia oggi non avvisa | `mailwatch-classes.test.ts` «classi non offerte» |
| Classe risorsa → link nel canale Discord delle risorse | **Fuori**: non è un avviso al proprietario; serve l'azione `chat` (passo 6) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe offerta → risposta ai fornitori e canale offerte | **Fuori**: scrive una risposta (Topics resta in sola lettura) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe candidatura → risposta standard | **Fuori**: come sopra | `mailwatch-classes.test.ts` (nessun avviso) |
| Avviso una volta sola per mail | chiave `mail-rule-action:<id>` | `mailwatch-classes.test.ts` (due giri, un avviso) |
| Mail senza classe riconosciuta | il classificatore dà `null`, nessun avviso | `mailwatch-classes.test.ts` «fuori elenco» |
| Registrazione non attesa avvisa, attesa tace (mailwatch.py l.45-48, 2347-2358: prima del modello) | **NON PARITÀ**: Topics non legge `state/registrazioni.jsonl`; una registrazione attesa arriva al classificatore e, se la dice `important`, avvisa. Prima del passo 8 serve un posto: o il comando del classificatore le scarta, o una condizione di regola sul mittente | `mailwatch-classes.test.ts` «classi non offerte» (le registrazioni non hanno una classe propria) |
| «Sospetta» = «SOSPETTA, non aprire link o allegati» in testa all'avviso (l.2397, 2435); mai per risposte a mail del proprietario (l.2385-2389) | **NON PARITÀ**: la regola `important` avvisa senza il prefisso. Destinazione: passo 8, il classificatore restituisce `important` e `suspicious` e l'avviso `suspicious` porta il testo di allarme; senza, mailwatch non si spegne | nessuna ancora: lavoro del passo 8 |
| `agire=false` (informative: avviso + archiviata) | l'avviso è la regola `important`; l'archiviazione è **Fuori** (scrive nella casella) | `mailwatch-classes.test.ts` (avviso) |
| Prefiltro prima del modello (`prefilter` l.778-790, 2351-2358): scarta no-reply e Aggiornamenti/Forum/Promozioni/Social (mai avvisate), fa passare «servizio critico» (l.784-786, 1011) | **NON PARITÀ**: Topics manda tutto al classificatore (`engine.ts:99-101`), quindi un no-reply può essere detto `important` e avvisare, e un avviso critico dipende dal modello. Destinazione: il comando del classificatore della casella applica lo stesso filtro e la stessa eccezione critica; da fare nel passo 8 | nessuna ancora: lavoro del passo 8 |
| Avviso su WhatsApp | `alert` verso il canale del proprietario; in ombra solo un canale di prova | passo 8 |
| Preparare bozze | azione `draft` | `rules.test.ts` |
| Mail del cliente al thread del lavoro | azione `chat` | passo 6 |
| Archiviare il rumore, outreach, support desk | **Fuori** (vedi «Fuori» nella change) | non applicabile |
| Leggere la PEC | adattatore IMAP | passo 1 |

## Dove si chiama il seme

`seedMailwatchClasses` non è collegato al boot di proposito: seminare accende regole `alert` e, prima della settimana
in ombra, avviserebbe due volte con `mailwatch`. Sarà chiamato al passo 8, da `startMailRules` in
`server/mail/rules/wiring.ts`, una volta per casella dichiarata, nel momento in cui le regole passano al canale di prova.
