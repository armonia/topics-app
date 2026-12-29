import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Search, X, ArrowLeft } from 'lucide-react';
import { filesApi } from '../../lib/api';
import {
  MODAL_PANEL, MODAL_OVERLAY,
  MODAL_PAGE_CONTAINER, MODAL_PAGE_PANEL, MODAL_PAGE_INSET,
} from '@/lib/modalStyles';
import { dialogWidthCss } from '@/lib/popoverStyles';
import { useMobile } from '@/hooks/useMobile';
import { useModalDialog } from '@/hooks/useModalDialog';
import { useExitGhost } from '@/lib/exitGhost';
import { shortcut } from '@/lib/shortcutLabel';
import { SELECTED_SURFACE } from '@/lib/selectionStyles';
import { Spinner } from '../Shared/Spinner';
import { useT } from '@/hooks/useT';
import '../../lib/i18n-code-words';

/**
 * FileSearch: the TEXT of the files, in the project in front and the open ones
 * (⇧⌘F, and ⌘F where a pane has no search of its own). Files by NAME are the
 * field's (⌘P, `Shared/FieldOver`).
 */

interface SearchResult {
  /** Radice del progetto a cui appartiene questa riga. */
  project: string;
  /** Path relativo alla radice. */
  file: string;
  /** Riga trovata . */
  line?: string;
  lineNumber?: number;
  match?: string;
}

interface FileSearchProps {
  /** Progetto a fuoco per primo, poi gli altri aperti. Mai vuoto. */
  projectPaths: string[];
  onOpenFile?: (path: string, lineNumber?: number) => void;
  onClose: () => void;
  /** What to look for as soon as it opens. */
  initialQuery?: string;
}

export function FileSearch({ projectPaths, onOpenFile, onClose, initialQuery = '' }: FileSearchProps) {
  useProjectNames();
  const tr = useT();
  const [query, setQuery] = useState(initialQuery);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [truncated, setTruncated] = useState(false);
  const [failed, setFailed] = useState(false);
  // The roots that did NOT answer, while others did. Partial results with no
  // sign are the same lie as calling a network error "no results", only harder
  // to catch: the group headers name the projects that DID answer, so the
  // missing one leaves no trace at all.
  const [failedRoots, setFailedRoots] = useState<string[]>([]);
  const [useRegex, setUseRegex] = useState<boolean>(false);
  const [caseSensitive, setCaseSensitive] = useState<boolean>(false);
  const [selectedIdx, setSelectedIdx] = useState(-1);
  const [regexError, setRegexError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const resultRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Il perimetro è stabile per tutta l'apertura: se l'utente cambia tab mentre
  // cerca, la lista sotto le mani non deve cambiare da sé.
  const projects = useMemo(() => projectPaths.filter(Boolean), [projectPaths]);
  const multi = projects.length > 1;

  // Escape chiude, il Tab resta dentro, il focus torna da dove è partito.
  const panelRef = useRef<HTMLDivElement>(null);
  useModalDialog({ onClose, panelRef, initialFocusRef: inputRef });
  // The host unmounts the search to close it; the veil and the card fade out
  // as an inert copy (lib/exitGhost, MOTION-04), like the palette.
  const overlayRef = useRef<HTMLDivElement>(null);
  useExitGhost(overlayRef, true, 'modal');

  // Monotonic request token: a SLOWER earlier query (broad pattern, many
  // matches) resolving after a faster later one must not overwrite the newer
  // results — the input showed the new query with the old query's matches and
  // nothing re-corrected it until the user typed again.
  const searchSeqRef = useRef(0);


  const doSearch = useCallback(async (q: string) => {
    const seq = ++searchSeqRef.current;
    setRegexError(null);
    setTruncated(false);
    setFailed(false);
    setFailedRoots([]);
    if (!q.trim()) {
      setResults([]);
      return;
    }
    if (useRegex) {
      try { new RegExp(q); } catch (e: unknown) { setRegexError((e instanceof Error && e.message) || tr('files.search.badRegex')); setResults([]); return; }
    }
    setLoading(true);
    try {
      // Un progetto lento non deve tenere in ostaggio gli altri: si chiede a
      // tutti insieme e si tiene ciò che risponde. `allSettled` e non `all` —
      // con `all` un solo progetto sparito (cartella rimossa, permessi) faceva
      // sparire TUTTI i risultati.
      const settled = await Promise.allSettled(projects.map(async (root): Promise<SearchResult[]> => {
        const data = await filesApi.search(root, q, useRegex, caseSensitive);
        if ((data as { truncated?: boolean }).truncated) setTruncated(true);
        return data.results.map((r) => ({ project: root, file: r.file, line: r.line, lineNumber: r.lineNumber, match: r.match }));
      }));
      if (seq !== searchSeqRef.current) return; // stale — a newer search ran
      if (settled.every((s) => s.status === 'rejected')) setFailed(true);
      else setFailedRoots(projects.filter((_, i) => settled[i]?.status === 'rejected'));
      const merged = settled.flatMap((s) => (s.status === 'fulfilled' ? s.value : []));
      setResults(merged);
    } catch {
      if (seq !== searchSeqRef.current) return;
      setFailed(true);
      setResults([]);
    } finally {
      if (seq === searchSeqRef.current) setLoading(false);
    }
  }, [projects, useRegex, caseSensitive, tr]);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(query), 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [query, doSearch]);

  // Reset selection when results change
  useEffect(() => { setSelectedIdx(-1); }, [results]);

  const openResult = useCallback((r: SearchResult) => {
    onOpenFile?.(`${r.project}/${r.file}`, r.lineNumber);
    onClose();
  }, [onOpenFile, onClose]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIdx(prev => {
        const next = Math.min(prev + 1, results.length - 1);
        resultRefs.current[next]?.scrollIntoView({ block: 'nearest' });
        return next;
      });
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIdx(prev => {
        const next = Math.max(prev - 1, 0);
        resultRefs.current[next]?.scrollIntoView({ block: 'nearest' });
        return next;
      });
      return;
    }
    if (e.key === 'Enter' && selectedIdx >= 0 && selectedIdx < results.length) {
      e.preventDefault();
      openResult(results[selectedIdx]);
    }
  };

  const highlightMatch = (line: string, match: string) => {
    if (!match) return line;
    try {
      const flags = caseSensitive ? 'g' : 'gi';
      const regex = useRegex ? new RegExp(match, flags) : new RegExp(match.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      const parts = line.split(regex);
      const matches = line.match(regex);
      if (!matches) return line;
      return parts.reduce((acc: (string | React.ReactElement)[], part, i) => {
        acc.push(part);
        if (i < matches.length) {
          acc.push(<span key={i} className="bg-yellow-300/60 dark:bg-yellow-500/40 rounded-sm px-0.5">{matches[i]}</span>);
        }
        return acc;
      }, []);
    } catch {
      return line;
    }
  };

  // Raggruppamento: per progetto (solo se più d'uno) e poi per file, così due
  // file omonimi in due progetti diversi restano distinguibili.
  const grouped = useMemo(() => {
    const out: Array<{ key: string; project: string; file: string; rows: SearchResult[] }> = [];
    const index = new Map<string, number>();
    for (const r of results) {
      // `\u0000` scritto come ESCAPE, non come byte: un NUL letterale nel
      // sorgente rende il file invisibile a `grep -r` (che lo tratta come
      // binario) e fa fallire il presidio `check:nul`. Il valore a runtime è lo
      // stesso — serve un separatore che non possa comparire in un percorso.
      const key = `${r.project}\u0000${r.file}`;
      const at = index.get(key);
      if (at === undefined) {
        index.set(key, out.length);
        out.push({ key, project: r.project, file: r.file, rows: [r] });
      } else {
        out[at].rows.push(r);
      }
    }
    return out;
  }, [results]);

  const scopeLabel = multi
    ? `${projects.length} progetti`
    : getProjectLabel(projects[0] ?? '') || 'files';

  const { isMobile } = useMobile();

  /* Gli interruttori sono gli STESSI nei due posti: cambia dove atterrano e
     quanto sono alti. Un dito vuole 44px, un puntatore no, e scrivere due volte
     gli stessi bottoni li farebbe divergere alla prima modifica. */
  const btn = isMobile ? 'px-3 h-11 text-prose' : 'px-1.5 py-0.5 text-mini';
  /* Una riga di risultato e' un bersaglio: `py-1` la teneva a ~22px, cioe' meta'
     dei 44 sotto i quali un dito non centra piu' quello che vede. */
  const rowPad = isMobile ? 'py-3 min-h-11' : 'py-1';
  const modeControls = (
    <>
        <button
          onClick={() => setCaseSensitive(v => !v)}
          className={`${btn} ${isMobile ? 'w-11 justify-center flex items-center' : ''} font-mono rounded border flex-shrink-0 ${caseSensitive ? 'border-primary text-primary bg-primary/10' : 'border-app-spinner text-app-text-muted'}`}
          title={tr('names.caseSensitive')}
        >
          Aa
        </button>
        <button
          onClick={() => setUseRegex(v => !v)}
          className={`${btn} ${isMobile ? 'w-11 justify-center flex items-center' : ''} font-mono rounded border flex-shrink-0 ${useRegex ? 'border-primary text-primary bg-primary/10' : 'border-app-spinner text-app-text-muted'}`}
          title={tr('names.useRegex')}
        >
          .*
        </button>
    </>
  );

  return (
    <div
      ref={overlayRef}
      data-testid="file-search"
      data-page={isMobile ? 'true' : undefined}
      // `MODAL_OVERLAY`, top-aligned: the veil was written by hand here and was
      // the one dialog veil that landed at full opacity on its first frame.
      className={isMobile
        ? MODAL_PAGE_CONTAINER
        : `${MODAL_OVERLAY} !items-start pt-[10vh]`}
      onClick={isMobile ? undefined : onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={tr('fileSearch.dialogSearch')}
        className={isMobile
          ? MODAL_PAGE_PANEL
          : `shrink-0 max-h-[70vh] ${MODAL_PANEL} flex flex-col`}
        onClick={e => e.stopPropagation()}
        style={isMobile ? MODAL_PAGE_INSET : { width: dialogWidthCss('form') }}
      >
        {/* Search input.
            Su mobile questa riga porta SOLO indietro + campo. Gli interruttori
            scendono sotto: a 320px la riga sola dovrebbe reggere icona, campo,
            due bottoni di modo, «Aa», «.*» e la X, e il campo si schiacciava a
            una manciata di pixel. */}
        <div className="flex items-center gap-2 px-3 py-2 border-b border-app-border">
          {isMobile ? (
            <button
              onClick={onClose}
              aria-label={tr('common.close')}
              className="w-11 h-11 -ml-2 flex items-center justify-center flex-shrink-0 text-app-text-muted"
            >
              <ArrowLeft size={20} />
            </button>
          ) : (
            <Search size={16} className="text-app-text-muted flex-shrink-0" />
          )}
          <input data-sole-field=""
            ref={inputRef}
            // Ancora stabile per chi guarda da fuori. Il `placeholder` non lo è:
            // è testo, e per giunta testo che cambia col MODO e con lo scope
            // («Apri un file in X…» / «Cerca in X…»). Tre spec lo usavano come
            // locator quando era ancora inglese — `input[placeholder*="Search"]`
            // — e sono diventate rosse alla traduzione, dicendo «element(s) not
            // found» su un input che c'era eccome.
            data-testid="file-search-input"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={tr('fileSearch.placeholderSearch', { scope: scopeLabel })}
            /* Vedi CommandPalette: 44px di bersaglio, e 16px di testo perche'
               sotto quella misura iOS zooma la pagina al primo tocco. */
            className={`flex-1 bg-transparent text-app-text-heading placeholder-app-text-faint ${
              isMobile ? 'h-11 text-title' : 'text-body-lg leading-5'
            }`}
          />
          {!isMobile && modeControls}
          {!isMobile && (
            <button onClick={onClose} className="text-app-text-muted hover:text-app-text-hover" aria-label={tr('common.close')}>
              <X size={16} />
            </button>
          )}
        </div>
        {/* La seconda riga esiste solo a schermo stretto: e' lo spazio che la
            riga del campo non aveva. */}
        {isMobile && (
          <div className="flex items-center gap-2 px-3 py-2 border-b border-app-border flex-shrink-0">
            {modeControls}
          </div>
        )}

        {/* Results */}
        <div className="flex-1 overflow-y-auto">
          {loading && (
            <div className="flex items-center justify-center py-4">
              <Spinner size="sm" />
            </div>
          )}
          {regexError && !loading && (
            <div data-testid="regex-error" className="text-center text-red-400 text-compact leading-4 py-4 px-3">{regexError}</div>
          )}
          {/* Un errore di rete NON è «nessun risultato»: dirlo uguale insegna
              che la cosa cercata non c'è, che è la bugia peggiore per una
              ricerca. */}
          {failed && !loading && !regexError && (
            <div data-testid="file-search-error" className="text-center text-red-400 text-compact leading-4 py-6 px-3">
              {tr('fileSearch.failed')}
            </div>
          )}
          {/* Some roots answered and some did not: the results are PARTIAL and
              the missing ones get named. Without this line a project that has
              nothing to show and a project that never answered look the same. */}
          {failedRoots.length > 0 && !loading && !regexError && !failed && (
            <div data-testid="file-search-partial" className="px-3 py-2 text-mini text-amber-400 border-b border-app-border">
              {tr('fileSearch.partialFailure', { projects: failedRoots.map((r) => getProjectLabel(r)).join(', ') })}
            </div>
          )}
          {/* No project to search in: said here, where the person looked,
              instead of a shortcut that opened nothing. */}
          {projects.length === 0 && (
            <div data-testid="file-search-no-project" className="text-center text-app-text-muted text-compact leading-4 py-6 px-3">{tr('fileSearch.noProject', { keys: shortcut('P', { shift: true }) })}</div>
          )}
          {projects.length > 0 && !loading && !regexError && !failed && query && results.length === 0 && (
            <div className="text-center text-app-text-muted text-compact leading-4 py-6">{tr('fileSearch.noResults')}</div>
          )}
          {!loading && (() => {
            let flatIdx = 0;
            return grouped.map((g) => (
              <div key={g.key} className="border-b border-app-border-subtle last:border-b-0">
                <div className="px-3 py-1 text-mini font-medium text-app-text-secondary bg-app-inset sticky top-0 flex items-center gap-1.5">
                  <span className="truncate">{g.file}</span>
                  {multi && (
                    <span className="text-app-text-muted flex-shrink-0">· {getProjectLabel(g.project)}</span>
                  )}
                </div>
                {g.rows.map((r, i) => {
                  const idx = flatIdx++;
                  return (
                    <button
                      key={`${r.lineNumber}-${i}`}
                      ref={el => { resultRefs.current[idx] = el; }}
                      onClick={() => openResult(r)}
                      className={`w-full text-left px-3 ${rowPad} flex items-start gap-2 transition-colors ${
                        idx === selectedIdx ? SELECTED_SURFACE : 'hover:bg-app-hover'
                      }`}
                    >
                      <span className="text-mini text-app-text-muted font-mono w-8 text-right flex-shrink-0 mt-0.5">
                        {r.lineNumber}
                      </span>
                      <span className="text-compact leading-4 text-app-text-body font-mono truncate">
                        {highlightMatch((r.line ?? '').trim(), r.match ?? '')}
                      </span>
                    </button>
                  );
                })}
              </div>
            ));
          })()}
          {/* Troncato dal SERVER (timeout del grep) o dal nostro tetto: sono due
              cose diverse e vanno dette diverse. */}
          {!loading && truncated && (
            <div className="text-center text-amber-500 text-mini py-2">
              {tr('fileSearch.truncated')}
            </div>
          )}
          {!loading && !truncated && results.length >= 100 && (
            <div className="text-center text-app-text-muted text-mini py-2">{tr('fileSearch.first100')}</div>
          )}
        </div>
      </div>
    </div>
  );
}
