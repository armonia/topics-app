/**
 * Italian words of the Git and files panels.
 * No code of the entry reads them, so they travel with whoever does: `i18n-code-words.ts`.
 */
import type { Dict } from './i18n-types';

const CODE_IT: Dict = {
  'diff.note.placeholder': 'Cosa non va in questa riga…',
  'diff.patchMissing': 'Il patch di questo file non è arrivato: il diff supera il tetto del payload e si ferma prima. Il conteggio qui sopra è comunque quello vero.',
  'diff.loadFile': 'Carica il diff di questo file',
  'diff.loadingFile': 'carico il diff…',
  'diff.loadFileFailed': 'Non sono riuscito a caricare il diff di questo file. Riprova',
  'diff.binary': 'File binario: nessun diff testuale.',
  'diff.note.add': 'Commenta questa riga',
  'diff.note.aria': 'Commenta {path}:{line}{side}',
  'diff.note.removedSide': ' (riga rimossa)',
  'diff.showAll': 'Mostra tutte le {total} righe (altre {more})',
  'diff.cutHere': "…il patch si interrompe qui: oltre c'è il tetto del payload, non la fine del file.",
  'diff.noChanges': 'Nessuna modifica.',
  'diff.pendingNotes': '{n} note in sospeso',
  'diff.before': 'Prima',
  'diff.after': 'Dopo',
  'diff.preview': 'Anteprima',
  'diff.viewDiff': 'Diff',
  'diff.fullFile': 'File intero',
  'diff.previewUnavailable': 'Anteprima non disponibile',
  'diff.truncated.loadable': 'Diff troncato (molto grande){rest}: apri un file per caricarne il diff.',
  'diff.truncated.countOnly': ': di {n} file resta solo il conteggio',
  'git.noRepoInitialized': 'Nessun repository git inizializzato',
  'git.noRepo': 'Nessun repository git',
  'git.cleanTree': 'Albero di lavoro pulito',
  'git.folderUntracked': 'Questa cartella non è tracciata da git',
  'git.folderUntrackedIn': 'Non tracciata dal repo «{repo}»: il ramo qui accanto è suo, non di questa cartella.',
  'git.initHere': 'Crea un repository qui',
  'git.refreshAndFetch': 'Aggiorna (e sincronizza col remote)',
  'git.nothingToCommit': 'Niente da committare',
  'git.originalHead': 'Originale (HEAD)',
  'git.modifiedWorking': 'Modificato (in lavorazione)',
  'git.selectFile': 'Scegli un file modificato per vederne il diff',
  'git.discardWarning': 'Le modifiche non committate verranno buttate per sempre.',
  'git.discardUntrackedOnly': 'Non sono tracciati da git: li sposto nel cestino di sistema, da lì puoi rimetterli a posto.',
  'git.discardUntrackedSome': 'Di questi, {n} non sono tracciati da git: quelli vanno nel cestino di sistema.',
  // ── Git: cronologia dei commit e blocchi del diff. `git.hunk.stageTitle`
  //    tiene il valore IT alla lettera: `git-hunk-staging.spec.ts` lo ancora.
  'git.history.noCommits': 'Nessun commit',
  'git.history.noFilesHere': 'Nessun file di questo progetto in questo commit',
  'git.history.showMore': 'Mostra altri {n}',
  'git.hunk.discardTitle': 'Scarta questo blocco',
  'git.hunk.stageTitle': 'Metti in stage questo blocco',
  'git.hunk.unstageTitle': 'Togli dall’indice questo blocco',
  'git.hunk.discardConfirmTitle': 'Scarta il blocco',
  'git.hunk.discardConfirmLabel': 'Scarta',
  'git.hunk.discardConfirmBody': 'Le righe di questo blocco tornano com’erano nell’indice. Non è recuperabile.',
  // ── Modifiche git.
  'git.history.title': 'Cronologia dei commit',
  'git.commitMsg.nothingStaged': 'Niente in stage da descrivere',
  'git.commitMsg.writeFromStaged': 'Scrivi il messaggio dalle modifiche in stage',
  'git.commitFailed': 'Commit non riuscito, niente è stato committato.',
  'git.dismiss': 'Nascondi',
  'git.msgFromRules': 'dalle regole, nessun modello collegato',
  // ── Esplora file: il cestino di sistema, che NON è una cancellazione.
  'files.trash': 'Sposta nel cestino',
  'files.trashOneLead': 'Sposto ',
  'files.trashOneTail': ' nel cestino di sistema. Da lì puoi rimetterlo a posto.',
  'files.trashMany': 'Sposto {n} elementi nel cestino di sistema. Da lì puoi rimetterli a posto.',
  // L'anteprima di cio' che si trascina fuori dall'albero. A selezione multipla
  // il titolo e' il conteggio, perche' venti file col nome di uno solo sarebbero
  // una bugia; i due badge dicono cosa e' la riga e in che stato l'hai lasciata.
  'files.dragMany': '{n} elementi',
  'files.dragFolder': 'cartella',
  'files.dragCut': 'tagliato',
  'git.discardTitle': 'Scarta le modifiche',
  'git.discardAction': 'Scarta',

  'git.discardMany': 'Scarta {count} modifiche',
  'git.discardOne': 'Scarta le modifiche',
  'git.discardFileTitle': 'Scarta le modifiche a questo file',
  'git.pullN': 'Scarica {n} commit',
  'git.pushN': 'Invia {n} commit',
};

export default CODE_IT;
