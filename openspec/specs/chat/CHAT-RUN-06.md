### Requirement: CHAT-RUN-06 — Un comando che chiede i permessi di amministratore si conferma da Topics, e nessuna password resta da nessuna parte

Vale per il server Rust senza Bun. Il canale esiste solo per un Esegui fatto
con un clic della persona (mai con credenziali di agente), su un comando che la
risposta contiene **carattere per carattere** in un blocco shell chiuso, e solo
nella **finestra che ha premuto Esegui**: con Esegui manda una sua chiave, e
solo le richieste con quella chiave vedono la domanda e possono rispondere. Le
altre finestre vedono che l'esecuzione aspetta, senza campo.

#### Linux: la password nel blocco

Quando un `sudo` dell'esecuzione chiede la password, fra l'intestazione e
l'output SHALL comparire: lucchetto, «Il comando chiede la password di
<utente> su <computer>», la riga di quel `sudo` (troncata, intera al passaggio
o al tocco), il campo mascherato con «Conferma» e «Annulla». L'intestazione
SHALL dire «Aspetta la password» e il tempo continuare. Invio conferma, Esc
annulla. Il fuoco va nel campo solo se nessun campo né terminale lo ha, senza
scorrere. Il campo si svuota appena spedito; a password sbagliata compare
«Password sbagliata, riprova» in uno spazio già riservato. «Annulla», o due
minuti senza risposta, fermano il comando con «Annullato: password non
inserita». La colonna mostra il segno di una domanda in attesa.

La password passa da `SUDO_ASKPASS` all'helper `topics-askpass`, installato una
volta (`sudo sh scripts/install-askpass.sh <binario>`) come file di root
`setgid` a un gruppo suo. Chi può riceverla lo dice il kernel: il gruppo del
processo sul socket (`SO_PEERCRED`), un padre `sudo` che gira come root e
discende da quell'esecuzione. L'helper scrive solo nella pipe anonima di
`sudo` e rifiuta se un altro processo dell'utente la tiene. Senza helper
installato non c'è campo, e sotto l'esecuzione fallita SHALL comparire «usa
Apri nel terminale».

La password non SHALL finire in database, log, output, messaggi, argomenti,
ambiente o notifiche. La risposta
(`POST /api/sessions/:key/command-runs/:runId/password`) è rifiutata a un
ospite e a un agente; da un altro dispositivo chiede connessione cifrata. Con
una chiave della persona registrata la risposta SHALL portare la sua firma
(Touch ID o passkey), anche dal computer del server; senza chiave basta il
clic, come per le altre impostazioni proprie (`isPersonForOwnSetting`).

#### Mac: conferma di macOS

Con il servizio di `services/admin-mac` installato, un comando che nomina `sudo`
SHALL aspettare «la tua conferma sul Mac»: una finestra mostra il comando
esatto, chiede Touch ID (o la password nella finestra di macOS) e il servizio,
come root, esegue quel comando intero, una volta sola. Topics non chiede, non
riceve e non trasporta la password. Rifiutata: «Annullato».

- Con una chiave della persona registrata l'Esegui stesso
  (`POST /api/sessions/:key/command-runs`) di un comando che nomina `sudo` SHALL
  portare la sua firma, come la risposta al campo di Linux: senza, è rifiutato
  con 403 `person_only` prima di avviare qualcosa e nessuna finestra si apre.
  L'app chiede la firma e ripete la richiesta. Senza chiave basta il clic.
- Il comando gira con `HOME` della persona seduta al Mac, presa dal suo uid e
  mai dalla richiesta: `~` è la sua cartella, non quella di root.

- Il servizio SHALL ascoltare solo il server Topics: si collega il server
  stesso, e il servizio ne controlla la firma del codice (il requisito scritto
  da `install.sh`, con hardened runtime). Ogni altro processo è scartato senza
  risposta e senza finestra. La finestra la apre solo il servizio, da root.
- La finestra è la barriera, e SHALL mostrare prima il comando, poi la
  cartella. Comando e cartella sono solo ASCII stampabile (più l'a capo nel
  comando): niente tabulazioni, accenti o altri alfabeti. Il testo intero sta in
  20 righe da 30 caratteri, con le parole che vanno a capo intere e `M W m w @
  %` che valgono due. Il resto è rifiutato con una riga che dice di aprirlo nel
  terminale.
- Quanto la finestra di macOS mostra davvero non è misurato. Un testo oltre le
  8 righe, che di sicuro si vedono, SHALL aprire la finestra con l'avviso,
  sopra il comando, di leggerlo tutto in Topics prima di confermare; l'avviso
  conta nelle 20 righe.
- L'esecuzione finisce quando finisce la shell del comando, e tutto ciò che è
  stato scritto fino a quel momento SHALL arrivare al blocco, anche a un lettore
  lento. Un programma lasciato in sottofondo non tiene occupato il servizio e
  non viene ucciso, ma l'uscita del comando si chiude: se ci scrive ancora,
  quella scrittura fallisce e di norma lo termina. Per lasciarlo lavorare si
  manda altrove ciò che scrive: `programma >file 2>&1 &`. Il comando riceve solo i suoi tre
  canali (ingresso vuoto, uscita, errori), nessun altro del servizio.
- Chi è accettato ha 5 secondi per mandare la richiesta intera, poi è chiuso.
- Stop, o un riavvio del server, chiude la chiamata: il servizio uccide il
  comando, o chiude subito la finestra se la domanda è ancora sullo schermo, e
  passa alla richiesta dopo.

#### Mac: conferma dal telefono con la passkey

La strada del telefono è SPENTA di default. La accende solo il proprietario del
Mac con un file di root, `person-phone-run` nella cartella dell'ancora
(`/Library/Application Support/Topics/`), il cui testo, spazi attorno a parte, è
esattamente `on`. Vale solo se il file e la cartella passano il controllo di
`person-protection` (PERSON-SIG-14): di root, file e cartella veri, non
scrivibili da gruppo o altri, niente collegamenti. Lo leggono il servizio e il
server; nessuna rotta, impostazione o variabile d'ambiente lo scrive o lo
sostituisce.

```bash
sudo sh -c 'd="/Library/Application Support/Topics"; mkdir -p "$d" && chown root:wheel "$d" && chmod 755 "$d" && echo on > "$d/person-phone-run" && chmod 644 "$d/person-phone-run"'   # accende
sudo rm "/Library/Application Support/Topics/person-phone-run"   # spegne
```

Accesa, un Esegui che arriva da un altro computer (una connessione non di
questa macchina, o la porta del tunnel: nessuna intestazione lo decide) da
un'app che sa firmare con una passkey (la PWA; non la app desktop), da
un'origine su cui è registrata una passkey, non apre nessuna finestra. Il blocco
SHALL mostrare il comando intero, la cartella, «Conferma con Face ID» (altrove
«Conferma con la passkey») e «Annulla», con l'intestazione «Aspetta la tua
conferma». Solo nella finestra che ha premuto Esegui. Negli altri casi, spenta
compresa, resta la finestra del Mac.

- L'origine (schema, host e porta) SHALL essere scritta nel file di root alla
  registrazione, coperta dall'impronta che la persona approva, e confrontata per
  intero dal servizio e dal server. Una firma con `crossOrigin` è rifiutata. Una
  passkey registrata prima, senza origine, non conferma comandi: va registrata
  di nuovo.
- La scadenza si misura su un orologio monotono.
- Anche l'Esegui dal telefono SHALL portare una firma della persona (la
  passkey del telefono) su quella richiesta: senza, è un 403 `person_only`,
  non parte niente e il servizio non è chiamato. La porta del tunnel ascolta
  pure su questo computer, dove un programma può scriversi un dispositivo e
  chiamarla. Vale solo una firma vera: né la chiave mancante né
  `person-protection` a `off` la sostituiscono. L'app chiede la firma e ripete
  l'Esegui: dal telefono Face ID compare due volte, per l'Esegui e per il
  comando mostrato.
- La firma copre `topics-admin-run`, la versione, un numero scelto dal servizio
  per quella sola richiesta, la cartella e il comando al carattere. Vale 60
  secondi e una volta.
- La verifica SHALL farla il servizio del Mac, con le passkey che legge dal
  file di root `person-passkeys`: firma, origine, presenza e verifica della
  persona. Il server la controlla anche lui, per rispondere subito.
- Ogni conferma non accettata (comando o cartella diversi di un carattere,
  un'altra passkey, senza verifica della persona, scaduta, già usata, un'altra
  finestra, un agente, un ospite) è un 403 e non parte niente.
- Il testo segue le regole della finestra: ciò che la finestra non mostrerebbe
  è rifiutato con la riga che rimanda al Terminale.
- Scaduta o annullata, il blocco lo dice e non parte niente.

#### Limiti dichiarati

Il foglio di Face ID non mostra il comando: lo mostra la pagina, che il telefono
riceve dal server, e i file di quella pagina li può riscrivere ogni programma
dell'utente. Con la strada del telefono accesa, un programma così può mostrare
un comando e farne firmare un altro: è il prezzo della scelta, e per questo si
accende solo da root. Spenta, non c'è. Un server solo ingannato da richieste
false non fa girare niente, perché senza la firma il servizio non esegue. Mentre
aspetta il telefono il servizio non serve altre richieste.

Il codice che la persona esegue con quel clic (uno script chiamato dal comando)
può chiamare `sudo` lui: il campo mostra la riga di quel `sudo`. Sul Mac il
controllo è sul programma del server: un processo dello stesso utente che ne
avvii una seconda copia, o che si presenti al server come la sua interfaccia,
può far comparire la finestra, non confermarla. `ssh`, `gpg` e le cartelle protette da macOS restano fuori.

#### Scenario: sbagliata, poi giusta
- **GIVEN** un blocco `sudo …` di una risposta, con l'helper installato
- **WHEN** la persona preme Esegui, conferma, inserisce una password sbagliata e poi quella giusta
- **THEN** il campo chiede di riprovare e l'esecuzione finisce con `exit 0`
- **AND** la password non è in database, log, output, argomenti né ambiente

#### Scenario: annulla
- **WHEN** la persona preme Esc nel campo
- **THEN** l'esito è «Annullato: password non inserita» e ciò che seguiva il `sudo` non gira

#### Scenario: un ospite, o un'altra finestra
- **GIVEN** un'esecuzione che aspetta
- **THEN** un ospite è rifiutato con 403 e un'altra finestra non ha il campo

#### Scenario: un comando lungo
- **GIVEN** il servizio del Mac installato
- **WHEN** il testo della finestra supera le 8 righe
- **THEN** prima del comando la finestra dice di leggerlo tutto in Topics

#### Scenario: un programma lasciato in sottofondo
- **WHEN** un comando con `sudo` lascia un processo vivo e finisce
- **THEN** il blocco ha il suo codice d'uscita e il comando dopo riceve risposta

#### Scenario: dal telefono
- **GIVEN** la strada del telefono accesa, una passkey registrata e un blocco `sudo …`, dalla PWA fuori casa
- **WHEN** la persona preme Esegui, firma la richiesta e conferma il comando con Face ID
- **THEN** il comando mostrato gira sul Mac senza finestre

#### Scenario: telefono spento, o un'altra porta
- **GIVEN** nessun `person-phone-run` valido, oppure una pagina sullo stesso host ma su un'altra porta
- **WHEN** arriva un Esegui o una conferma dal telefono
- **THEN** senza interruttore si apre la finestra del Mac, e la firma dall'altra porta è un 403

Prove: `server-rs/tests/askpass.rs`, `server-rs/tests/admin_mac.rs`,
`server-rs/tests/admin_mac_service.rs` (CI; serve `swiftc`),
`scripts/e2e-command-password.ts` (a mano, Linux, `sudo` vero) e
`scripts/e2e-command-confirm.ts` (a mano, serve `swiftc`).
