import '../../lib/i18n-code-words';
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { useT } from '../../hooks/useT';
import { createPortal } from 'react-dom';
import { Virtuoso } from 'react-virtuoso';
// Unione delle due sponde del merge, meno le tre icone (Globe, Trash2, Link)
// che il ramo di consegna importava per una versione di questo file che HEAD
// nel frattempo ha riscritto: qui non le usa più nessuno.
import { GitBranch, Clock, RefreshCw, User, ArrowDown, ArrowUp, GitCommit, Plus, Minus, CheckCircle, Sparkles, ChevronDown, ChevronRight, Undo2, FileText, AlertCircle, X, History, Copy } from 'lucide-react';
import type { GitStatus as _GitStatus, GitFile } from '../../types';
import { gitApi, filesApi } from '../../lib/api';
import { basename as pathBasename } from '../../lib/path-utils';
import { BranchList } from '../Git/BranchList';
import { ChangedFileCounts, ChangedFileMark, ChangedFilePath } from '../Git/ChangedFileList';
import { rowFromGitFile } from '../Git/changedFiles';
import { CommitHistory } from '../Git/CommitHistory';
import { HunkActions } from '../Git/HunkActions';
import { GitSectionSkeleton } from './GitSectionSkeleton';
import { DiffViewer } from '../Editor/DiffViewer';
import { useAutoResize } from '../../hooks/useAutoResize';
import { useAnchoredPopover } from '../../hooks/useAnchoredPopover';
import { isBinaryForDiff, looksBinary, isTooLarge, type DiffBlock } from './diffGuards';
import { diffEndpoints, endLabel, type DiffEnd, type DiffSource } from './diffEndpoints';
import { useGitStatus, gitCache } from '../../hooks/useGitStatus';
import { useToast } from '../Shared/Toast';
import { POPOVER_DIVIDER, POPOVER_ITEM, POPOVER_ITEM_DANGER, POPOVER_PANEL, Z_POPOVER } from '@/lib/popoverStyles';
import { useExitGhost } from '@/lib/exitGhost';
import { useDismissable } from '../../hooks/useDismissable';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { useObjectMenu, useCopyWithToast } from '../Shared/ObjectMenu';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { useHoverReveal } from '../../hooks/useHoverReveal';
import { useMobile } from '../../hooks/useMobile';
import { ConfirmDialog } from '../Shared/ConfirmDialog';
import { sectionCard, SELECTED_SURFACE, SELECTED_SURFACE_SOFT, TREE_ROW_CARD } from '@/lib/selectionStyles';
import { Spinner } from '../Shared/Spinner';
import { SkeletonRows } from '../Shared/Skeleton';
import { shortcut } from '../../lib/shortcutLabel';
import { errMessage } from '../../lib/errMessage';
import { isConflicted } from '../../../../shared/git-conflict';
import { useTextDraft } from '../../hooks/useTextDraft';

interface GitChangesProps {
  projectPath: string;
  compact?: boolean;
  expanded?: boolean;
  onToggle?: () => void;
}

function isFileStaged(status: string): boolean {
  if (isConflicted(status)) return false;
  return status.length >= 1 && status[0] !== ' ' && status[0] !== '?';
}

function hasUnstagedChanges(status: string): boolean {
  if (isConflicted(status)) return false;
  return status === '??' || (status.length >= 2 && status[1] !== ' ');
}

/** Il file come lo mostra la lista: per un rename, `vecchio → nuovo`. */
function fileTitle(file: { path: string; origPath?: string }): string {
  return file.origPath ? `${file.origPath} → ${file.path}` : file.path;
}

/**
 * I path da passare a git per agire su questi file.
 *
 * Un rename in stage sono DUE voci nell'indice: la cancellazione del vecchio e
 * l'aggiunta del nuovo. Passare solo `path` a `git reset` lascia in stage metà
 * dell'operazione, e la lista torna con un `D` orfano che l'utente non ha mai
 * chiesto.
 */
function withOrigPaths(
  files: GitFile[],
  paths: string[],
): string[] {
  const out = new Set(paths);
  for (const p of paths) {
    const f = files.find(x => x.path === p);
    if (f?.origPath) out.add(f.origPath);
  }
  return [...out];
}

export function GitChanges({ projectPath, compact = false, expanded = true, onToggle }: GitChangesProps) {
  // Il pannello git era di SOLA LETTURA su touch: stage, unstage e discard
  // vivono in controlli `opacity-0 group-hover` e in un menu che si apriva
  // solo col tasto destro. Stesso gesto del resto dell'app — `openContextMenuAt`
  // sintetizza il `contextmenu` che gli handler qui sotto gia' ascoltano, quindi
  // e' LO STESSO menu, non un secondo da tenere allineato.
  const { isTouch } = useMobile();
  const fileLongPress = useLongPress(openContextMenuAt, { enabled: isTouch });
  // «Stage all» / «Unstage all» stanno sull'INTESTAZIONE di una sezione: sono
  // uno per pannello, non uno per riga, e non hanno un menu dove rifugiarsi —
  // quindi senza puntatore si vedono invece di restare bersagli invisibili.
  const hdrReveal = useHoverReveal('hdr', { touch: 'shown' });
  // La freccina del branch e' l'affordance del menu, non un comando suo: il
  // bottone che la contiene funziona comunque. Senza hover si mostra, cosi' si
  // capisce che quel nome si apre.
  const branchChevronReveal = useHoverReveal('git', { touch: 'shown' });
  const tr = useT();
  const { gitStatus, loading, error, notGit, reload: loadStatus, fetchRemote } = useGitStatus({ projectPath });
  const toast = useToast();
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  /**
   * DA DOVE viene il diff aperto a destra. Non è un dettaglio di presentazione.
   *
   * I due caricatori — l'albero di lavoro e la cronologia — scrivevano lo stesso
   * stato e nient'altro, quindi a valle nessuno poteva più distinguerli. Da lì
   * tre bugie e un rischio:
   *  - l'intestazione diceva sempre «Originale (HEAD) | Modificato (in
   *    lavorazione)» anche su un file aperto da un commit di marzo;
   *  - la riga nella lista dei cambiamenti si accendeva per un file aperto
   *    dalla cronologia, solo perché aveva lo stesso path;
   *  - e la striscia dei blocchi si montava sulla presenza del PATH fra i file
   *    sporchi, non sulla provenienza. Un file che sta in un commit vecchio ed
   *    è anche sporco adesso — cioè il caso normale, apro la cronologia proprio
   *    perché ci sto lavorando — mostrava bottoni che agiscono sull'albero DI
   *    ORA sotto un diff di ALLORA. Uno di quei bottoni è Scarta, che non è
   *    recuperabile.
   */
  const [diffSource, setDiffSource] = useState<DiffSource | null>(null);
  /** Quando il diff non si può disegnare, e perché. Vedi `diffGuards.ts`. */
  const [diffBlock, setDiffBlock] = useState<DiffBlock>(null);
  const [originalContent, setOriginalContent] = useState<string>('');
  const [modifiedContent, setModifiedContent] = useState<string>('');
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [showBranches, setShowBranches] = useState(false);
  /** La cronologia, ora un popover ancorato al suo bottone nella riga. */
  const [showStoria, setShowStoria] = useState(false);
  const historyBtnRef = useRef<HTMLButtonElement>(null);
  const historyPopRef = useRef<HTMLDivElement>(null);
  const [pulling, setPulling] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [commitMessage, setCommitMessage, clearCommitMessage] = useTextDraft(`git-commit:${projectPath}`);
  const [committing, setCommitting] = useState(false);
  /**
   * L'ultimo commit rifiutato, finché non se ne prova un altro.
   *
   * Un commit fallito arrivava solo come toast: spariva da solo, e il pannello
   * restava identico a com'era un istante prima — le stesse modifiche, la
   * stessa casella piena. Cioè indistinguibile da un commit che non è ancora
   * partito. Il momento in cui serve un segnale che RESTA è proprio questo.
   */
  const [commitError, setCommitError] = useState<string | null>(null);
  const [generatingMsg, setGeneratingMsg] = useState(false);
  /** Chi ha scritto il messaggio nella casella: il modello, o le sole regole. */
  const [msgSource, setMsgSource] = useState<'ai' | 'rules' | null>(null);
  const [stagingAll, setStagingAll] = useState(false);
  const [stagedExpanded, setStagedExpanded] = useState(true);
  const [unstagedExpanded, setUnstagedExpanded] = useState(true);
  const [initializing, setInitializing] = useState(false);
  const [remotes, setRemotes] = useState<{ name: string; fetchUrl: string; pushUrl: string }[]>(() => gitCache.get(projectPath)?.remotes ?? []);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [discardConfirm, setDiscardConfirm] = useState<{ files: string[]; group: 'staged' | 'unstaged' } | null>(null);
  /**
   * `targets` sono i file su cui il menu agisce, fissati QUANDO SI APRE.
   *
   * Prima le voci leggevano `selectedFiles` al momento del click, e la
   * selezione si svuota da sola: l'effetto su `fileKeys` qui sotto la azzera a
   * ogni cambio della lista dei file modificati, e da quando il watcher dei
   * FILE rinfresca lo stato git (server/file-watcher.ts) quella lista cambia
   * anche solo perche' qualcun altro sta salvando nel repo. Col menu aperto si
   * vedeva sparire il nome del file dall'intestazione — ed era il sintomo
   * gentile: le voci Stage/Unstage/Discard restavano, e agivano su una lista
   * VUOTA senza dire niente.
   */
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; group: 'staged' | 'unstaged'; targets: string[] } | null>(null);
  const lastClickedRef = useRef<string | null>(null);
  const diffFetchAbortRef = useRef<AbortController | null>(null);
  /**
   * Lo stato git per chi lo legge DENTRO una callback stabile.
   *
   * `useGitStatus` restituisce un oggetto nuovo a ogni poll (~15s): metterlo
   * nelle dipendenze di `handleFileClick` ricreerebbe quella callback — e con
   * lei `handleFileSelect` e `handleBatchOpen` — a ogni giro, cioe' il difetto
   * gia' pagato e commentato qui sopra. La ref porta il valore fresco senza
   * portare l'identita'.
   */
  const gitStatusRef = useRef(gitStatus);
  gitStatusRef.current = gitStatus;
  /**
   * La casella del messaggio cresce col testo.
   *
   * In compatto era un `<input>`: una riga sola, senza possibilità di andare a
   * capo. Un messaggio di commit ha un soggetto e — spesso — un corpo, e il
   * generatore ✨ risponde a punti elenco: in un input arrivavano tutti
   * schiacciati su una riga da leggere scorrendo con le frecce.
   *
   * Un ref solo per le due modalità: compatta e piena sono rami esclusivi
   * (`if (!compact)` esce prima), quindi la casella montata è sempre una.
   */
  const { ref: commitBoxRef } = useAutoResize(commitMessage, 120);
  const branchDropdownRef = useRef<HTMLDivElement>(null);
  // I tre popover del pannello si collocano MISURANDOSI, e il tetto e' quello
  // del lato scelto. Prima scrivevano `top: bottom + 4` e ricavavano il tetto
  // dallo spazio sotto: con le sezioni della barra collassate restavano 33px,
  // cioe' 21 di tetto contro un'intestazione di lista da 24,5 — zero righe.
  const posHistory = useAnchoredPopover(showStoria, historyBtnRef, historyPopRef, { align: 'right' });
  const branchBtnRef = useRef<HTMLButtonElement>(null);
  const posRami = useAnchoredPopover(showBranches, branchBtnRef, branchDropdownRef);

  // Dismissal for the branch dropdown (compact & full modes share these refs).
  useDismissable({
    open: showBranches,
    onClose: () => setShowBranches(false),
    refs: [branchBtnRef, branchDropdownRef],
  });
  // The branch and history popovers leave like every floating surface: the
  // DOM drops them at once and an inert copy fades out (lib/exitGhost).
  useExitGhost(branchDropdownRef, showBranches);
  useExitGhost(historyPopRef, showStoria);

  // Detect dark mode
  const [darkMode, setDarkMode] = useState(false);
  useEffect(() => {
    const check = () => setDarkMode(document.documentElement.classList.contains('dark'));
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);

  const loadRemotes = useCallback(async () => {
    try {
      const result = await gitApi.remotes(projectPath);
      setRemotes(result);
      // Update cache
      const prev = gitCache.get(projectPath);
      if (prev) {
        gitCache.set(projectPath, { ...prev, remotes: result });
        window.dispatchEvent(new CustomEvent('git-cache-updated'));
      }
    } catch {
      setRemotes([]);
    }
  }, [projectPath]);

  const handleInit = useCallback(async () => {
    try {
      setInitializing(true);
      await gitApi.init(projectPath);
      await loadStatus();
      await loadRemotes();
    } catch {
      // error state is handled by useGitStatus
    } finally {
      setInitializing(false);
    }
  }, [projectPath, loadStatus, loadRemotes]);

  // Load remotes ONCE when the repo first becomes valid (per projectPath) —
  // not on every poll. useGitStatus hands back a fresh gitStatus object each
  // ~15s poll, so depending on its identity refetched remotes every cycle for
  // the panel's lifetime. Remotes change rarely and are reloaded explicitly
  // after init/add/remove.
  const remotesLoadedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (notGit || !gitStatus) return;
    if (remotesLoadedForRef.current === projectPath) return;
    remotesLoadedForRef.current = projectPath;
    loadRemotes();
  }, [projectPath, notGit, gitStatus, loadRemotes]);

  // Abort any in-flight diff fetch when the component unmounts
  useEffect(() => {
    return () => { diffFetchAbortRef.current?.abort(); };
  }, []);

  /**
   * Legge un'estremità del confronto. Vedi `diffEndpoints.ts` per il PERCHÉ
   * ce ne sono tre forme e non una sola.
   */
  const leggiEstremita = useCallback(async (end: DiffEnd): Promise<string> => {
    if (end.from === 'disk') return filesApi.content(`${projectPath}/${end.path}`);
    if (end.from === 'index') return gitApi.show(projectPath, end.path, undefined, 'index');
    return gitApi.show(projectPath, end.path, end.rev);
  }, [projectPath]);

  const handleFileClick = useCallback(async (
    filePath: string,
    group: 'staged' | 'unstaged' | 'conflicted' = 'unstaged',
  ) => {
    if (compact) {
      // Dispatch event to open diff in editor tabs
      window.dispatchEvent(new CustomEvent('open-file-diff', { detail: { filePath, projectPath } }));
      return;
    }
    // Cancel any previous in-flight fetch — clicking file A then quickly B can
    // otherwise resolve out of order and clobber B's diff with A's stale content.
    diffFetchAbortRef.current?.abort();
    const controller = new AbortController();
    diffFetchAbortRef.current = controller;

    const voce = gitStatusRef.current?.files.find(f => f.path === filePath);
    setSelectedFile(filePath);
    setDiffSource({ kind: 'worktree', group });
    setLoadingDiff(true);
    // Un binario non si scarica nemmeno: git lo dichiara già nella lista, e
    // leggerlo come testo produce solo i 19 KB di mojibake che CodeMirror
    // proverebbe a diffare.
    if (isBinaryForDiff(voce)) {
      setDiffBlock({ kind: 'binary' });
      setLoadingDiff(false);
      return;
    }
    setDiffBlock(null);
    try {
      // Le DUE estremità giuste per questo gruppo, col nome vecchio a sinistra
      // se è un rename.
      const { left, right } = diffEndpoints(voce ?? { path: filePath }, { kind: 'worktree', group });
      const original = await leggiEstremita(left).catch(() => '');
      if (controller.signal.aborted) return;
      let modified = '';
      try {
        modified = await leggiEstremita(right);
      } catch (e: unknown) {
        // Un 413 NON è «file vuoto». Inghiottirlo qui disegnava il file intero
        // come cancellato — vedi `diffGuards.ts`. Un 404 invece sì: è il file
        // davvero rimosso dal disco, e la rimozione integrale è la verità.
        if (isTooLarge(e)) {
          if (!controller.signal.aborted) { setDiffBlock({ kind: 'too-large' }); setLoadingDiff(false); }
          return;
        }
        modified = '';
      }
      if (controller.signal.aborted) return;
      // Ripiego per i non tracciati, che in nessun diff di git compaiono e
      // quindi non hanno il flag: si guarda il contenuto.
      if (looksBinary(original) || looksBinary(modified)) {
        setDiffBlock({ kind: 'binary' });
        return;
      }
      setOriginalContent(original);
      setModifiedContent(modified);
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setOriginalContent('');
      setModifiedContent('Error loading diff: ' + errMessage(err));
    } finally {
      if (!controller.signal.aborted) setLoadingDiff(false);
    }
  }, [projectPath, compact, leggiEstremita]);

  /**
   * Un file come stava in un commit passato: `<hash>^` contro `<hash>`.
   *
   * Sul PRIMO commit del repo `<hash>^` non esiste, `git show` esce non-zero e
   * la rotta risponde vuoto: che è la cosa giusta, un commit iniziale è tutto
   * aggiunto e il lato sinistro è vuoto davvero.
   *
   * Solo in modalità estesa. In compatta il diff si apre come TAB
   * (`open-file-diff`), e quell'evento non porta una revisione: passarci un
   * file di un commit vecchio mostrerebbe il diff dell'albero DI ORA, cioè una
   * cosa diversa da quella su cui si è cliccato. Meglio una riga che non si
   * apre di una che apre la cosa sbagliata.
   */
  const handleHistoryFileClick = useCallback(async (filePath: string, hash: string) => {
    diffFetchAbortRef.current?.abort();
    const controller = new AbortController();
    diffFetchAbortRef.current = controller;

    setSelectedFile(filePath);
    setDiffSource({ kind: 'commit', hash });
    setDiffBlock(null);
    setLoadingDiff(true);
    try {
      const [prima, dopo] = await Promise.all([
        gitApi.show(projectPath, filePath, `${hash}^`).catch(() => ''),
        gitApi.show(projectPath, filePath, hash).catch(() => ''),
      ]);
      if (controller.signal.aborted) return;
      // Stesso cancello del caricatore dell'albero: un binario letto come testo
      // e' mojibake in tutt'e due i casi.
      if (looksBinary(prima) || looksBinary(dopo)) {
        setDiffBlock({ kind: 'binary' });
        return;
      }
      setOriginalContent(prima);
      setModifiedContent(dopo);
    } catch (err: unknown) {
      if (controller.signal.aborted) return;
      setOriginalContent('');
      setModifiedContent('Error loading diff: ' + errMessage(err));
    } finally {
      if (!controller.signal.aborted) setLoadingDiff(false);
    }
  }, [projectPath]);

  const handleStage = useCallback(async (filePath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await gitApi.stage(projectPath, filePath);
      await loadStatus();
    } catch (err: unknown) {
      toast.error(errMessage(err));
    }
  }, [projectPath, loadStatus, toast]);

  const handleUnstage = useCallback(async (filePath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const paths = withOrigPaths(gitStatus?.files ?? [], [filePath]);
      // `git reset` sul solo path nuovo lascia in stage la cancellazione del
      // vecchio: la riga tornerebbe con un `D` che nessuno ha chiesto.
      if (paths.length === 1) await gitApi.unstage(projectPath, paths[0]);
      else await gitApi.unstageFiles(projectPath, paths);
      await loadStatus();
    } catch (err: unknown) {
      toast.error(errMessage(err));
    }
  }, [projectPath, loadStatus, toast, gitStatus]);

  const handleStageAll = useCallback(async () => {
    try {
      setStagingAll(true);
      await gitApi.stageAll(projectPath);
      await loadStatus();
    } catch (err: unknown) {
      toast.error(errMessage(err));
    } finally {
      setStagingAll(false);
    }
  }, [projectPath, loadStatus, toast]);

  const handleUnstageAll = useCallback(async () => {
    try {
      await gitApi.unstageAll(projectPath);
      await loadStatus();
    } catch (err: unknown) {
      toast.error(errMessage(err));
    }
  }, [projectPath, loadStatus, toast]);

  const handleDiscard = useCallback((filePath: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setDiscardConfirm({ files: [filePath], group: 'unstaged' });
  }, []);

  // Quali fra questi git non li ha mai visti. Decide cosa dice il dialogo di
  // conferma: per un non tracciato lo scarto e' un viaggio nel cestino, per un
  // tracciato e' una perdita definitiva. Vedi `DiscardConfirmDialog`.
  const untrackedAmong = useCallback((files: string[]) => {
    const stato = new Map((gitStatus?.files ?? []).map(f => [f.path, f.status]));
    return files.filter(f => stato.get(f) === '??');
  }, [gitStatus]);

  const executeDiscard = useCallback(async (files: string[]) => {
    try {
      // Un rename scartato a metà lascerebbe in giro la cancellazione del
      // vecchio path: si passano entrambi.
      const all = withOrigPaths(gitStatus?.files ?? [], files);
      if (all.length === 1) {
        await gitApi.discard(projectPath, all[0]);
      } else {
        await gitApi.discardFiles(projectPath, all);
      }
      await loadStatus();
    } catch (err: unknown) {
      toast.error(errMessage(err));
    }
    setDiscardConfirm(null);
  }, [projectPath, loadStatus, toast, gitStatus]);

  // --- Multi-select helpers ---
  const getFileList = useCallback((group: 'staged' | 'unstaged') => {
    if (!gitStatus) return [];
    const predicate = group === 'staged' ? isFileStaged : hasUnstagedChanges;
    return gitStatus.files.filter(f => predicate(f.status));
  }, [gitStatus]);

  const handleFileSelect = useCallback((filePath: string, group: 'staged' | 'unstaged', e: React.MouseEvent) => {
    const isMultiKey = e.metaKey || e.ctrlKey;
    const isRange = e.shiftKey;

    if (isRange && lastClickedRef.current) {
      // Shift+click: range select within the same group
      const files = getFileList(group).map(f => f.path);
      const lastIdx = files.indexOf(lastClickedRef.current);
      const curIdx = files.indexOf(filePath);
      if (lastIdx !== -1 && curIdx !== -1) {
        const start = Math.min(lastIdx, curIdx);
        const end = Math.max(lastIdx, curIdx);
        const range = files.slice(start, end + 1);
        setSelectedFiles(prev => {
          const next = new Set(prev);
          for (const f of range) next.add(f);
          return next;
        });
      }
    } else if (isMultiKey) {
      // Cmd/Ctrl+click: toggle single item
      setSelectedFiles(prev => {
        const next = new Set(prev);
        if (next.has(filePath)) next.delete(filePath);
        else next.add(filePath);
        return next;
      });
      lastClickedRef.current = filePath;
    } else {
      // Plain click: single select + open file
      setSelectedFiles(new Set([filePath]));
      lastClickedRef.current = filePath;
      // Il GRUPPO viaggia col click: e' cio' che decide QUALE coppia si
      // confronta. Prima si scartava qui, e le due liste aprivano lo stesso
      // diff — che non era nessuno dei due.
      handleFileClick(filePath, group);
      return;
    }
  }, [getFileList, handleFileClick]);

  const handleContextMenu = useCallback((e: React.MouseEvent, filePath: string, group: 'staged' | 'unstaged') => {
    e.preventDefault();
    e.stopPropagation();
    // If right-clicked file is not in selection, select only it
    const inSelection = selectedFiles.has(filePath);
    if (!inSelection) {
      setSelectedFiles(new Set([filePath]));
    }
    // I bersagli si fissano ora, non si rileggono al click sulla voce.
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      group,
      targets: inSelection ? [...selectedFiles] : [filePath],
    });
  }, [selectedFiles]);

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  // Stesso trattamento del popover dei rami: click fuori, Escape, e il fuoco
  // che torna al bottone che l'ha aperto.
  useDismissable({
    open: showStoria,
    onClose: () => setShowStoria(false),
    refs: [historyPopRef, historyBtnRef],
  });

  // La chiusura del menu dei file NON sta piu' qui: la porta
  // `ContextMenuPortal`, che monta il suo `useDismissable` sul menu VERO.
  // Tenerne una copia qui, agganciata a un ref che nessuno assegna piu',
  // sarebbe un gancio che ascolta il vuoto.

  // Clear selection when the set of changed files changes
  const fileKeys = useMemo(() => gitStatus?.files.map(f => f.path).sort().join('\n') ?? '', [gitStatus]);
  useEffect(() => { setSelectedFiles(new Set()); }, [fileKeys]);

  // --- Batch context menu actions ---
  // Tutte leggono `contextMenu.targets`, non `selectedFiles`: i bersagli sono
  // quelli su cui il menu e' stato APERTO. Vedi il commento sullo stato.
  const handleBatchStage = useCallback(async () => {
    const files = contextMenu?.targets ?? [];
    closeContextMenu();
    if (!files.length) return;
    try {
      await gitApi.stageFiles(projectPath, files);
      await loadStatus();
    } catch (err: unknown) { toast.error(errMessage(err)); }
  }, [contextMenu, projectPath, loadStatus, closeContextMenu, toast]);

  const handleBatchUnstage = useCallback(async () => {
    const files = contextMenu?.targets ?? [];
    closeContextMenu();
    if (!files.length) return;
    try {
      await gitApi.unstageFiles(projectPath, files);
      await loadStatus();
    } catch (err: unknown) { toast.error(errMessage(err)); }
  }, [contextMenu, projectPath, loadStatus, closeContextMenu, toast]);

  const handleBatchDiscard = useCallback(() => {
    const files = contextMenu?.targets ?? [];
    closeContextMenu();
    if (!files.length) return;
    setDiscardConfirm({ files, group: 'unstaged' });
  }, [contextMenu, closeContextMenu]);

  const handleBatchOpen = useCallback(() => {
    const files = contextMenu?.targets ?? [];
    closeContextMenu();
    if (files.length === 1) {
      handleFileClick(files[0]);
    }
  }, [contextMenu, handleFileClick, closeContextMenu]);

  /**
   * Il ✨ dice anche CHI ha scritto.
   *
   * Prima c'era un `catch` nudo che ripiegava su `diffSummary` — un conteggio
   * di file — senza dirlo. Il generatore era MORTO da mesi (chiamava un gateway
   * HTTP che su questa macchina non risponde) e nessuno poteva accorgersene:
   * il bottone rispondeva sempre qualcosa di plausibile. Ora il server dice
   * `source` e l'errore porta un `code`; il ripiego resta, ma si vede.
   */
  const handleGenerateMessage = useCallback(async () => {
    try {
      setGeneratingMsg(true);
      setMsgSource(null);
      const res = await gitApi.aiCommitMessage(projectPath);
      setCommitMessage(res.message);
      setMsgSource(res.source === 'rules' ? 'rules' : 'ai');
    } catch (err: unknown) {
      // Il server manda un ripiego dentro l'errore quando il provider c'è ma ha
      // fallito: si usa quello invece di lasciare la casella vuota, e si dice
      // che non è farina del modello. I campi extra stanno DIRETTAMENTE
      // sull'errore, non sotto `.body`: `request()` li fa `Object.assign` su
      // `ApiError` (api.ts:38-42).
      const ripiego = (err as { fallbackMessage?: string })?.fallbackMessage;
      if (typeof ripiego === 'string' && ripiego) {
        setCommitMessage(ripiego);
        setMsgSource('rules');
      }
      toast.error(errMessage(err));
    } finally {
      setGeneratingMsg(false);
    }
  }, [projectPath, toast, setCommitMessage]);

  const handleCommit = useCallback(async () => {
    if (!commitMessage.trim()) return;
    try {
      setCommitting(true);
      setCommitError(null);
      await gitApi.commit(projectPath, commitMessage);
      clearCommitMessage(commitMessage);
      await loadStatus();
      toast.success('Committed!');
    } catch (err: unknown) {
      const motivo = errMessage(err);
      setCommitError(motivo);
      toast.error(`Commit failed: ${motivo}`);
      // Il pannello mostrava ancora lo stato di PRIMA del commit: rileggerlo è
      // l'unico modo di sapere se l'indice è rimasto davvero com'era.
      await loadStatus().catch(() => { /* già in errore: non se ne aggiunge un secondo */ });
    } finally {
      setCommitting(false);
    }
  }, [commitMessage, clearCommitMessage, projectPath, loadStatus, toast]);

  /**
   * Aggiorna: lo stato locale subito, il remote in sottofondo.
   *
   * Il solo `reload()` non poteva far comparire un `behind`: rilegge
   * `rev-list …@{upstream}`, cioè una ref remote-tracking LOCALE che senza un
   * fetch non si muove mai. Il fetch non blocca il bottone — può metterci
   * secondi su un remote lento — e quando arriva ricarica lui.
   */
  const handleRefresh = useCallback(() => {
    void loadStatus();
    void fetchRemote().catch(() => { /* nessun remote / offline: non è un errore da mostrare */ });
  }, [loadStatus, fetchRemote]);

  const handlePull = useCallback(async () => {
    try {
      setPulling(true);
      const result = await gitApi.pull(projectPath);
      toast.success(result.output || 'Pull complete');
      await loadStatus();
    } catch (err: unknown) {
      toast.error(`Pull failed: ${errMessage(err)}`);
    } finally {
      setPulling(false);
    }
  }, [projectPath, loadStatus, toast]);

  const handlePush = useCallback(async () => {
    try {
      setPushing(true);
      const result = await gitApi.push(projectPath);
      toast.success(result.output || 'Push complete');
      await loadStatus();
    } catch (err: unknown) {
      toast.error(`Push failed: ${errMessage(err)}`);
    } finally {
      setPushing(false);
    }
  }, [projectPath, loadStatus, toast]);

  // --- Context menu portal ---
  /**
   * Il menu dei file, attraverso la primitiva invece che a mano.
   *
   * Prima stimava `menuWidth = 200` e clampava su quella stima. Ma
   * l'intestazione porta il basename con `truncate`, che è `white-space:
   * nowrap`: `overflow: hidden` non limita la dimensione INTRINSECA, quindi il
   * min-content del pannello è il nome INTERO e l'ellissi non scatta mai.
   * Misurato con un nome vero del repo
   * (`migration-074-messages-timestamp-index.test.ts`): pannello 288px, cioè
   * 80px oltre il bordo destro dello schermo. `ContextMenuPortal` misura il
   * menu VERO e clampa su quello — piu' il tetto e lo scroll che ha appena
   * guadagnato. Il `max-w` sull'intestazione è cio' che rende il `truncate`
   * qualcosa di piu' di una decorazione.
   *
   * Le righe passano a `POPOVER_ITEM` / `POPOVER_ITEM_DANGER`: erano scritte a
   * mano, quindi restavano a 30px anche col dito, e il «Discard» era un
   * `text-red-500` = 3,37:1 sul fondo popover chiaro.
   */
  const renderContextMenu = () => {
    if (!contextMenu) return null;
    const count = contextMenu.targets.length;
    const label = count > 1 ? `${count} files` : pathBasename(contextMenu.targets[0] || '');
    const isUnstaged = contextMenu.group === 'unstaged';

    return (
      <ContextMenuPortal
        open
        x={contextMenu.x}
        y={contextMenu.y}
        onClose={closeContextMenu}
      >
        <div className="px-3 py-1 text-mini text-app-text-muted truncate max-w-70 border-b border-app-border mb-0.5">
          {label}
        </div>
        {count === 1 && (
          <button onClick={handleBatchOpen} className={POPOVER_ITEM}>
            <FileText size={13} className="text-app-text-muted flex-shrink-0" />
            Open Diff
          </button>
        )}
        {isUnstaged ? (
          <button onClick={handleBatchStage} className={POPOVER_ITEM}>
            <Plus size={13} className="text-green-500 flex-shrink-0" />
            Stage {count > 1 ? `${count} Files` : 'File'}
          </button>
        ) : (
          <button onClick={handleBatchUnstage} className={POPOVER_ITEM}>
            <Minus size={13} className="text-red-500 flex-shrink-0" />
            Unstage {count > 1 ? `${count} Files` : 'File'}
          </button>
        )}
        {isUnstaged && (
          <>
            <div className={POPOVER_DIVIDER} />
            <button onClick={handleBatchDiscard} className={POPOVER_ITEM_DANGER}>
              <Undo2 size={13} className="flex-shrink-0" />
              {count > 1 ? tr('git.discardMany', { count }) : tr('git.discardOne')}
            </button>
          </>
        )}
      </ContextMenuPortal>
    );
  };

  // The compact header IS the git section as an object: its menu carries the
  // header's own controls (toggle, pull, push, history, refresh) plus copying
  // the branch. Declared here, above the early returns, because it is a hook.
  const copy = useCopyWithToast();
  const headerHasData = !!gitStatus && !notGit;
  const sectionMenu = useObjectMenu({
    label: 'Git',
    testId: 'git-section-menu',
    enabled: compact,
    items: [
      { id: expanded ? 'collapse' : 'expand', label: tr(expanded ? 'objectMenu.collapse' : 'objectMenu.expand'), icon: expanded ? ChevronRight : ChevronDown, run: () => onToggle?.() },
      headerHasData && gitStatus!.behind > 0 && { id: 'pull', label: tr('git.pullN', { n: gitStatus!.behind }), icon: ArrowDown, run: handlePull, disabled: pulling, separated: true },
      headerHasData && gitStatus!.ahead > 0 && { id: 'push', label: tr('git.pushN', { n: gitStatus!.ahead }), icon: ArrowUp, run: handlePush, disabled: pushing },
      headerHasData && !!gitStatus!.lastCommit?.hash && { id: 'history', label: tr('git.history.title'), icon: History, run: () => setShowStoria(v => !v) },
      { id: 'refresh', label: tr('git.refreshAndFetch'), icon: RefreshCw, run: handleRefresh },
      headerHasData && !!gitStatus!.branch && { id: 'copy-branch', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(gitStatus!.branch), separated: true },
    ],
  });

  // In compact mode, show a minimal header even while loading/error/notGit
  // Non-compact early returns for loading/error
  if (!compact) {
    if (loading && !gitStatus) {
      // Come nel file explorer: quello che arriva è un ELENCO DI FILE, e uno
      // scheletro con le misure della riga vera (`px-2 py-[3px]`, glifo del
      // badge di stato) lo dice; un anello centrato prometteva solo attesa, e
      // la lista poi compariva di colpo.
      return (
        <SkeletonRows
          count={6}
          rowClassName={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-0.75`}
          glyph={14}
        />
      );
    }
    if (error) {
      if (notGit) {
        return (
          <div className="flex flex-col items-center justify-center py-8 gap-2">
            <GitBranch size={28} className="text-app-text-muted opacity-40" />
            <p className="text-app-text-muted text-compact">{tr('git.noRepoInitialized')}</p>
            <button
              onClick={handleInit}
              disabled={initializing}
              className="flex items-center gap-1.5 px-3 py-1.5 text-mini font-medium rounded bg-primary text-white hover:bg-primary-hover disabled:opacity-40 transition-colors mt-1"
            >
              {initializing ? (
                <Spinner size="sm" tone="current" />
              ) : (
                <GitBranch size={12} />
              )}
              Initialize Repository
            </button>
          </div>
        );
      }
      return (
        <div className="flex flex-col items-center justify-center py-4 gap-1">
          <p className="text-red-500 text-mini">{error}</p>
          <button onClick={loadStatus} className="text-mini text-primary hover:underline">Retry</button>
        </div>
      );
    }
    if (!gitStatus) return null;
  }

  // ── Compact mode (sidebar) — single render path, no layout shift ────
  if (compact) {
    const hasData = !!gitStatus && !notGit;
    const fileCount = gitStatus?.files.length ?? 0;
    return (
      <div data-testid="git-changes" className={`flex flex-col ${expanded ? 'h-full min-h-0' : ''}`}>
        {/* Header — two-part layout: left flexible, right fixed (no shift) */}
        <div
          {...sectionMenu.target}
          onClick={onToggle}
          // Stessa ancora della sezione Processi: un testid perche' l'etichetta
          // e' testo, e `aria-expanded` perche' questo e' un TOGGLE — chi lo
          // clicca alla cieca su una sezione gia' aperta la richiude.
          data-testid="project-sidebar-git"
          role="button"
          aria-expanded={expanded}
          className={`${sectionCard(expanded)} group/git`}
        >
          {/* Left: icon + label + chevron.
              `min-w-0` e non `flex-shrink-0`: con tutt'e due i gruppi
              incomprimibili la riga sforava di 58,6px a barra stretta
              (misurato a 160px, il minimo trascinabile) — il testo usciva
              semplicemente dal pannello. Ora l'etichetta tronca, e le icone
              restano perche' sono loro `flex-shrink-0`. */}
          <div className="flex items-center gap-2 min-w-0">
            {/* Nessun colore addosso: l'icona sta accanto a DUE cose che il colore ce
                l'hanno per dire qualcosa (la pastiglia col numero di modifiche, le
                frecce ahead/behind). Un blu sempre acceso non e uno stato, e
                toglie forza a quelli che lo sono — e le icone sorelle, File e
                Processi, non sono colorate. Muto resta solo il caso «non e un
                repo», che e un'informazione vera. */}
            <GitBranch size={14} className={`flex-shrink-0 ${notGit ? 'text-app-text-muted' : ''}`} />
            <span className={`truncate ${notGit ? 'text-app-text-muted' : ''}`}>Git</span>
            <ChevronRight size={12} className={`flex-shrink-0 transition-transform duration-fast text-app-text-tertiary ${expanded ? 'rotate-90' : ''}`} />
          </div>
          {/* Right: branch + badges + refresh */}
          {/* La propagazione si ferma solo sui CONTROLLI, non su tutto il
              gruppo. Fermarla sul contenitore rendeva morta anche l'aria fra un
              bottone e l'altro — e con essa il centro della riga, che e'
              esattamente dove un click atterra: la riga si dichiara cliccabile
              per tutta la sua larghezza (`cursor-pointer`) e per meta' non lo
              era. Misurato: a 224px il gruppo destro occupa da 64px a 199px su
              199, quindi il centro ci cade dentro. */}
          <div
            className="flex items-center gap-1 min-w-0 ml-auto"
            onClick={e => { if ((e.target as HTMLElement).closest('button')) e.stopPropagation(); }}
          >
            {hasData && (gitStatus!.folderUntracked ? (
              // Il ramo è del repo che ospita la cartella, non di lei. Qui
              // resta scritto ma non si apre: dal pannello di questa cartella,
              // un checkout cambierebbe il repo di sopra sotto ai piedi
              // dell'utente, e non c'e niente qui dentro che glielo fa capire.
              <span
                className="truncate max-w-27.5 text-app-text-muted cursor-default"
              >
                {gitStatus!.repoName ? `${gitStatus!.repoName} · ${gitStatus!.branch}` : gitStatus!.branch}
              </span>
            ) : (
              <button
                ref={branchBtnRef}
                data-testid="git-branch-button"
                onClick={(e) => { e.stopPropagation(); setShowBranches(!showBranches); }}
                className="flex items-center gap-0.5 min-w-0 hover:text-primary transition-colors text-app-text-muted"
              >
                <span className="truncate max-w-20">{gitStatus!.branch}</span>
                <ChevronDown size={10} className={`text-app-text-muted flex-shrink-0 transition-transform ${branchChevronReveal} ${showBranches ? 'rotate-180 !opacity-100' : ''}`} />
              </button>
            ))}
            {hasData && fileCount > 0 && (
              <span className="text-mini font-medium text-primary bg-primary/10 px-1.5 py-0.25 rounded-full" title={tr('names.changedFiles', { n: fileCount })}>
                {fileCount}
              </span>
            )}
            {hasData && gitStatus!.behind > 0 && (
              <button onClick={handlePull} disabled={pulling} className="flex items-center gap-0.5 px-1 py-0.25 rounded-full text-mini font-medium text-red-600 dark:text-red-400 bg-red-500/10 hover:bg-red-500/20 disabled:opacity-40 transition-colors" title={tr('names.pullCount', { n: gitStatus!.behind })}>
                {pulling ? <Spinner size="xs" tone="current" /> : <>↓{gitStatus!.behind}</>}
              </button>
            )}
            {hasData && gitStatus!.ahead > 0 && (
              <button onClick={handlePush} disabled={pushing} className="flex items-center gap-0.5 px-1 py-0.25 rounded-full text-mini font-medium text-green-600 dark:text-green-400 bg-green-500/10 hover:bg-green-500/20 disabled:opacity-40 transition-colors" title={tr('names.pushCount', { n: gitStatus!.ahead })}>
                {pushing ? <Spinner size="xs" tone="current" /> : <>↑{gitStatus!.ahead}</>}
              </button>
            )}
            {/* La cronologia: un popover, non una fascia nel pannello. Compare
                solo se c'e' una storia da mostrare — `lastCommit.hash` e' vuoto
                quando `git log -1` esce non-zero, cioe' su un repo senza
                commit, e un bottone che apre «Nessun commit» e' un bottone che
                promette e non da'. */}
            {hasData && gitStatus!.lastCommit?.hash && (
              <button
                ref={historyBtnRef}
                onClick={() => setShowStoria(v => !v)}
                aria-expanded={showStoria}
                data-testid="git-history-button"
                className={`w-5 h-5 inline-flex items-center justify-center rounded hover:bg-app-hover transition-colors flex-shrink-0 ${showStoria ? 'text-primary bg-primary/10' : 'text-app-text-tertiary'}`}
                title={tr('git.history.title')}
              >
                <History size={12} />
              </button>
            )}
            <button onClick={handleRefresh} className="w-5 h-5 coarse:w-11 coarse:h-11 inline-flex items-center justify-center rounded hover:bg-app-hover text-app-text-tertiary flex-shrink-0" title={tr('git.refreshAndFetch')}>
              <span className="inline-flex items-center justify-center w-2.5 h-2.5">
                {loading && !notGit ? <Spinner size="xs" tone="current" /> : <RefreshCw size={10} />}
              </span>
            </button>
          </div>
          {sectionMenu.menu}
        </div>

        {/* Expandable content */}
        {expanded && notGit && (
          <div className="px-3 py-2 flex items-center gap-2">
            <span className="text-mini text-app-text-muted">{tr('git.noRepo')}</span>
            <button
              onClick={handleInit}
              disabled={initializing}
              className="flex items-center gap-1 px-1.5 py-0.5 text-mini font-medium rounded bg-primary text-white hover:bg-primary-hover disabled:opacity-40 transition-colors"
            >
              {initializing ? (
                <Spinner size="xs" tone="current" />
              ) : (
                <GitBranch size={10} />
              )}
              Init
            </button>
          </div>
        )}
        {/* No status yet: the rows that are coming, not an empty floor under a
            header spinner that then grows a second time (panes:F11). */}
        {expanded && !hasData && !notGit && !error && <GitSectionSkeleton fileCount={3} />}
        {expanded && error && !notGit && (
          <div className="px-3 py-1">
            <p className="text-red-500 text-mini">{error}</p>
            <button onClick={loadStatus} className="text-mini text-primary hover:underline">Retry</button>
          </div>
        )}
        {expanded && hasData && (
          <>
            {gitStatus!.files.length === 0 ? (
              gitStatus!.folderUntracked ? (
                // Non è «pulito»: è che questa cartella, per il repo che la
                // contiene, non esiste ancora. Dirlo è l'unica cosa vera.
                <div className="px-3 py-3 text-center text-app-text-tertiary text-mini">
                  <AlertCircle size={14} className="mx-auto mb-1 opacity-40" />
                  <p>
                    {gitStatus!.repoName
                      ? tr('git.folderUntrackedIn', { repo: gitStatus!.repoName })
                      : tr('git.folderUntracked')}
                  </p>
                  {/* L'azione che scioglie la situazione, e va PRIMA di
                      qualunque cosa sui remote: finche non c'e un repo qui,
                      aggiungere un remote non ha nessun senso. */}
                  <button
                    onClick={handleInit}
                    disabled={initializing}
                    className="mt-2 inline-flex items-center gap-1 px-2 py-0.5 text-mini font-medium rounded bg-primary text-white hover:bg-primary-hover disabled:opacity-40 transition-colors"
                  >
                    {initializing ? <Spinner size="xs" tone="current" /> : <GitBranch size={10} />}
                    {tr('git.initHere')}
                  </button>
                </div>
              ) : (
              <div data-testid="git-clean-tree" className="px-3 py-3 text-center text-app-text-tertiary text-mini">
                <CheckCircle size={14} className="mx-auto mb-1 opacity-40" />
                {tr('git.cleanTree')}
              </div>
              )
            ) : (() => {
              // Split files into staged and unstaged groups
              const stagedFiles = gitStatus!.files.filter(f => isFileStaged(f.status));
              const unstagedFiles = gitStatus!.files.filter(f => hasUnstagedChanges(f.status));
              // Terzo gruppo, reso per PRIMO: è l'unico stato che blocca il
              // lavoro, e i suoi file non compaiono più nelle altre due liste.
              const conflictedFiles = gitStatus!.files.filter(f => isConflicted(f.status));

              const renderFileRow = (file: GitFile, group: 'staged' | 'unstaged' | 'conflicted') => {
                // The row itself is the shared component (`Git/ChangedFileList`):
                // what stays here is the gesture and the commands, which are
                // this panel's own.
                const row = rowFromGitFile(file, group);
                const isSelected = selectedFiles.has(file.path);
                return (
                  <div
                    key={`${group}-${file.path}`}
                    // `TREE_ROW_CARD`: incasso + raggio + hover in alpha, come
                    // ogni riga della colonna. Era full-bleed con `px-3` — due
                    // px in piu' del canonico e nessun rientro — cioe' una
                    // fascia sotto un'intestazione che e' una card.
                    className={`flex items-center gap-1.5 ${TREE_ROW_CARD} px-2 py-0.75 group/file cursor-pointer select-none ${
                      isSelected ? SELECTED_SURFACE : ''
                    }`}
                    title={fileTitle(file)}
                    // Ancore stabili: il `title` e il testo cambiano (rename,
                    // traduzioni, badge), il path no. Vedi anche il gemello in
                    // modalita piena.
                    data-git-file={file.path}
                    data-git-group={group}
                    onClick={(e) => handleFileSelect(file.path, group === 'conflicted' ? 'unstaged' : group, e)}
                    {...fileLongPress.handlers}
                    data-pressing={fileLongPress.pressed || undefined}
                    // «Tieni premuto» = lo STESSO menu del tasto destro. Il pannello git
                    // era di SOLA LETTURA su touch: stage, unstage e discard vivono qui
                    // dentro e in controlli che appaiono solo all'hover.
                    onContextMenu={(e) => handleContextMenu(e, file.path, group === 'conflicted' ? 'unstaged' : group)}
                  >
                    <ChangedFileMark row={row} />
                    <ChangedFilePath row={row} />
                    {/* Conteggio e azioni nello STESSO posto, impilati in una
                        cella di griglia: la colonna e larga quanto il piu largo
                        dei due e al passaggio del mouse si scambiano SENZA
                        spostare niente. Prima le azioni stavano in un blocco a
                        parte, sempre presente e solo trasparente: uno spazio
                        vuoto riservato su ogni riga per tutta la vita del
                        pannello. */}
                    <span className="ml-auto flex-shrink-0 grid grid-cols-1 grid-rows-1 items-center justify-items-end">
                      <span className="col-start-1 row-start-1 group-hover/file:invisible">
                        <ChangedFileCounts row={row} />
                      </span>
                      <span className="col-start-1 row-start-1 invisible group-hover/file:visible flex items-center gap-0.5">
                        {group === 'unstaged' && (
                          <button
                            onClick={(e) => handleDiscard(file.path, e)}
                            className="p-0.5 rounded hover:bg-app-hover"
                            title={tr('git.discardFileTitle')}
                          >
                            <Undo2 size={10} className="text-app-text-muted" />
                          </button>
                        )}
                        {group !== 'conflicted' && (
                          <button
                            onClick={(e) => group === 'staged' ? handleUnstage(file.path, e) : handleStage(file.path, e)}
                            className="p-0.5 rounded hover:bg-app-hover"
                            title={group === 'staged' ? tr('names.unstage') : tr('names.stage')}
                          >
                            {group === 'staged' ? <Minus size={10} className="text-red-500" /> : <Plus size={10} className="text-green-500" />}
                          </button>
                        )}
                      </span>
                    </span>
                  </div>
                );
              };

              return (
                <>
                  {/* Inline commit row — input + AI + commit all in one line */}
                  <div className="border-t border-app-border mx-1.5 px-2 py-1 flex items-end gap-1 flex-shrink-0">
                    <textarea
                      ref={commitBoxRef}
                      data-testid="commit-message-input"
                      value={commitMessage}
                      onChange={e => { setCommitMessage(e.target.value); setMsgSource(null); }}
                      rows={1}
                      placeholder="Message"
                      className="flex-1 min-w-0 resize-none px-1.5 py-0.5 text-mini leading-[16px] bg-app-hover dark:bg-app-bg border border-app-border-input rounded focus:outline-none focus:border-primary text-app-text-heading placeholder-app-text-faint"
                      onKeyDown={e => {
                        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          handleCommit();
                        }
                      }}
                    />
                    <button
                      onClick={handleGenerateMessage}
                      // Anche il ✨ ha bisogno di qualcosa in stage: descrive
                      // ciò che stai per committare, e senza indice non c'è
                      // niente da descrivere. Il bottone Commit accanto lo
                      // sapeva già; questo no, e rispondeva comunque.
                      disabled={generatingMsg || stagedFiles.length === 0}
                      className="p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 text-app-text-muted hover:text-primary transition-colors disabled:opacity-40 flex-shrink-0"
                      title={stagedFiles.length === 0 ? tr('git.commitMsg.nothingStaged') : tr('git.commitMsg.writeFromStaged')}
                    >
                      {generatingMsg ? (
                        <Spinner size="sm" />
                      ) : (
                        <Sparkles size={12} />
                      )}
                    </button>
                    <button
                      onClick={handleCommit}
                      disabled={committing || !commitMessage.trim() || stagedFiles.length === 0}
                      className="flex items-center gap-0.5 px-1.5 h-5.5 text-mini font-medium rounded bg-primary text-white hover:bg-primary-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex-shrink-0"
                      title={tr('names.commitStaged')}
                    >
                      {committing ? (
                        <Spinner size="xs" tone="current" />
                      ) : (
                        <GitCommit size={10} />
                      )}
                      <kbd className="kbd !text-white/50">{shortcut('\u21a9')}</kbd>
                    </button>
                  </div>
                  {/* Il commit rifiutato, con la ragione di git per esteso.
                      Resta lì finché non se ne prova un altro — non è un avviso
                      che passa, è lo stato in cui il pannello si trova. */}
                  {commitError && (
                    <div
                      data-testid="commit-error"
                      role="alert"
                      className="mx-2 mb-1 px-2 py-1 rounded border border-red-500/40 bg-red-500/10 text-mini leading-[14px] text-red-600 dark:text-red-400 flex items-start gap-1 flex-shrink-0"
                    >
                      <AlertCircle size={11} className="flex-shrink-0 mt-0.25" />
                      <span className="min-w-0 flex-1 break-words whitespace-pre-wrap font-mono">
                        {tr('git.commitFailed')} {commitError}
                      </span>
                      <button
                        onClick={() => setCommitError(null)}
                        className="flex-shrink-0 p-0.5 rounded hover:bg-red-500/20"
                        title={tr('git.dismiss')}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  )}
                  {/* Chi ha scritto. Solo quando NON è il modello: un ripiego
                      dai soli numeri è plausibile abbastanza da passare per una
                      descrizione, ed è esattamente per questo che va detto. */}
                  {msgSource === 'rules' && (
                    <div data-testid="commit-message-source" className="px-2 pb-1 text-mini text-app-text-muted flex-shrink-0">
                      {tr('git.msgFromRules')}
                    </div>
                  )}

                  {/* File lists — single Virtuoso scroll context */}
                  <CompactFileList
                    stagedFiles={stagedFiles}
                    unstagedFiles={unstagedFiles}
                    conflictedFiles={conflictedFiles}
                    stagedExpanded={stagedExpanded}
                    unstagedExpanded={unstagedExpanded}
                    onToggleStaged={() => setStagedExpanded(v => !v)}
                    onToggleUnstaged={() => setUnstagedExpanded(v => !v)}
                    onUnstageAll={handleUnstageAll}
                    onStageAll={handleStageAll}
                    stagingAll={stagingAll}
                    renderFileRow={renderFileRow}
                  />
                </>
              );
            })()}

            {/* Il piede se n'e' andato, ed e' la correzione che chiude una
                serie: Remotes e Cronologia competevano con la lista dei file
                per l'altezza di un pannello che di suo puo' scendere a 160px,
                e a perdere era sempre la cronologia — tagliata, schiacciata,
                senza aria. Ora stanno in due popover, che si clampano allo
                SCHERMO e non al pannello: non c'e' piu' niente da spartire.

                I remotes non hanno nemmeno bisogno di un posto nuovo: erano
                gia' dentro il popover del ramo (`BranchList`, che li elenca,
                li aggiunge e li toglie). Il piede ne era una SECONDA copia —
                due superfici per la stessa cosa, che e' peggio di ognuna delle
                due. La cronologia va sotto il bottone «⋯» accanto al ramo. */}
          </>
        )}

        {/* La cronologia, in un portale come il popover dei rami: dentro il
            pannello sarebbe tagliata dall'`overflow-hidden` dell'antenato, ed
            e' proprio la competizione per l'altezza del pannello che l'ha
            portata qui. Il tetto e' lo spazio sotto il bottone, non una misura
            fissa: vicino al bordo inferiore scorre invece di sfondare. */}
        {showStoria && createPortal(
          <div
            ref={historyPopRef}
            role="dialog"
            aria-label={tr('git.history.title')}
            data-testid="git-history-popover"
            className={`fixed w-64 overflow-hidden flex flex-col ${POPOVER_PANEL}`}
            style={{
              top: posHistory?.top ?? -9999,
              left: posHistory?.left ?? -9999,
              maxHeight: Math.min(posHistory?.maxHeight ?? 320, 320),
              zIndex: Z_POPOVER,
              // Nascosto per il solo fotogramma della misura, cosi' non
              // lampeggia mai nel posto sbagliato.
              visibility: posHistory ? 'visible' : 'hidden',
            }}
          >
            <div className="px-3 py-2 text-mini font-medium text-app-text-tertiary uppercase tracking-wider flex-shrink-0">
              Cronologia
            </div>
            <CommitHistory
              projectPath={projectPath}
              reloadKey={gitStatus?.lastCommit?.hash}
              variant="popover"
            />
          </div>,
          document.body,
        )}

        {/* Branch dropdown — portal to escape overflow-hidden */}
        {showBranches && createPortal(
          <div
            ref={branchDropdownRef}
            data-testid="git-branch-popover"
            className={`fixed w-52 overflow-y-auto overscroll-contain ${POPOVER_PANEL}`}
            style={{
              // Misurato e ribaltabile. Prima il tetto veniva dallo spazio
              // SOTTO il bottone: con le sezioni della barra collassate ne
              // restavano 33px, cioe' 21 di tetto contro un'intestazione di
              // lista da 24,5 — la tendina si apriva vuota.
              top: posRami?.top ?? -9999,
              left: posRami?.left ?? -9999,
              maxHeight: Math.min(posRami?.maxHeight ?? 220, 220),
              zIndex: Z_POPOVER,
              visibility: posRami ? 'visible' : 'hidden',
            }}
          >
            <BranchList
              projectPath={projectPath}
              onBranchSwitch={() => { loadStatus(); setShowBranches(false); }}
              remotes={remotes}
              onAddRemote={async (name, url) => {
                await gitApi.addRemote(projectPath, name, url);
                await loadRemotes();
              }}
              onRemoveRemote={async (name) => {
                await gitApi.removeRemote(projectPath, name);
                await loadRemotes();
              }}
            />
          </div>,
          document.body,
        )}
        {renderContextMenu()}
        {discardConfirm && (
          <DiscardConfirmDialog
            files={discardConfirm.files}
            untracked={untrackedAmong(discardConfirm.files)}
            onConfirm={() => executeDiscard(discardConfirm.files)}
            onCancel={() => setDiscardConfirm(null)}
          />
        )}
      </div>
    );
  }

  // ── Full mode (panel) ───────────────────────────────────────────────
  if (!gitStatus) return null;
  const fullStagedFiles = gitStatus.files.filter(f => isFileStaged(f.status));
  const fullUnstagedFiles = gitStatus.files.filter(f => hasUnstagedChanges(f.status));
  // Come in compatto: i conflitti sono un gruppo a sé, e senza questa riga —
  // ora che i due predicati li escludono — sparirebbero del tutto.
  const fullConflictedFiles = gitStatus.files.filter(f => isConflicted(f.status));

  const renderFullModeFileRow = (file: GitFile, group: 'staged' | 'unstaged') => {
    const row = rowFromGitFile(file, group);
    const isMultiSelected = selectedFiles.has(file.path);
    // Aperto QUI, non da qualche altra parte con lo stesso path: un file
    // aperto dalla cronologia accendeva la sua riga nella lista dei
    // cambiamenti, indicando una cosa che non era stata cliccata.
    // Aperto da QUESTA riga: path E gruppo. Un file `MM` sta in entrambe le
    // liste, e senza il gruppo un click su una accendeva anche l'altra —
    // indicando come «aperto» un diff che non era quello a schermo.
    const isDiffOpen = selectedFile === file.path
      && diffSource?.kind === 'worktree'
      && diffSource.group === group;
    return (
      <div
        key={`${group}-${file.path}`}
        // Stessa forma delle righe dell'albero dei file: la card, senza il suo
        // passo verticale. Vedi TREE_ROW_CARD.
        className={`flex items-center gap-2 ${TREE_ROW_CARD} px-2 py-1 cursor-pointer text-compact group select-none ${
          isMultiSelected ? SELECTED_SURFACE : isDiffOpen ? SELECTED_SURFACE_SOFT : ''
        }`}
        title={fileTitle(file)}
        data-git-file={file.path}
        data-git-group={group}
        onClick={(e) => handleFileSelect(file.path, group, e)}
        {...fileLongPress.handlers}
        data-pressing={fileLongPress.pressed || undefined}
        // «Tieni premuto» = lo STESSO menu del tasto destro. Il pannello git
        // era di SOLA LETTURA su touch: stage, unstage e discard vivono qui
        // dentro e in controlli che appaiono solo all'hover.
        onContextMenu={(e) => handleContextMenu(e, file.path, group)}
      >
        <ChangedFileMark row={row} />
        <ChangedFilePath row={row} />
        {/* Stessa cella condivisa della lista compatta: il conteggio lascia il
            posto alle azioni al passaggio del mouse, senza riservare spazio
            vuoto e senza far ballare la riga. */}
        <span className="ml-auto flex-shrink-0 grid grid-cols-1 grid-rows-1 items-center justify-items-end">
          <span className="col-start-1 row-start-1 group-hover:invisible">
            <ChangedFileCounts row={row} />
          </span>
          <span className="col-start-1 row-start-1 invisible group-hover:visible flex items-center gap-0.5">
            {group === 'unstaged' && (
              <button
                onClick={(e) => handleDiscard(file.path, e)}
                className="p-0.5 rounded hover:bg-app-hover"
                title={tr('git.discardFileTitle')}
              >
                <Undo2 size={12} className="text-app-text-muted" />
              </button>
            )}
            <button
              onClick={(e) => group === 'staged' ? handleUnstage(file.path, e) : handleStage(file.path, e)}
              className="p-0.5 rounded hover:bg-app-hover"
              title={group === 'staged' ? tr('names.unstage') : tr('names.stage')}
            >
              {group === 'staged' ? <Minus size={12} className="text-red-500" /> : <Plus size={12} className="text-green-500" />}
            </button>
          </span>
        </span>
      </div>
    );
  };

  // On the title's bar (`PaneCommands`): the branch with its commands, and which file the diff shows.
  const commands = (
    <div data-testid="git-bar-commands" className="flex items-center gap-1">
            <button
              ref={branchBtnRef}
              onClick={() => setShowBranches(!showBranches)}
              className="flex items-center gap-1.5 hover:bg-app-hover px-1.5 py-0.5 rounded transition-colors"
            >
              <GitBranch size={14} />
              <span className="text-compact font-semibold text-app-text-heading">{gitStatus.branch}</span>
              <ChevronDown size={10} className={`text-app-text-muted transition-transform ${showBranches ? 'rotate-180' : ''}`} />
            </button>
            <div className="flex items-center gap-1">
              <button
                onClick={handlePull}
                disabled={pulling}
                className="p-1 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors disabled:opacity-40"
                title={tr('names.pull')}
              >
                {pulling ? (
                  <Spinner size="sm" />
                ) : (
                  <ArrowDown size={14} />
                )}
              </button>
              <button
                onClick={handlePush}
                disabled={pushing}
                className="p-1 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors disabled:opacity-40"
                title={tr('names.push')}
              >
                {pushing ? (
                  <Spinner size="sm" />
                ) : (
                  <ArrowUp size={14} />
                )}
              </button>
              <button
                onClick={loadStatus}
                className="p-1 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors"
                title={tr('names.refresh')}
              >
                <RefreshCw size={12} />
              </button>
            </div>
    </div>
  );
  const shownDiff = selectedFile && (
            <div data-testid="diff-header" className="flex min-w-0 items-center gap-2">
              {/* Il file, col nome vecchio quando è un rename: senza, un file
                  rinominato si presenta come comparso dal nulla. */}
              <span className="max-w-[30cqw] truncate text-compact text-app-text-secondary">
                {(() => {
                  const v = gitStatus.files.find(f => f.path === selectedFile);
                  return v?.origPath ? `${v.origPath} → ${selectedFile}` : selectedFile;
                })()}
              </span>
              {/* Quale COPPIA sta a schermo. Diceva sempre «Originale (HEAD) |
                  Modificato (in lavorazione)»: falso su un file aperto dalla
                  cronologia (è il commit contro suo padre) e falso sotto
                  «Staged» (è HEAD contro l'INDICE). Ora l'etichetta esce dalle
                  estremità vere — stessa funzione che le sceglie. */}
              <div data-testid="diff-header-sides" className="flex items-center gap-2 whitespace-nowrap text-mini text-app-text-muted">
                {(() => {
                  if (!diffSource) return null;
                  const v = gitStatus.files.find(f => f.path === selectedFile);
                  const { left, right } = diffEndpoints(v ?? { path: selectedFile }, diffSource);
                  return <span>{endLabel(left)} | {endLabel(right)}</span>;
                })()}
              </div>
            </div>
  );

  return (
    <div data-testid="git-changes" className="under-chrome flex min-h-0 flex-1">
      <PaneCommands tiers={[620, 900]}>
        {(tier) => tier === 0 ? (
          <CommandsMenu testId="git-commands">
            <div className="flex flex-wrap items-center gap-2 px-3 py-2">{commands}{shownDiff}</div>
          </CommandsMenu>
        ) : <>{tier > 1 && shownDiff}{commands}</>}
      </PaneCommands>
      {/* Left: status panel */}
      <div className="w-70 flex-shrink-0 rule-below-bar border-r border-app-border flex flex-col overflow-hidden">
        {/* Changed files list */}
        <div className="under-chrome-scroll flex-1 min-h-0 overflow-y-auto">
          <div className="space-y-1.5 px-3 py-2">
          {gitStatus.lastCommit?.hash && (
            <div className="text-mini text-app-text-muted space-y-0.5">
              <div className="flex items-center gap-1 truncate">
                <Clock size={10} className="flex-shrink-0" />
                <span className="truncate">{gitStatus.lastCommit!.message}</span>
              </div>
              <div className="flex items-center gap-1">
                <User size={10} className="flex-shrink-0" />
                <span>{gitStatus.lastCommit!.author} · {gitStatus.lastCommit!.ago}</span>
              </div>
            </div>
          )}
          {(gitStatus.ahead > 0 || gitStatus.behind > 0) && (
            <div className="flex items-center gap-2 text-mini">
              {gitStatus.ahead > 0 && (
                <span className="text-green-600 dark:text-green-400">↑{gitStatus.ahead}</span>
              )}
              {gitStatus.behind > 0 && (
                <span className="text-red-600 dark:text-red-400">↓{gitStatus.behind}</span>
              )}
            </div>
          )}

          </div>
          {gitStatus.files.length === 0 ? (
            <div
              data-testid={gitStatus.folderUntracked ? 'git-folder-untracked' : 'git-clean-tree'}
              className="flex items-center justify-center py-8 text-app-text-tertiary text-compact"
            >
              <div className="text-center">
                <CheckCircle size={24} className="mx-auto mb-2 opacity-30" />
                <p>{gitStatus.folderUntracked
                  ? (gitStatus.repoName ? tr('git.folderUntrackedIn', { repo: gitStatus.repoName }) : tr('git.folderUntracked'))
                  : tr('git.cleanTree')}</p>
                <p className="text-mini mt-1 opacity-60">{tr('git.nothingToCommit')}</p>
              </div>
            </div>
          ) : (
            <>
              {/* Conflitti — primi, e senza Stage a un click */}
              {fullConflictedFiles.length > 0 && (
                <div className="border-t border-app-border">
                  <div className="flex items-center gap-1.5 px-2 py-1 select-none">
                    <AlertCircle size={11} className="text-red-500 flex-shrink-0" />
                    <span className="text-mini font-medium text-red-600 dark:text-red-400 uppercase tracking-wider">
                      Conflitti ({fullConflictedFiles.length})
                    </span>
                  </div>
                  {fullConflictedFiles.map(file => renderFullModeFileRow(file, 'unstaged'))}
                </div>
              )}

              {/* Staged files */}
              {fullStagedFiles.length > 0 && (
                <div className="border-t border-app-border">
                  <div className="flex items-center justify-between px-2 py-1 group/hdr select-none">
                    <button
                      onClick={() => setStagedExpanded(v => !v)}
                      className="flex items-center gap-1 text-mini font-medium text-app-text-tertiary uppercase tracking-wider hover:text-app-text-hover transition-colors"
                    >
                      {stagedExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                      Staged ({fullStagedFiles.length})
                    </button>
                    <button
                      onClick={handleUnstageAll}
                      className={`p-0.5 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors ${hdrReveal}`}
                      title={tr('names.unstageAll')}
                    >
                      <Minus size={10} />
                    </button>
                  </div>
                  {stagedExpanded && fullStagedFiles.map(file => renderFullModeFileRow(file, 'staged'))}
                </div>
              )}

              {/* Unstaged files */}
              {fullUnstagedFiles.length > 0 && (
                <div className="border-t border-app-border">
                  <div className="flex items-center justify-between px-2 py-1 group/hdr select-none">
                    <button
                      onClick={() => setUnstagedExpanded(v => !v)}
                      className="flex items-center gap-1 text-mini font-medium text-app-text-tertiary uppercase tracking-wider hover:text-app-text-hover transition-colors"
                    >
                      {unstagedExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                      Changes ({fullUnstagedFiles.length})
                    </button>
                    <button
                      onClick={handleStageAll}
                      disabled={stagingAll}
                      className={`p-0.5 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors disabled:opacity-40 ${hdrReveal}`}
                      title={tr('names.stageAll')}
                    >
                      {stagingAll ? <Spinner size="xs" /> : <Plus size={10} />}
                    </button>
                  </div>
                  {unstagedExpanded && fullUnstagedFiles.map(file => renderFullModeFileRow(file, 'unstaged'))}
                </div>
              )}
            </>
          )}

          {/* Niente sezione Remotes: li elenca, aggiunge e toglie gia'
              `BranchList` dentro il popover del ramo, in tutt'e due le viste.
              Averne due copie non era piu' comodo — era un posto in piu' in cui
              guardare, e uno in cui dimenticarsi di aggiornare l'altro. */}

          {/* Qui le righe si aprono: il DiffViewer sta nella colonna accanto,
              quindi si può mostrare il file com'era a QUEL commit senza
              passare per una tab, che una revisione non la sa portare.
              Stesso cancello della modalita' compatta: senza commit non c'e'
              una cronologia da offrire. */}
          {gitStatus.lastCommit?.hash && (
            <CommitHistory
              projectPath={projectPath}
              reloadKey={gitStatus.lastCommit.hash}
              onOpenFile={handleHistoryFileClick}
            />
          )}
        </div>
        {/* The commit box, at the foot of the column: the list above it scrolls under the bar */}
        {gitStatus.files.length > 0 && (
          <div className="flex-shrink-0 border-t border-app-border px-2 py-2 space-y-1.5">
            <div className="relative">
              <textarea
                ref={commitBoxRef}
                data-testid="commit-message-input"
                value={commitMessage}
                onChange={e => { setCommitMessage(e.target.value); setMsgSource(null); }}
                rows={2}
                placeholder="Commit message..."
                className="w-full px-2 py-1.5 pr-7 text-compact leading-[17px] bg-app-hover dark:bg-app-bg border border-app-border-input rounded resize-none focus:outline-none focus:border-primary text-app-text-heading placeholder-app-text-faint"
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    handleCommit();
                  }
                }}
              />
              <button
                onClick={handleGenerateMessage}
                disabled={generatingMsg || fullStagedFiles.length === 0}
                className="absolute top-1 right-1 p-0.5 rounded hover:bg-black/10 dark:hover:bg-white/10 text-app-text-muted hover:text-primary transition-colors disabled:opacity-40"
                title={fullStagedFiles.length === 0 ? tr('git.commitMsg.nothingStaged') : tr('git.commitMsg.writeFromStaged')}
              >
                {generatingMsg ? (
                  <Spinner size="sm" />
                ) : (
                  <Sparkles size={14} />
                )}
              </button>
            </div>
            {msgSource === 'rules' && (
              <div data-testid="commit-message-source" className="text-mini text-app-text-muted">
                {tr('git.msgFromRules')}
              </div>
            )}
            <button
              onClick={handleCommit}
              disabled={committing || !commitMessage.trim() || fullStagedFiles.length === 0}
              className="w-full flex items-center justify-center gap-1 px-2 py-1 text-mini font-medium rounded bg-primary text-white hover:bg-primary-hover disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              {committing ? (
                <Spinner size="xs" tone="current" />
              ) : (
                <GitCommit size={10} />
              )}
              Commit <kbd className="kbd !text-white/50">{shortcut('\u21a9')}</kbd>
            </button>
          </div>
        )}
      </div>

      {/* Right: diff viewer */}
      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
        {selectedFile ? (
          <>
            {/* I blocchi, quando il file ne ha più d'uno.
                Il cancello guarda la PROVENIENZA, non solo se il path è fra i
                file sporchi: questi bottoni agiscono sull'albero di ADESSO — e
                uno è Scarta, che non torna indietro — quindi sotto un diff di
                un commit passato non devono esserci. Il commento diceva già che
                non compaiono per un file di un commit; la condizione non lo
                controllava. */}
            <div className="under-chrome-strips flex-shrink-0">
            {(() => {
              if (diffSource?.kind !== 'worktree') return null;
              const voce = gitStatus.files.find(f => f.path === selectedFile);
              if (!voce) return null;
              return (
                <HunkActions
                  projectPath={projectPath}
                  file={selectedFile}
                  // Il lato del GRUPPO da cui si e' cliccato: sotto «Staged» i
                  // blocchi da elencare sono quelli da togliere, non quelli
                  // fuori dall'indice. I conflitti non hanno un lato su cui
                  // agire per blocco, quindi si lascia indovinare.
                  side={diffSource.group === 'conflicted' ? undefined : diffSource.group}
                  // `?? ''`: senza commit — repo appena inizializzato, o cartella
                  // che non è un repo — non c'è un hash da cui ripartire, e la
                  // chiave vale la stringa vuota invece di far esplodere la resa.
                  reloadKey={`${gitStatus.lastCommit?.hash ?? ''}:${voce.status}:${voce.unstaged?.added ?? 0}-${voce.unstaged?.removed ?? 0}`}
                  // Si rientra nello STESSO gruppo: senza, applicare un blocco
                  // da «Staged» riapriva il diff come se fosse «Changes», e la
                  // striscia si rileggeva su un altro lato.
                  onApplied={() => { loadStatus(); handleFileClick(selectedFile, diffSource.group); }}
                />
              );
            })()}
            </div>
            <div className="flex-1 overflow-hidden">
              {loadingDiff ? (
                <div className="flex items-center justify-center h-full">
                  <Spinner size="md" />
                </div>
              ) : diffBlock ? (
                // Un cartello invece di un diff sbagliato. Il caso «troppo
                // grande» prima si presentava come una CANCELLAZIONE integrale,
                // che è la bugia peggiore possibile davanti a un pulsante
                // Scarta.
                <div
                  data-testid={diffBlock.kind === 'binary' ? 'diff-binary' : 'diff-too-large'}
                  className="flex items-center justify-center h-full px-6 text-center"
                >
                  <div className="text-compact text-app-text-tertiary">
                    {diffBlock.kind === 'binary'
                      ? 'File binario: git non ne fa un diff testuale.'
                      : 'File troppo grande per il confronto affiancato (oltre 100 KB).'}
                  </div>
                </div>
              ) : (
                <DiffViewer
                  originalContent={originalContent}
                  modifiedContent={modifiedContent}
                  filename={selectedFile}
                  darkMode={darkMode}
                />
              )}
            </div>
          </>
        ) : (
          <div className="flex items-center justify-center h-full text-app-text-tertiary text-prose">
            <div className="text-center">
              <GitBranch size={32} className="mx-auto mb-2 opacity-30" />
              <p>{tr('git.selectFile')}</p>
            </div>
          </div>
        )}
      </div>

      {/* Branch dropdown — portal to escape overflow-hidden */}
      {showBranches && createPortal(
        <div
          ref={branchDropdownRef}
          data-testid="git-branch-popover"
          className={`fixed w-56 overflow-y-auto overscroll-contain ${POPOVER_PANEL}`}
          style={{
            // Stesso posizionatore della variante compatta: misura, ribalta,
            // e il tetto e' quello del lato scelto.
            top: posRami?.top ?? -9999,
            left: posRami?.left ?? -9999,
            maxHeight: Math.min(posRami?.maxHeight ?? 320, 320),
            zIndex: Z_POPOVER,
            visibility: posRami ? 'visible' : 'hidden',
          }}
        >
          <BranchList
            projectPath={projectPath}
            onBranchSwitch={() => { loadStatus(); setSelectedFile(null); setShowBranches(false); }}
            remotes={remotes}
            onAddRemote={async (name, url) => {
              await gitApi.addRemote(projectPath, name, url);
              await loadRemotes();
            }}
            onRemoveRemote={async (name) => {
              await gitApi.removeRemote(projectPath, name);
              await loadRemotes();
            }}
          />
        </div>,
        document.body,
      )}
      {renderContextMenu()}
      {discardConfirm && (
        <DiscardConfirmDialog
          files={discardConfirm.files}
          untracked={untrackedAmong(discardConfirm.files)}
          onConfirm={() => executeDiscard(discardConfirm.files)}
          onCancel={() => setDiscardConfirm(null)}
        />
      )}
    </div>
  );
}

// ── Discard confirmation dialog ──────────────────────────────────────

/**
 * Scartare non e' una cosa sola, e il dialogo lo deve dire.
 *
 * Su un file TRACCIATO lo scarto e' `git checkout --`: le modifiche non
 * committate spariscono e non torna indietro niente. Su un file NON TRACCIATO
 * git non ha nessuna copia, quindi il server lo sposta nel cestino di sistema
 * (server/lib/trash.ts) e da li' si rimette a posto. Sono due esiti opposti
 * dietro lo stesso bottone: l'avviso unico «verranno buttate per sempre» era
 * falso per meta' dei casi, e il falso stava dalla parte che spaventa.
 */
function DiscardConfirmDialog({ files, untracked, onConfirm, onCancel }: { files: string[]; untracked: string[]; onConfirm: () => void; onCancel: () => void }) {
  const tr = useT();
  const fileNames = files.map(f => {
    const parts = f.split('/');
    return parts[parts.length - 1];
  });
  const notTracked = untracked.length;
  const tracciati = files.length - notTracked;

  return (
    <ConfirmDialog
      title={tr('git.discardTitle')}
      confirmLabel={tr('git.discardAction')}
      onConfirm={onConfirm}
      onCancel={onCancel}
    >
      {tracciati > 0 && <p className="mb-3">{tr('git.discardWarning')}</p>}
      {notTracked > 0 && (
        <p className="mb-3">
          {notTracked === files.length
            ? tr('git.discardUntrackedOnly')
            : tr('git.discardUntrackedSome').replace('{n}', String(notTracked))}
        </p>
      )}
      <div className="bg-app-hover rounded px-3 py-2 max-h-30 overflow-y-auto">
        {files.length === 1 ? (
          <span className="font-mono">{fileNames[0]}</span>
        ) : (
          <ul className="space-y-0.5">
            {fileNames.map((name, i) => (
              <li key={i} className="font-mono">{name}</li>
            ))}
          </ul>
        )}
      </div>
    </ConfirmDialog>
  );
}

// ── Compact file list — single Virtuoso, no nested scrollbars ────────

type CompactItem =
  | { type: 'staged-header' }
  | { type: 'unstaged-header' }
  | { type: 'conflicted-header' }
  | { type: 'file'; file: GitFile; group: 'staged' | 'unstaged' | 'conflicted' }
;

interface CompactFileListProps {
  stagedFiles: GitFile[];
  unstagedFiles: GitFile[];
  conflictedFiles: GitFile[];
  stagedExpanded: boolean;
  unstagedExpanded: boolean;
  onToggleStaged: () => void;
  onToggleUnstaged: () => void;
  onUnstageAll: () => void;
  onStageAll: () => void;
  stagingAll: boolean;
  renderFileRow: (file: GitFile, group: 'staged' | 'unstaged' | 'conflicted') => React.ReactNode;
}

function CompactFileList({
  stagedFiles, unstagedFiles, conflictedFiles,
  stagedExpanded, unstagedExpanded,
  onToggleStaged, onToggleUnstaged,
  onUnstageAll, onStageAll, stagingAll,
  renderFileRow,
}: CompactFileListProps) {
  const tr = useT();
  // Stessa regola dei header in modalita' piena: vedi `hdrReveal` in GitChanges.
  const hdrReveal = useHoverReveal('hdr', { touch: 'shown' });
  // Build flat item list: headers + files + remotes
  const items = useMemo<CompactItem[]>(() => {
    const list: CompactItem[] = [];
    // I conflitti in cima: non c'è niente da mettere in stage finché ci sono.
    if (conflictedFiles.length > 0) {
      list.push({ type: 'conflicted-header' });
      for (const f of conflictedFiles) list.push({ type: 'file', file: f, group: 'conflicted' });
    }
    if (stagedFiles.length > 0) {
      list.push({ type: 'staged-header' });
      if (stagedExpanded) {
        for (const f of stagedFiles) list.push({ type: 'file', file: f, group: 'staged' });
      }
    }
    if (unstagedFiles.length > 0) {
      list.push({ type: 'unstaged-header' });
      if (unstagedExpanded) {
        for (const f of unstagedFiles) list.push({ type: 'file', file: f, group: 'unstaged' });
      }
    }
    return list;
  }, [stagedFiles, unstagedFiles, conflictedFiles, stagedExpanded, unstagedExpanded]);

  // For small lists, use simple overflow scroll — no Virtuoso overhead
  if (items.length <= 200) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto">
        {renderItems()}
      </div>
    );
  }

  // For large lists, single Virtuoso — one scrollbar
  return (
    <div className="flex-1 min-h-0 overflow-hidden">
      <Virtuoso
        style={{ height: '100%' }}
        totalCount={items.length}
        itemContent={i => renderItem(items[i])}
      />
    </div>
  );

  function renderItems() {
    return items.map((item, i) => <div key={i}>{renderItem(item)}</div>);
  }

  function renderItem(item: CompactItem) {
    switch (item.type) {
      case 'conflicted-header':
        return (
          <div>
            <div className="flex items-center gap-1.5 px-3 py-1 select-none">
              <AlertCircle size={11} className="text-red-500 flex-shrink-0" />
              <span className="text-mini font-medium text-red-600 dark:text-red-400 uppercase tracking-wider">
                Conflitti ({conflictedFiles.length})
              </span>
            </div>
          </div>
        );
      case 'staged-header':
        return (
          <div>
            <div className="flex items-center justify-between px-3 py-1 group/hdr select-none">
              <button
                onClick={onToggleStaged}
                className="flex items-center gap-1 text-mini font-medium text-app-text-tertiary uppercase tracking-wider hover:text-app-text-hover transition-colors"
              >
                {stagedExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                Staged ({stagedFiles.length})
              </button>
              <button
                onClick={onUnstageAll}
                className={`p-0.5 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors ${hdrReveal}`}
                title={tr('names.unstageAll')}
              >
                <Minus size={10} />
              </button>
            </div>
          </div>
        );
      case 'unstaged-header':
        return (
          <div>
            <div className="flex items-center justify-between px-3 py-1 group/hdr select-none">
              <button
                onClick={onToggleUnstaged}
                className="flex items-center gap-1 text-mini font-medium text-app-text-tertiary uppercase tracking-wider hover:text-app-text-hover transition-colors"
              >
                {unstagedExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
                Changes ({unstagedFiles.length})
              </button>
              <button
                onClick={onStageAll}
                disabled={stagingAll}
                className={`p-0.5 rounded hover:bg-app-hover text-app-text-tertiary hover:text-app-text-hover transition-colors disabled:opacity-40 ${hdrReveal}`}
                title={tr('names.stageAll')}
              >
                {stagingAll ? <Spinner size="xs" /> : <Plus size={10} />}
              </button>
            </div>
          </div>
        );
      case 'file':
        return renderFileRow(item.file, item.group);
    }
  }
}

// ── Helper components ──────────────────────────────────────────────────
