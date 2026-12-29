/**
 * client/src/lib/i18n-mail-waits-it.ts - the strings of the waits for a mail (card drawer, chat, list of open
 * waits) in Italian, the mirror of `i18n-mail-waits-en.ts`. A leaf: it imports only its type.
 */
import type { Dict } from './i18n-types';

const MAIL_WAITS_IT: Dict = {
  'mailWait.text': 'Aspetta una mail da {from} su {mailbox}, da {since}, scade {expires}',
  'mailWait.subject': 'oggetto con «{subject}»',
  'mailWait.short': 'Aspetta una mail da {from}',
  'mailWait.shortExpired': 'Aspettava una mail da {from}',
  'mailWait.until': 'scade {expires}',
  'mailWait.expiredOn': 'scaduta {expires}',
  'mailWait.cancel': 'Annulla',
  'mailWait.cancelAria': 'Annulla l’attesa della mail da {from}',
  'mailWait.cancelFailed': 'Non sono riuscito ad annullare l’attesa. Riprova.',
  'mailWait.noMailbox': 'Nessuna casella: «{mailbox}» non è più dichiarata o leggibile, la mail non può arrivare.',
  'mailWait.lastReadFailed': 'Ultima lettura della casella fallita ({n}): {error}',
  'mailWait.expired': 'Scaduta il {expires}: la mail non è arrivata.',
  'mailWait.expiredText': 'Aspettava una mail da {from} su {mailbox}, da {since}',
  'mailWait.owner.card': 'Card',
  'mailWait.owner.chat': 'Chat',
  'mailWait.list.title': 'Attese di una mail',
  'mailWait.list.count': '{n} aperte',
};

export default MAIL_WAITS_IT;
