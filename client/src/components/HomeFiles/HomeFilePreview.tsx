/**
 * What the selected file looks like, beside the list: the picture itself, the
 * first page the system draws, or the first lines of a text. A file that may
 * hold keys shows nothing until somebody asks for it.
 */
import { useEffect, useRef, useState } from 'react';
import { FileText, FolderOpen, LockKeyhole, MessageSquarePlus, Trash2 } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Spinner } from '../Shared/Spinner';
import { getFileIconDef } from '../../lib/fileIcons';
import { getMediaType } from '../Editor/fileMedia';
import type { HomeEntry } from '../../../../shared/home-files';
import { homeFilesApi, codeOf, sizeLabel, whenLabel } from '../../lib/homeFiles';

type Look = { kind: 'image'; url: string } | { kind: 'text'; text: string } | { kind: 'secret' } | { kind: 'none' };

/** Arrowing down a list asks for the file one stops on, not for each one passed. */
const SETTLE_MS = 90;
const LINES = 60;
/** A bigger picture is drawn small by the system instead of travelling whole. */
const PICTURE_MAX = 4_000_000;
const BROWSER_PICTURES = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i;

/** The first lines, as a page of paper: nobody reads a whole file here. */
const head = (text: string): string => text.split('\n', LINES).join('\n').slice(0, 6_000);

async function lookOf(entry: Pick<HomeEntry, 'name' | 'size'>, path: string, signal: AbortSignal): Promise<Look> {
  if (BROWSER_PICTURES.test(entry.name) && entry.size <= PICTURE_MAX) {
    return { kind: 'image', url: URL.createObjectURL(await homeFilesApi.raw(path, signal)) };
  }
  if (getMediaType(entry.name) === 'text') {
    try { return { kind: 'text', text: head((await homeFilesApi.text(path, false, signal)).content) }; } catch (error) {
      if (!['not_text', 'too_large'].includes(codeOf(error))) throw error;
    }
  }
  const drawn = await homeFilesApi.thumbnail(path, signal);
  return drawn ? { kind: 'image', url: URL.createObjectURL(drawn) } : { kind: 'none' };
}

/** What the file looks like once the selection rests on it. `null`: still being read. */
function useLook(entry: HomeEntry | null, path: string): Look | null {
  const [found, setFound] = useState<{ of: string; look: Look } | null>(null);
  const of = entry && entry.kind === 'file' && !entry.secret ? `${path}\n${entry.mtime}` : null;
  const wanted = useRef(entry);
  useEffect(() => { wanted.current = entry; });
  useEffect(() => {
    if (!of) return;
    const abort = new AbortController();
    let url: string | null = null;
    const timer = setTimeout(() => {
      lookOf(wanted.current!, path, abort.signal).then((look) => {
        if (look.kind === 'image') url = look.url;
        if (abort.signal.aborted) { if (url) URL.revokeObjectURL(url); return; }
        setFound({ of, look });
      }, (error: unknown) => { if (!abort.signal.aborted) setFound({ of, look: { kind: codeOf(error) === 'secret_file' ? 'secret' : 'none' } }); });
    }, SETTLE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [of, path]);
  if (!of) return { kind: 'none' };
  return found?.of === of ? found.look : null;
}

interface HomeFilePreviewProps {
  entries: readonly HomeEntry[];
  /** The path of the only one selected. */
  path: string;
  locale: string;
  now: number;
  /** Space makes it large, as Quick Look does. */
  large: boolean;
  onOpen: () => void;
  onAsk: () => void;
  onTrash: () => void;
}

export function HomeFilePreview({ entries, path, locale, now, large, onOpen, onAsk, onTrash }: HomeFilePreviewProps) {
  const tr = useT();
  const one = entries.length === 1 ? entries[0]! : null;
  const look = useLook(one, path);
  const [revealed, setRevealed] = useState<{ path: string; text: string } | null>(null);
  // Inside a sentence, not at the head of a cell.
  const words = { today: tr('homeFiles.today').toLocaleLowerCase(locale), yesterday: tr('homeFiles.yesterday').toLocaleLowerCase(locale) };
  const total = entries.reduce((sum, e) => sum + (e.kind === 'file' ? e.size : 0), 0);
  // By its name, which the list knows, or by what it says, which only the server read.
  const guarded = !!one?.secret || look?.kind === 'secret';
  const askable = !guarded && entries.every((e) => e.kind === 'file' && !e.secret);
  const { icon: Icon, color } = one ? getFileIconDef(one.name, one.kind === 'folder', true) : { icon: FileText, color: undefined };
  const secretText = guarded && revealed?.path === path ? revealed.text : null;

  const reveal = () => {
    void homeFilesApi.text(path, true).then((file) => setRevealed({ path, text: head(file.content) }), () => setRevealed({ path, text: tr('homeFiles.error.not_text') }));
  };

  return (
    <aside
      aria-label={tr('homeFiles.preview')}
      data-testid="home-files-preview"
      className={`under-chrome-scroll hidden min-h-0 shrink-0 flex-col gap-3 overflow-y-auto border-l border-app-border-light p-4 @3xl/home:flex ${large ? 'w-3/5 max-w-225' : 'w-70 @[118.75rem]/home:w-120'}`}
    >
      <div className={`flex shrink-0 items-center justify-center overflow-hidden rounded-lg border border-app-border-light bg-app-bg ${large ? 'min-h-80 flex-1' : 'h-52.5 @[118.75rem]/home:h-85'}`}>
        {one && guarded && secretText === null ? (
          <div className="flex flex-col items-center gap-2 px-4 text-center">
            <LockKeyhole size={22} className="text-app-text-tertiary" aria-hidden="true" />
            <p className="text-compact text-app-text-secondary">{tr('homeFiles.secret.body')}</p>
            {one.kind === 'file' && <Button size="compact" variant="outline" testId="home-files-show-secret" onClick={reveal}>{tr('homeFiles.secret.show')}</Button>}
          </div>
        ) : look === null ? <Spinner size="sm" /> : look.kind === 'image' ? (
          <img src={look.url} alt="" draggable={false} data-testid="home-files-picture" className="max-h-full max-w-full object-contain" />
        ) : look.kind === 'text' || secretText !== null ? (
          <div data-testid="home-files-lines" className="h-full w-full overflow-hidden whitespace-pre px-3 py-2.5 font-mono text-mini leading-[1.55] text-app-text-secondary">{secretText ?? (look.kind === 'text' ? look.text : '')}</div>
        ) : <Icon size={44} strokeWidth={1.25} style={{ color }} aria-hidden="true" />}
      </div>
      <div className="min-w-0">
        <h2 className="break-words text-body-lg font-semibold text-app-text">{one ? one.name : tr('homeFiles.many', { n: entries.length })}</h2>
        <p className="mt-0.5 text-compact text-app-text-secondary">
          {one?.kind === 'folder' ? tr('homeFiles.modified', { when: whenLabel(one.mtime, now, locale, words) })
            : one ? tr('homeFiles.facts', { size: sizeLabel(one.size, locale), when: whenLabel(one.mtime, now, locale, words) })
              : sizeLabel(total, locale)}
        </p>
        {one?.kind === 'link' && <p className="mt-1 text-compact text-app-text-secondary">{tr(one.outside ? 'homeFiles.link.outside' : 'homeFiles.link.broken')}</p>}
      </div>
      <div className="grid gap-1.5">
        {one && one.kind !== 'link' && (
          <Button variant="primary" icon={one.kind === 'folder' ? FolderOpen : FileText} onClick={onOpen} testId="home-files-open">{tr(one.kind === 'folder' ? 'homeFiles.openFolder' : 'homeFiles.openHere')}</Button>
        )}
        {askable && <Button variant="outline" icon={MessageSquarePlus} onClick={onAsk} testId="home-files-ask">{tr(one ? 'homeFiles.ask' : 'homeFiles.askMany')}</Button>}
        {!one && <Button variant="outline" icon={Trash2} onClick={onTrash}>{tr('homeFiles.trash')}</Button>}
      </div>
    </aside>
  );
}
