/**
 * Where you are in the home folder, each level a click away, with the pieces of
 * the app's one breadcrumb (`Shared/BreadcrumbTrail`). The first piece also holds
 * the places, for a window too narrow for their column.
 */
import { useEffect, useState } from 'react';
import { Folder, House, type LucideIcon } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { homeFilesApi, levelsOf, sortEntries, joinPath } from '../../lib/homeFiles';
import { BreadcrumbSegment, BreadcrumbSeparator, LevelChoices, type LevelChoice } from '../Shared/BreadcrumbTrail';

/** Past this the middle gives way: the ends say where you are and where you started. */
const SHOWN = 4;
const PIECE = 'flex h-7 min-w-8 items-center rounded-md px-1.5 text-prose text-app-text-secondary transition-colors hover:bg-app-hover hover:text-app-text aria-expanded:bg-app-hover coarse:h-9';

/** The folders beside `path`, read when their menu opens and not before. */
function FolderSiblings({ path, folder, onPick }: { path: string; folder: string; onPick: (path: string) => void }) {
  const [names, setNames] = useState<string[] | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    homeFilesApi.list(folder, abort.signal).then(
      ({ entries }) => setNames(sortEntries(entries.filter((e) => e.kind === 'folder' && !e.name.startsWith('.')), { key: 'name', down: false }).map((e) => e.name)),
      () => { if (!abort.signal.aborted) setNames([]); },
    );
    return () => abort.abort();
  }, [folder]);
  const choices: LevelChoice[] | null = names && names.map((name) => ({
    key: name, label: name, icon: <Folder size={14} />, current: joinPath(folder, name) === path, onSelect: () => onPick(joinPath(folder, name)),
  }));
  return <LevelChoices choices={choices} />;
}

export function HomeTrail({ home, path, onOpen, places, last }: {
  home: string;
  path: string;
  onOpen: (path: string) => void;
  places?: readonly { path: string; label: string; icon: LucideIcon }[];
  /** The name of an open file, after its folders. */
  last?: string;
}) {
  const tr = useT();
  const levels = levelsOf(home, path);
  const cut = levels.length > SHOWN ? levels.length - (SHOWN - 1) : 1;
  const between = levels.slice(1, cut);
  const shown = levels.slice(cut);
  const siblings = (level: { path: string }, above: { path: string }) => (close: () => void) => (
    <FolderSiblings path={level.path} folder={above.path} onPick={(next) => { close(); onOpen(next); }} />
  );

  return (
    <nav aria-label={tr('homeFiles.where')} data-testid="home-files-trail" className="flex min-w-0 flex-1 items-center">
      <BreadcrumbSegment
        label={tr('homeFiles.place.home')}
        icon={<House size={15} aria-hidden="true" />}
        onOpen={() => onOpen(home)}
        className={`${PIECE} shrink-0 justify-center ${places ? '@max-2xl/home:hidden' : ''}`}
      />
      {/* No room for the column of the places: the first piece opens them, the home folder first. */}
      {places && (
        <BreadcrumbSegment
          label={tr('homeFiles.places')}
          icon={<House size={15} aria-hidden="true" />}
          className={`${PIECE} shrink-0 justify-center @2xl/home:hidden`}
          menu={(close) => (
            <LevelChoices choices={places.map(({ path: place, label, icon: Icon }) => ({
              key: place, label, icon: <Icon size={14} />, current: place === path, onSelect: () => { close(); onOpen(place); },
            }))} />
          )}
        />
      )}
      {between.length > 0 && (
        <>
          <BreadcrumbSeparator size={12} />
          <BreadcrumbSegment
            label="…"
            className={`${PIECE} shrink-0 justify-center`}
            menu={(close) => <LevelChoices choices={between.map((l) => ({ key: l.path, label: l.name, icon: <Folder size={14} />, onSelect: () => { close(); onOpen(l.path); } }))} />}
          />
        </>
      )}
      {shown.map((level, i) => (
        // Beside an open file's name the folders give way first: in a narrow window the name is what must be read.
        <span key={level.path} className={`flex min-w-0 items-center ${last ? '@max-md/home:hidden' : ''}`}>
          <BreadcrumbSeparator size={12} next={level.name} menu={siblings(level, levels[cut + i - 1]!)} />
          <BreadcrumbSegment label={level.name} onOpen={() => onOpen(level.path)} className={`${PIECE} ${!last && i === shown.length - 1 ? 'font-semibold text-app-text' : ''}`} />
        </span>
      ))}
      {last && (
        <>
          <BreadcrumbSeparator size={12} />
          <span className="min-w-8 truncate px-1.5 text-prose font-semibold text-app-text">{last}</span>
        </>
      )}
    </nav>
  );
}
