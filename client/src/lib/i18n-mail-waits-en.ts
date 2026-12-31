/**
 * client/src/lib/i18n-mail-waits-en.ts - the strings of the waits for a mail (card drawer, chat, list of open
 * waits) in English, the mirror of `i18n-mail-waits-it.ts`. A leaf: it imports only its type.
 */
import type { Dict } from './i18n-types';

const MAIL_WAITS_EN: Dict = {
  'mailWait.text': 'Waiting for a mail from {from} on {mailbox}, since {since}, expires {expires}',
  'mailWait.subject': 'subject containing «{subject}»',
  'mailWait.short': 'Waiting for a mail from {from}',
  'mailWait.shortExpired': 'Was waiting for a mail from {from}',
  'mailWait.until': 'expires {expires}',
  'mailWait.expiredOn': 'expired {expires}',
  'mailWait.cancel': 'Cancel',
  'mailWait.cancelAria': 'Cancel the wait for the mail from {from}',
  'mailWait.cancelFailed': 'Could not cancel the wait. Try again.',
  'mailWait.noMailbox': 'No mailbox: «{mailbox}» is no longer declared or readable, the mail cannot arrive.',
  'mailWait.lastReadFailed': 'Last read of the mailbox failed ({n}): {error}',
  'mailWait.expired': 'Expired on {expires}: the mail did not arrive.',
  'mailWait.expiredText': 'Was waiting for a mail from {from} on {mailbox}, since {since}',
  'mailWait.owner.card': 'Card',
  'mailWait.owner.chat': 'Chat',
  'mailWait.list.title': 'Waits for a mail',
  'mailWait.list.count': '{n} open',
};

export default MAIL_WAITS_EN;
