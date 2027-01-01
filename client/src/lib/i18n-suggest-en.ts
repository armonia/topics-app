/** English words of the suggestions on a text (FILE-32). */
import type { Dict } from './i18n-types';

const SUGGEST_EN: Dict = {
  'suggest.field': 'Text to correct',
  'suggest.send': 'Check them',
  'suggest.close': 'Close',
  'suggest.saved': 'Saved',
  'suggest.saving': 'Saving…',
  'suggest.savedHereOnly': 'Not saved on the server: it stays on this device, retrying.',
  'suggest.saveFailed': 'Cannot save: keep this open, retrying.',
  'suggest.unread': 'Cannot read the corrections already made.',
  'suggest.retry': 'Retry',
  'suggest.movedOn': 'The text changed meanwhile: you are correcting the earlier version.',
  'suggest.delivered': 'Sent',
  'suggest.sent': 'Corrections sent to the chat',
  'suggest.notSent': 'Corrections not sent: they are still here, try again.',
  'suggest.noChat': 'Open a chat of this project, then send.',
  'suggest.undo': 'Undo',
  'suggest.addNote': 'Add note',
  'suggest.removeNote': 'Remove note',
  'suggest.notePlaceholder': 'Your note on these words',
  'suggest.add': 'Add',
  'suggest.cancel': 'Cancel',
  'suggest.message.lead': 'I corrected the text that starts with {text}.',
  'suggest.message.file': 'File: {file}',
  'suggest.message.place': 'Line {line}, in {words}',
  'suggest.message.emptyLine': 'Line {line} (empty)',
  'suggest.message.before': 'Before: {before}',
  'suggest.message.after': 'After: {after}',
  'suggest.message.added': 'Added: {after}',
  'suggest.message.removed': 'Removed: {before}',
  'suggest.message.notes': 'Notes:',
  'suggest.message.note': 'on {quote}: {note}',
  'suggest.message.ask': 'Check them one by one. For each, tell me whether it went in, went in changed, or did not go in, and why. Then write the new text again in a text block.',
};

export default SUGGEST_EN;
