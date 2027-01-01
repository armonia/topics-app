/**
 * The words of the user menu and the account it opens on, mirror of the Italian ones.
 */
import type { Dict } from './i18n-types';

const USER_MENU_EN: Dict = {
  // ── The account: attaching a remote identity to the person already here.
  'account.notLinked': 'Not linked',
  'account.emailLabel': 'Email',
  'account.emailPlaceholder': 'Your email',
  'account.codeLabel': 'Code received by email',
  'account.codePlaceholder': '6-digit code',
  'account.codeSent': 'We sent a code to {email}. Paste it here.',
  'account.confirm': 'Confirm',
  'account.cancel': 'Cancel',
  'account.unlink': 'Unlink',
  'account.unlinkConfirm': 'Unlink the account? This machine keeps working exactly as it is: you only lose reachability from outside your network.',
  'account.offline': 'The account service is not answering right now. The link still holds and nothing changes here.',
  'account.err.generic': 'That did not work. Try again.',
  'account.err.not_configured': 'This installation has no account service.',
  'account.err.service_unreachable': 'The service is not answering. Try again later: nothing changes here.',
  'account.err.service_refused': 'The service refused the request.',
  'account.err.rate_limited': 'Too many attempts. Wait a few minutes.',
  'account.err.bad_response': 'The service answered something we cannot read.',
  'account.err.invalid_email': 'That does not look like an email address.',
  'account.err.bad_code': 'Wrong or expired code.',
  'account.err.no_person': 'There is no person to attach the account to on this installation.',
  'account.err.already_linked_other': 'This person already has another account. Unlink it first.',
  'account.err.belongs_to_other_person': 'That address already belongs to another person in this machine’s address book. Fix that entry under People, then try again.',
  'account.err.person_revoked': 'That address belongs to a person who was removed from here.',
  'account.err.unavailable': 'Accounts are not available on this database.',
  'statusBar.me.thisComputer': 'This computer',
  'statusBar.friends.pendingCount': '{n} to accept',
  'statusBar.friends.pending': '{n} waiting for an answer from you',
  'statusBar.me.thisDevice': 'This device',
  'system.rowProblems': '{n} to fix',
  'userBar.usage': 'Usage',
  'userBar.week': '{pct}% of the week',
  'userBar.weekShort': 'it does not last until it renews',
  'userBar.people': 'Friends and organizations',
  'userBar.here': '{n} here now',
  'userBar.help': 'Help and version',
  'userBar.updateReady': 'Update ready',
};

export default USER_MENU_EN;
