/**
 * Text seen on the app's own surfaces (empty panes, the chat, git, the editor), in Italian.
 *
 * A fragment of its own because both catalogues sit near their size ceiling.
 */
import type { Dict } from './i18n-types';

const SURFACES_IT: Dict = {
  'surface.chatNotFound': 'Chat non trovata',
  'surface.plan.reject': 'Rifiuta',
  'surface.plan.proposed': 'Piano proposto',
  'surface.activity.since': '{what} da ',
  'surface.activity.working': 'Sta lavorando',
  'surface.activity.yourTurnDone': 'Tocca a te · finito ',
  'surface.activity.yourTurn': 'Tocca a te',
  'surface.activity.ago': ' fa',
  'surface.git.branchName': 'nome-del-ramo',
  'surface.git.remoteName': 'nome',
  'surface.git.init': 'Crea',
  'surface.git.binary': 'File binario: git non ne fa un diff testuale.',
  'surface.git.tooLarge': 'File troppo grande per il confronto affiancato (oltre 100 KB).',
  'surface.git.branches': 'Rami',
  'surface.git.historyFailed': 'Non riesco a leggere la cronologia',
  'surface.media.noVideo': 'Questo browser non riproduce i video.',
  'surface.share.device': 'dispositivo',
  'surface.share.person': 'persona',
  'surface.share.team': 'gruppo',
};

export default SURFACES_IT;
