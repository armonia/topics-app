/**
 * The words of the user menu and the account it opens on.
 * No code of the entry reads them, so they travel with whoever does: `i18n-user-menu-words.ts`.
 */
import type { Dict } from './i18n-types';

const USER_MENU_IT: Dict = {
  // THE PANELS the three chips open. The chip gives the short answer, the
  // panel shows it in full and carries the actions: these are the only texts
  // that can afford a whole sentence, because in there the space exists.
  // One word: with the count in its tail the row holds one line at the
  // menu's 288px floor, where «Dispositivi autorizzati» wrapped to two.
  // The devices level with no paired device: the computer is the row above it.
  'statusBar.me.thisComputer': 'Questo computer',
  'statusBar.friends.pendingCount': '{n} da accettare',
  'statusBar.friends.pending': '{n} in attesa di una tua risposta',
  'statusBar.me.thisDevice': 'Questo dispositivo',
  // The account: attaching a remote identity to the person already here.
  'account.notLinked': 'Non collegato',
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
  'system.rowProblems': '{n} da sistemare',
  'userBar.usage': 'Consumi',
  'userBar.week': '{pct}% della settimana',
  'userBar.weekShort': 'non basta fino al rinnovo',
  'userBar.people': 'Amici e organizzazioni',
  'userBar.here': '{n} qui adesso',
  'userBar.help': 'Aiuto e versione',
  'userBar.updateReady': 'Aggiornamento pronto',
};

export default USER_MENU_IT;
