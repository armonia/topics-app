/**
 * client/src/lib/i18n-identity-it.ts - people, pairing, account, plan and devices,
 * Italian, the mirror of `i18n-identity-en.ts`. It also carries the agent runtime,
 * MCP, profile and Discord sections that sit between them in Settings.
 *
 * A fragment spread into `i18n-it.ts`, so the catalogue stays under its size
 * ceiling and `t()` sees the same keys as before.
 */
import type { Dict } from './i18n-types';

const IDENTITY_IT: Dict = {
  // PAIRING: the first screen seen by whoever opens Topics from a phone.
  //
  // The title INVITES, it does not turn away. It used to say the device was not
  // authorised even on first access, so the screen that authorises you read as an
  // error instead of a step. "Revoked" and "expired" stay refusals, because there
  // they really are.
  'pair.title.new': 'Autorizza questo dispositivo',
  'pair.title.revoked': 'Accesso revocato',
  'pair.title.expired': 'Sessione scaduta',
  'pair.blurb.new': 'Sul computer dove Topics è già aperto comparirà una richiesta: confermala e questo dispositivo entra.',
  'pair.blurb.revoked': 'Questo dispositivo è stato rimosso da Topics. Puoi chiedere di nuovo accesso.',
  'pair.unreachable': 'Non riesco a contattare Topics. Il computer è acceso?',
  'pair.retrying': 'Riprovo da solo fra qualche secondo.',
  'pair.state.connected': 'Collegato al computer',
  'pair.state.retrying': 'Nessuna risposta, riprovo',
  'pair.denied': 'Richiesta rifiutata dal computer.',
  'pair.retry': 'Chiedi di nuovo',
  'pair.codeHint': 'Sul computer comparirà una richiesta con questo codice.',
  // The account: attaching a remote identity to the person already here.
  'account.notLinked': 'Nessun account collegato',
  'account.emailLabel': 'Email',
  'account.emailPlaceholder': 'La tua email',
  'account.codeLabel': 'Codice ricevuto per email',
  'account.codePlaceholder': 'Codice a 6 cifre',
  'account.codeSent': 'Abbiamo mandato un codice a {email}. Incollalo qui.',
  'account.confirm': 'Conferma',
  'account.cancel': 'Annulla',
  'account.unlink': 'Scollega',
  'account.unlinkConfirm': 'Scollegare l’account? Questa macchina continua a funzionare esattamente com’è: si perde solo la raggiungibilità da fuori rete.',
  'account.offline': 'Il servizio degli account non risponde adesso. Il collegamento resta valido e nulla, qui, cambia.',
  // The agent runtime: with which MECHANICS an agent runs, which is a different
  // question from WHO answers. The number is in the copy because it is the whole
  // reason for the choice, and it is measured, not guessed.
  'runtime.label': 'Motore degli agenti',
  'runtime.hint': 'Vale dal prossimo avvio del server.',
  'runtime.topicsDefault': 'Topics (predefinito)',
  'runtime.topics': 'Topics (nativo, solo Claude)',
  'runtime.cli': 'CLI (un processo per sessione)',
  'runtime.jcode': 'jcode (demone condiviso)',
  'runtime.blurb': 'Topics esegue nativamente gli agenti Claude nel server, usando le credenziali di un login Claude già presente. Collegare una chiave API per le chat non configura questo login. Per i task GPT serve il runtime Codex; scegliere Topics non lo sostituisce.',
  'runtime.missing': 'Scelto, ma non ancora fra i provider: serve un riavvio del server, e l’eseguibile jcode dev’essere nel PATH.',
  'runtime.defaultUnavailable': 'Il runtime nativo Claude non è disponibile su questo server. Verifica il login Claude e riavvia il server dopo la configurazione. Gli agenti usano il runtime CLI quando disponibile.',

  // ── The MCP fleet: what is mounted right now, and why the rest is not.
  'mcp.title': 'Server MCP',
  'mcp.blurb': "Gli strumenti che gli agenti trovano già pronti, presi dalla configurazione globale. Qui c'è quello che risponde adesso, e il motivo di ciò che manca.",
  'mcp.source': 'Letti da {path}',
  'mcp.recheck': 'Ricontrolla',
  'mcp.rechecking': 'Controllo…',
  'mcp.loading': 'Lettura della flotta…',
  'mcp.mounting': 'Connessione ai server in corso…',
  'mcp.off': 'Client MCP nativo spento (TOPICS_NATIVE_MCP=0): gli agenti nativi non hanno nessuno strumento MCP.',
  'mcp.empty': 'Nessun server MCP configurato: gli agenti nativi hanno i soli strumenti di Topics.',
  'mcp.error': 'Non è stato possibile leggere la flotta MCP.',
  'mcp.state.ready': 'montato',
  'mcp.state.failed': 'non risponde',
  'mcp.state.excluded': 'escluso',
  'mcp.state.needs-auth': 'accesso richiesto',
  'mcp.tools.one': '1 strumento',
  'mcp.tools.many': '{n} strumenti',
  'mcp.tools.none': 'nessuno strumento',
  'mcp.skills.one': '1 skill',
  'mcp.skills.many': '{n} skill',
  'mcp.showTools': 'Mostra gli strumenti',
  'mcp.hideTools': 'Nascondi gli strumenti',
  'mcp.connect': 'Connetti',
  'mcp.connectWaiting': 'Attesa accesso…',
  'account.err.generic': 'Non è riuscito. Riprova.',
  'account.err.not_configured': 'Su questa installazione non c’è nessun servizio degli account.',
  'account.err.service_unreachable': 'Il servizio non risponde. Riprova più tardi: qui non cambia niente.',
  'account.err.service_refused': 'Il servizio ha rifiutato la richiesta.',
  'account.err.rate_limited': 'Troppi tentativi. Aspetta qualche minuto.',
  'account.err.bad_response': 'Il servizio ha risposto qualcosa che non sappiamo leggere.',
  'account.err.invalid_email': 'Questo non sembra un indirizzo email.',
  'account.err.bad_code': 'Codice sbagliato o scaduto.',
  'account.err.no_person': 'Non c’è una persona a cui intestare l’account su questa installazione.',
  'account.err.already_linked_other': 'Questa persona ha già un altro account. Scollegalo prima.',
  'account.err.belongs_to_other_person': 'Quell’indirizzo è già di un’altra persona della rubrica di questa macchina. Sistema quella scheda in Persone, poi riprova.',
  'account.err.person_revoked': 'Quell’indirizzo appartiene a una persona che è stata rimossa da qui.',
  'account.err.unavailable': 'Gli account non sono disponibili su questo database.',
  // The plan: what this installation can do, and how it changes.
  //
  // Free is not a lack: the paid line is ORG-08, i.e. everything local and
  // everything on your own network is free, forever and without an account. So
  // these sentences say what you have, not what you are missing.
  'plan.blurb': 'Sulla tua macchina e dalla tua rete di casa funziona tutto, per sempre e senza account. Si paga l’essere raggiunti da un’ALTRA rete, e i posti per chi lavora con te.',
  'plan.current.free': 'Piano gratuito · 1 posto',
  'plan.current.team': 'Piano team · {posti} posti',
  'plan.remote.on': 'Questa installazione può essere raggiunta da fuori dalla tua rete.',
  'plan.remote.off': 'Raggiungibile dalla tua macchina e dalla tua rete di casa. Da fuori, no.',
  'plan.expiresIn': 'La licenza scade fra {giorni} giorni.',
  'plan.expiredSince': 'La licenza è scaduta da {giorni} giorni. Tutto il locale continua a funzionare.',
  'plan.seatsLabel': 'Posti',
  'plan.subscribe': 'Abbonati',
  'plan.tokenHint': 'Hai ricevuto una licenza? Incollala qui.',
  'plan.tokenLabel': 'Gettone di licenza',
  'plan.tokenPlaceholder': 'Incolla il gettone',
  'plan.install': 'Installa',
  'plan.installationId': 'Installazione',
  'plan.copyId': 'Copia l’identificativo',
  'plan.remove': 'Togli la licenza',
  'plan.removeConfirm': 'Togliere la licenza da questa macchina? Serve a spostarla su un’altra. Si torna al piano gratuito: il lavoro locale non cambia, si perde la raggiungibilità da fuori rete.',
  'plan.footnote': 'La licenza si controlla qui, senza chiamare nessuno: funziona anche senza rete. Toglierla è il modo di spostarla su un’altra macchina.',
  // The seven reasons stay SEVEN up to here. `valid` and `no_token` are never shown
  // (the two normal cases) but the key exists: `chiaveMotivo` builds it for all of
  // them, and a missing one would print the bare key in the middle of the page.
  'plan.reason.valid': 'Licenza valida.',
  'plan.reason.no_token': 'Nessuna licenza installata.',
  'plan.reason.no_verification_key': 'Questa versione dell’app non ha con cosa verificare una licenza, quindi nessun gettone può funzionare qui. Non è un tuo errore: scrivici.',
  'plan.reason.malformed': 'Questo gettone non ha la forma di una licenza. Controlla di averlo copiato per intero.',
  'plan.reason.bad_signature': 'La firma di questo gettone non torna. Non l’abbiamo emesso noi, oppure si è rovinato nella copia.',
  'plan.reason.other_installation': 'Questa licenza è per un’altra installazione. Serve un gettone intestato a questa macchina: l’identificativo è qui sotto.',
  'plan.reason.expired': 'Questa licenza è scaduta. Il lavoro locale continua a funzionare esattamente com’è.',
  'plan.checkoutErr.generic': 'Non è riuscito. Riprova.',
  'plan.checkoutErr.not_configured': 'Su questa installazione il pagamento non è configurato.',
  'plan.checkoutErr.no_installation': 'Non sappiamo per quale installazione stiamo comprando.',
  'plan.checkoutErr.bad_seats': 'Quel numero di posti non va bene.',
  'plan.checkoutErr.person_only': 'Serve la tua firma: abbonati dall’app Topics sul Mac e conferma quando te lo chiede, oppure dal telefono con la passkey.',
  'plan.checkoutErr.upstream_error': 'Il servizio di pagamento ha risposto male. Riprova fra poco.',
  'plan.checkoutErr.unreachable': 'Non si riesce a parlare col servizio di pagamento. Qui non cambia niente.',
  // The refusals of `/api/auth/**` (`shared/auth-codes.ts`).
  //
  // The server sends a CODE and the interface writes the sentence here. It used to
  // send Italian prose, which `ShareControl` printed verbatim under an English
  // title. `client/src/lib/authErrors.test.ts` goes red when a code arrives without
  // its sentence in BOTH languages.
  'auth.err.generic': 'Non è riuscito. Riprova.',
  'auth.err.host_not_allowed':
    "Questo indirizzo non è ammesso. Apri Topics con il nome di rete del Mac (per esempio topics.local) o con il suo indirizzo IP, non con un nome inventato dal browser.",
  'auth.err.db_unavailable': 'Questa installazione non ha ancora le tabelle che servono a questo gesto.',
  'auth.err.unknown_device': 'Quel dispositivo non esiste più, o è stato revocato.',
  'auth.err.device_not_guest': 'Quel dispositivo vede già tutto: è tuo, non di un ospite.',
  'auth.err.unknown_person': 'Quella persona non esiste.',
  'auth.err.person_revoked': 'Quella persona è stata rimossa da qui.',
  'auth.err.person_is_owner': 'Quella persona vede già tutto: è una proprietaria, non un’ospite.',
  'auth.err.person_removed': 'L’hai tolta da ogni gruppo. Rimettila in un gruppo per poter condividere con lei.',
  'auth.err.unknown_org': 'Quel gruppo non esiste.',
  'auth.err.org_revoked': 'Quel gruppo è stato cancellato.',
  'auth.err.not_org_admin': 'Non amministri questo gruppo.',
  'auth.err.not_org_owner': 'Serve un proprietario del gruppo per dare o togliere quel ruolo, o per cancellare il gruppo.',
  'auth.err.not_server_owner': 'I dati di un’altra persona li cambia solo il proprietario del server.',
  'auth.err.installation_org_undeletable': 'Il gruppo di questa installazione non si cancella.',
  'auth.err.cannot_remove_self': 'Non puoi togliere te stesso dal tuo gruppo.',
  'auth.err.not_a_member': 'Quella persona non è un membro di questo gruppo.',
  'auth.err.last_owner': 'Serve almeno un proprietario del gruppo.',
  'auth.err.no_person_for_org': 'Non c’è una persona a cui intestare il gruppo.',
  'auth.err.still_a_member': 'Toglila prima dai suoi gruppi: cancellarla adesso le leverebbe in silenzio ciò che a quei gruppi era stato condiviso.',
  'auth.err.still_has_devices': 'Ha ancora un dispositivo collegato. Revoca quel dispositivo, poi cancellala.',
  'auth.err.plan_required': 'Questo gesto ha bisogno di un piano a pagamento.',
  'auth.err.no_seats_left': 'Non ci sono più posti nel piano.',
  'auth.err.public_sharing_off': 'La condivisione fuori rete è spenta su questa installazione.',
  'auth.err.pairing_expired': 'La richiesta è scaduta. Riprova dal dispositivo.',
  'auth.err.pairing_already_approved': 'Questa richiesta è già approvata. Per annullarla, revoca il dispositivo.',
  'auth.err.too_many_requests': 'Troppe richieste da questo dispositivo. Aspetta un momento.',
  'auth.err.machine_pairing_requires_local_session': 'Un server che prende questo nodo si approva solo da questo computer.',
  'auth.err.name_required': 'Serve un nome.',
  'auth.err.person_required': 'Serve una persona.',
  'auth.err.unknown_role': 'Quel ruolo non esiste.',
  'auth.err.unknown_resource_type': 'Non si può condividere una cosa di quel tipo.',
  'auth.err.unknown_subject_kind': 'Non si può condividere con un destinatario di quel tipo.',
  'auth.err.resource_id_required': 'Manca la cosa da condividere.',
  'auth.err.unknown_resource': 'Quello che vuoi condividere non esiste più.',
  'auth.err.subject_required': 'Manca il destinatario.',
  'auth.err.bad_person_id': 'La persona indicata non ha una forma valida.',
  'auth.err.unknown_level': 'Quel livello di accesso non esiste.',
  // The authorised DEVICES. Moved to the dictionary together with the account and
  // group area: before, it was written inline in Italian only, next to English
  // panels, and both showed in the same window.
  'devices.hubSpend': '{eur} € su {cap} € questo mese', 'devices.nodeSlots': '{n} posti',
  'devices.hubActionFailed': 'Non riuscito: {why}',
  'devices.nodeOnline': 'in linea',
  'devices.nodeSeen': 'ultimo battito {when}',
  'devices.youAreHere': 'stai qui',
  'devices.ofPerson': 'di {nome}',
  'devices.loadFailed': 'Non riesco a leggere l’elenco dei dispositivi.',
  'devices.retry': 'Riprova',
  'devices.connectedNow': 'connesso adesso',
  'devices.seen': 'visto {quando}',
  'devices.fromIp': 'da {ip}',
  'devices.revokedWhen': 'revocato {quando}',
  'devices.when.never': 'mai',
  'devices.when.now': 'adesso',
  'devices.when.min': '{n} min fa',
  'devices.when.hours': '{n} h fa',
  'devices.when.days': '{n} g fa',
  'devices.rename': 'Rinomina',
  'devices.newNameFor': 'Nuovo nome per {nome}',
  'devices.guest': 'ospite',
  'devices.guestTitle': 'Vede solo ciò che gli è stato condiviso, al livello scelto per ogni scheda',
  'devices.whose': 'Di chi è?',
  'devices.you': '(tu)',
  'devices.cancelLabel': 'Annulla',
  'devices.revokeName': 'Revoca {nome}',
  'devices.revokeTitle': 'Revoca l’accesso a questo dispositivo',
};

export default IDENTITY_IT;
