# Posta in tempo reale: la PEC dentro Topics, l'arrivo senza attesa, la mail del cliente nel suo thread

Richiesta del proprietario (11/12): la posta in arrivo di Topics deve fare tutto quello che oggi fa `mailwatch`, con l'arrivo in tempo reale (IMAP IDLE, push di Gmail) e lo smistamento verso la chat o il thread giusto, e il cron va tolto.

## Da decidere
1. **Quali caselle dichiarare in Topics** (dati di persone vere, come in `posta-per-gli-agenti`): consigliato le cinque che `mailwatch` legge oggi, cioè le quattro Gmail e la PEC di Armonia, tutte in sola lettura, regole accese solo dopo la settimana in ombra (passo 8). Senza caselle dichiarate il codice gira solo nei test.

## Perché
- **Topics oggi non riceve niente.** La ricezione (`server/mail/inbox`, change `posta-per-gli-agenti`) è pronta ma ha zero caselle dichiarate e un solo adattatore, Gmail via CLI `gws`, letto a giro ogni 60 s (`server/mail/inbox/inbox.ts:21`).
- **L'avviso vero lo fa un cron esterno.** `~/.topics/agents/jarvis/bin/mailwatch.py` (2.507 righe) gira ogni 10 minuti: legge quattro caselle Gmail e, dall'11/12, la PEC via IMAP; classifica con un modello economico, avvisa su WhatsApp, prepara bozze, e manda le mail di un cliente con un lavoro in corso al thread Discord di quel lavoro (mappa `mail-clienti-lavori.json`; per la PEC `PEC_THREADS`). Una mail può aspettare fino a 10 minuti, e vive fuori da Topics: niente attese, niente stato visibile, niente garanzia «una volta sola».
- **Le regole di Topics non sanno raggiungere una chat.** Le azioni sono un'unione chiusa di tre: `alert`, `card`, `draft` (`server/mail/rules/types.ts:4-15`). Mandare la mail del cliente al thread del suo lavoro non è esprimibile.

## Come lo fanno gli altri
- **IMAP IDLE** (RFC 2177): il server avvisa sulla connessione aperta (`EXISTS`) e il client deve rientrare in IDLE prima di 29 minuti, perché il server può chiudere una sessione muta dopo 30. imapflow (MIT, già dipendenza di questo branch, 2.12.2) lo gestisce: `idle()`, evento `exists`, `maxIdleTime` per rinnovarlo, gira anche su Bun (README del pacchetto). Fonte: <https://www.rfc-editor.org/rfc/rfc2177>, <https://github.com/postalsys/imapflow>.
- **Gmail push**: `users.watch` su un topic Pub/Sub, sottoscrizione a scelta push (webhook pubblico) o **pull** (la apre il client, niente indirizzo pubblico); la notifica porta solo `historyId`, il resto si legge con `history.list`; il watch va rinnovato almeno ogni 7 giorni (Google consiglia ogni giorno); massimo un evento al secondo per utente; e «in rare situations, notifications might be delayed or dropped»: serve comunque una rilettura periodica. Fonte: <https://developers.google.com/workspace/gmail/api/guides/push>.
- **EmailEngine** (stesso autore di imapflow) fa IDLE più webhook per account e avverte che perdere lo stato di sincronizzazione genera webhook doppi: la notifica è un campanello, la verità resta il cursore. Licenza commerciale, quindi si prende il disegno, non il prodotto. Fonte: <https://github.com/postalsys/emailengine>.
- **Tutti**: la notifica non sostituisce il cursore, lo anticipa. È lo stesso principio già scritto in `posta-per-gli-agenti` («le notifiche del fornitore si perdono e scadono»).

## Cosa cambia

### Già in questo branch (passo 1)
`server/mail/inbox/imap-adapter.ts` più `scripts/mail-adapters/imap.ts`: `list` per qualunque cartella IMAP, sola lettura (`EXAMINE` e `BODY.PEEK`, nessun flag cambiato), cursore `<UIDVALIDITY>:<UID>` (esatto, senza orologio; UIDVALIDITY cambiata = `expired`, si rilegge la finestra), id = Message-ID così una cartella ricostruita non produce doppioni. Provato sulla PEC vera l'11/12: 12 buste in 14 giorni, cursore fermo alla seconda lettura, `UNSEEN 2` uguale prima e dopo.

### Verifica del mittente su una PEC
Una PEC non ha un `Authentication-Results` scritto dal proprio fornitore come Gmail: è una busta del gestore (`From: "Per conto di: <mittente>" <posta-certificata@<gestore>>`, `X-Trasporto: posta-certificata`) con dentro `postacert.eml`, `daticert.xml` e la firma S/MIME del gestore (`smime.p7s`). La posta ordinaria che arriva comunque è incartata come anomalia (`X-Trasporto: errore`).

- **Oggi (fatto):** con `TOPICS_IMAP_PEC_AUTHSERV` impostato l'adattatore scrive lui la riga `<authserv>; pec=pass header.from=<dominio>` solo per una busta `posta-certificata` con un «Per conto di» leggibile; ricevute e anomalie restano senza riga e col gestore come mittente. `senderVerified` accetta `pec=pass` come `dmarc=pass`, sempre sotto l'`authserv-id` della casella (`server/mail/waits/store.ts:97-115`). In una casella PEC un `Authentication-Results` arrivato con la mail non conta mai.
- **Buco da chiudere (passo 5):** i domini PEC sono **condivisi** (quelli dei grandi gestori): un criterio «dominio `pec.it`» abbinerebbe chiunque abbia una PEC da 5 euro. Su una casella PEC un criterio di attesa o di regola deve essere un **indirizzo intero**; il salvataggio rifiuta il solo dominio.
- **Più forte (passo 5):** verificare la firma S/MIME della busta contro l'elenco dei gestori pubblicato da AgID e confrontare `daticert.xml` (`<mittente>`) col «Per conto di». Si scarica la busta intera con `BODY.PEEK[]`, si verifica in memoria, non si conserva il corpo.

### Arrivo in tempo reale
- **Contratto: una quarta operazione `watch`.** Un processo lungo dell'adattatore che scrive una riga JSON `{"changed":true}` quando la casella cambia. Il nucleo, a ogni riga, anticipa il giro di quella casella (coalescente: al più un giro in volo e uno in coda). Il giro a 60 s resta come rete: una notifica persa costa al più 60 s, mai una mail.
- **IMAP:** `watch` su imapflow con IDLE in sola lettura (`EXAMINE`), `maxIdleTime` 25 minuti, riconnessione con attesa crescente; un server senza IDLE ricade sul polling di imapflow.
- **Gmail:** `watch` apre una sottoscrizione **pull** a Pub/Sub (niente webhook pubblico: il server sta su un Mac senza indirizzo raggiungibile), rinnova `users.watch` ogni giorno e trasforma ogni notifica in `changed`. Costo: dentro la quota gratuita di Pub/Sub (pochi KB al giorno). Richiede un topic con permesso di pubblicazione al service account di Gmail indicato nella guida, nel progetto Google Cloud già usato da `gws`.

### Smistamento verso la chat o il thread
Oggi un'azione di regola sa solo avvisare il proprietario, aprire una card o preparare una bozza. Per il thread del cliente mancano tre cose:
- **Un'azione `chat`** (`{ kind: "chat"; topic: string; brief?: string }`): sveglia la chat di un topic con la chiave durevole della rotta chat, come già fa la sveglia di un'attesa (`server/mail/waits/chat-wake.ts`), una volta per messaggio (`mail-rule-action:<id>`). Il testo è incorniciato come dato non fidato: casella, mittente, oggetto, data, id; mai il corpo. Il `brief` lo scrive il proprietario nella regola (è il brief di `client_work_brief` di `mailwatch`), mai il mittente. Non è un'azione di invio: l'agente risponde in chat, al cliente scrive solo una bozza, l'invio resta con conferma.
- **Il thread Discord come destinazione:** il topic si sceglie dal thread, attraverso la mappa stabile topic↔canale/thread del bridge (`server/services/bridge-topic-map.ts`, già usata da `server/lib/client-chat.ts`). La risposta del turno esce su Discord perché quel topic è il thread; il tag di Attilio lo mette il brief.
- **La tabella dei lavori dei clienti diventa regole:** ogni voce di `mail-clienti-lavori.json` (mittenti, oggetto, canale, `sviluppo_attivo`) diventa una regola con condizione mittente verificato più oggetto e azione `chat`; «sviluppo attivo» è l'interruttore della regola. Per la PEC (`PEC_THREADS`) lo stesso, su indirizzo intero.

### Portare dentro il resto di `mailwatch`
Le classi di importanza diventano regole col classificatore già previsto (P9 di `posta-per-gli-agenti`, `server/mail/rules/classify.ts`) e azione `alert`. Ciò che `mailwatch` fa e Topics non deve fare in questa change resta elencato in «Fuori» con la sua destinazione. Il cron si toglie solo quando ogni funzione dell'elenco di parità ha la sua prova.

## Passi in ordine, con stima
1. **Adattatore IMAP `list`** con PEC, test a contratto e prova sulla PEC vera. Fatto in questo branch; resta dichiarare la casella (mezz'ora, dopo il sì del punto «Da decidere»).
2. **`watch` nel contratto e giro anticipato nel nucleo** (`server/mail/inbox/inbox.ts`, `wiring.ts`): riga `changed`, coalescenza, processo rilanciato se muore, «ultimo campanello» visibile accanto a «ultima lettura». **3 h.**
3. **IMAP IDLE** in `scripts/mail-adapters/imap.ts` `watch`, test su una sessione registrata che emette `exists`, prova sulla PEC vera (latenza misurata da arrivo a riga in `mail_messages`). **3 h.**
4. **Gmail push via Pub/Sub pull**: topic, permesso, `users.watch` rinnovato ogni giorno, adattatore `watch`. **6 h.**
5. **PEC più solida**: rifiuto del solo dominio sulle caselle PEC, verifica S/MIME contro l'elenco AgID, confronto con `daticert.xml`. **4 h.**
6. **Azione `chat`** con destinazione topic o thread Discord, brief del proprietario, una volta sola; la tabella dei clienti diventa regole. **6 h.**
7. **Classi di `mailwatch` come regole** (`alert` più classificatore), elenco di parità funzione per funzione. **5 h.**
8. **Settimana in ombra, poi via il cron**: Topics e `mailwatch` girano insieme, si confrontano gli avvisi ogni giorno; zero mancanti per 7 giorni = si spegne il cron di `mailwatch` per le funzioni portate. **1 h di lavoro più 7 giorni di calendario.**

**Totale: circa 28 ore di lavoro più una settimana in ombra.**

## Rischi
- **Doppio avviso durante l'ombra:** Topics e `mailwatch` avvisano entrambi. Durante il passo 8 le regole di Topics hanno solo `alert` verso un canale di prova, non WhatsApp.
- **Connessioni lunghe:** cinque `watch` sempre aperti (quattro Pub/Sub, un IMAP) su un server che si riavvia. Il giro a 60 s resta, quindi un `watch` morto degrada a «come oggi», non a mail persa; si vede dall'«ultimo campanello».
- **Legalmail e le sessioni parallele:** `mailwatch` e Topics aprono la stessa casella; IMAP lo permette, ma un gestore può limitare le connessioni simultanee. Da misurare al passo 3.
- **PEC su dominio condiviso:** spiegato sopra; finché il passo 5 non c'è, sulle caselle PEC si scrivono solo criteri con indirizzo intero.
- **Turno su Discord da Topics:** che una chat svegliata da Topics risponda nel thread Discord dipende dal bridge; va provato al passo 6 su un thread di prova prima di collegare un cliente vero.
- **Pub/Sub**: è un servizio a pagamento con quota gratuita; il volume di quattro caselle resta molto sotto la quota.

## Fuori
- Ciò che `mailwatch` fa scrivendo nella casella: archiviare il rumore (modifica la casella; Topics resta in sola lettura), le risposte standard alle candidature, l'outreach Zeno, il support desk. Restano in `mailwatch` o nei loro agenti finché una change propria non li porta; il cron di `mailwatch` quindi non sparisce del tutto al passo 8, si riduce a queste funzioni.
- Invii automatici di qualunque tipo.
- Exchange e Graph.

## Deciso da me
- Notifica = campanello, cursore = verità: niente stato nuovo nel DB per le notifiche.
- Gmail via Pub/Sub **pull** e non via IMAP IDLE con password per app: niente segreti nuovi per casella, si riusa l'OAuth di `gws`, e Gmail resta sull'adattatore che conosce thread ed etichette.
- La PEC usa `pec=pass` scritto dall'adattatore sotto l'`authserv-id` della casella, invece di un secondo percorso di verifica: le attese e le regole restano con un solo controllo del mittente.
