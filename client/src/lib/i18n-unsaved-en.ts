/** The words over a file with unsaved text: they travel with that notice. */
import type { Dict } from './i18n-types';

const UNSAVED_EN: Dict = {
  'draft.conflict.words': 'This text changed meanwhile: yours was not saved.',
  'draft.conflict.keep': 'Keep mine',
  'draft.conflict.theirs': 'Use the new one',
  'draft.conflict.now': 'It now says: {text}',
  'draft.conflict.empty': 'It is now empty.',
  'editor.unsaved.restored': 'Text not saved yet, back where you left it.',
  'editor.unsaved.unprotected': 'There is no room left to keep this text safe: save it now.',
  'editor.unsaved.secret': 'This file may hold keys: its text is not copied, and is lost on reload. Save it.',
  'editor.unsaved.conflict': 'The file changed while you were writing. Your text is here and was not saved.',
  'editor.unsaved.gone': 'The file is gone. Your text is here and was not saved.',
  'editor.unsaved.compare': 'Compare',
  'editor.unsaved.write': 'Back to the text',
  'editor.unsaved.throwAway': 'Discard',
  'editor.unsaved.useDisk': 'Discard my text',
  'editor.unsaved.save': 'Save',
  'editor.unsaved.saveMine': 'Save my text',
  'editor.unsaved.inFile': 'In the file',
  'editor.unsaved.mine': 'Your text',
};

export default UNSAVED_EN;
