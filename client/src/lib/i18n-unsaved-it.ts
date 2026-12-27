/** The words over a file with unsaved text: they travel with that notice. */
import type { Dict } from './i18n-types';

const UNSAVED_IT: Dict = {
  'draft.conflict.words': 'Nel frattempo questo testo è cambiato: il tuo non è stato salvato.',
  'draft.conflict.keep': 'Tieni il mio',
  'draft.conflict.theirs': 'Usa quello nuovo',
  'draft.conflict.now': 'Ora c\'è: {text}',
  'draft.conflict.empty': 'Ora è vuoto.',
  'editor.unsaved.restored': 'Testo non ancora salvato, ripreso da dove eri.',
  'editor.unsaved.unprotected': 'Non c\'è più spazio per tenere al sicuro questo testo: salvalo ora.',
  'editor.unsaved.secret': 'Questo file può contenere chiavi: il testo non viene copiato e ricaricando si perde. Salvalo.',
  'editor.unsaved.conflict': 'Il file è cambiato mentre scrivevi. Il tuo testo è qui e non è stato salvato.',
  'editor.unsaved.gone': 'Il file non c\'è più. Il tuo testo è qui e non è stato salvato.',
  'editor.unsaved.compare': 'Confronta',
  'editor.unsaved.write': 'Torna al testo',
  'editor.unsaved.throwAway': 'Scarta',
  'editor.unsaved.useDisk': 'Scarta il mio testo',
  'editor.unsaved.save': 'Salva',
  'editor.unsaved.saveMine': 'Salva il mio testo',
  'editor.unsaved.inFile': 'Nel file',
  'editor.unsaved.mine': 'Il tuo testo',
};

export default UNSAVED_IT;
