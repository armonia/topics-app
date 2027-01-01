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
  'plan.subscribe': 'Abbonati',
  'plan.installationId': 'Installazione',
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
  'auth.err.bad_access': 'La scelta indicata non è una di quelle possibili.',
  'auth.err.own_device': 'Questo è il dispositivo che stai usando: la scelta si fa da un altro.',
  'auth.err.device_has_scope': 'Questo dispositivo ha già permessi suoi, decisi quando l’hai collegato.',
  'auth.err.unknown_level': 'Quel livello di accesso non esiste.',
  'devices.connectedNow': 'connesso adesso',
  'devices.seen': 'visto {quando}',
  'devices.fromIp': 'da {ip}',
  'devices.revokedWhen': 'revocato {quando}',
  'devices.when.never': 'mai',
  'devices.when.now': 'adesso',
  'devices.when.min': '{n} min fa',
  'devices.when.hours': '{n} h fa',
  'devices.when.days': '{n} g fa',
};

export default IDENTITY_IT;
