# Elenco di parità: mailwatch contro Topics (passo 7)

**Stato: parziale.** Il sorgente di `mailwatch.py` (2.507 righe) non è leggibile dalla macchina dove gira questo
passo (nessun `bin/` dell'agente). Le righe sotto vengono dalle note operative dell'agente e dalla change; ogni riga
segnata **da riscontrare** va chiusa sul sorgente prima del passo 8. Nessuna riga resta senza prova o destinazione.

Classi in inglese nel codice: importante = `important`, conferma = `confirmation`, risorsa = `resource`,
offerta = `offer`, candidatura = `application`.

| Funzione di mailwatch | In Topics | Prova |
|---|---|---|
| Classificare con un modello economico | `classify.ts` (comando della casella, mai il corpo) | `rules.test.ts` «commandClassifier» |
| Classe importante → avviso al proprietario | regola `alert`, `seedMailwatchClasses` | `mailwatch-classes.test.ts` (un avviso per mail) |
| Classe conferma → chiude i promemoria, non avvisa | **Fuori** dal seme `alert`: chiudere un promemoria è una scrittura di stato di `mailwatch`; da riscontrare sul sorgente se serve una regola propria | `mailwatch-classes.test.ts` (nessun avviso per `confirmation`) |
| Classe risorsa → link nel canale Discord delle risorse | **Fuori**: non è un avviso al proprietario; serve l'azione `chat` (passo 6) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe offerta → risposta ai fornitori e canale offerte | **Fuori**: scrive una risposta (Topics resta in sola lettura) | `mailwatch-classes.test.ts` (nessun avviso) |
| Classe candidatura → risposta standard | **Fuori**: come sopra | `mailwatch-classes.test.ts` (nessun avviso) |
| Avviso una volta sola per mail | chiave `mail-rule-action:<id>` | `mailwatch-classes.test.ts` (due giri, un avviso) |
| Mail senza classe riconosciuta | il classificatore dà `null`, nessun avviso | `mailwatch-classes.test.ts` «fuori elenco» |
| Registrazione (conferma di un'iscrizione già fatta) | **da riscontrare**, non portata: serve leggere `registrazioni.jsonl` | nessuna |
| «Sospetta» (mail su thread del proprietario segnalata a torto) | **da riscontrare**, non portata | nessuna |
| `agire=false` (solo informative, archiviate dopo l'avviso) | **Fuori**: l'archiviazione scrive nella casella | non applicabile |
| Prefiltro prima del modello | **da riscontrare**: oggi ogni mail va al classificatore | nessuna |
| Avviso su WhatsApp | `alert` verso il canale del proprietario; in ombra solo un canale di prova | passo 8 |
| Preparare bozze | azione `draft` | `rules.test.ts` |
| Mail del cliente al thread del lavoro | azione `chat` | passo 6 |
| Archiviare il rumore, outreach, support desk | **Fuori** (vedi «Fuori» nella change) | non applicabile |
| Leggere la PEC | adattatore IMAP | passo 1 |

## Dove si chiama il seme

`seedMailwatchClasses` non è collegato al boot di proposito: seminare accende regole `alert` e, prima della settimana
in ombra, avviserebbe due volte con `mailwatch`. Sarà chiamato al passo 8, da `startMailRules` in
`server/mail/rules/wiring.ts`, una volta per casella dichiarata, nel momento in cui le regole passano al canale di prova.
