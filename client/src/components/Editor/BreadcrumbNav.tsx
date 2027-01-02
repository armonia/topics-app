import { useState, useLayoutEffect, useRef, Fragment } from 'react';
import { BreadcrumbSegment, BreadcrumbSeparator } from '../Shared/BreadcrumbTrail';
import { FolderChoices } from './FolderChoices';

interface BreadcrumbNavProps {
  filePath: string;
  projectPath: string;
  openFile: (path: string, name: string) => void;
  actions?: React.ReactNode;
  /** On a strip of tabs: the folders alone, in the bar's own row. The name is on the tab. */
  foldersOnly?: boolean;
}

export function BreadcrumbNav({ filePath, projectPath, openFile, actions, foldersOnly }: BreadcrumbNavProps) {
  const relativePath = filePath.replace(projectPath, '').replace(/^\//, '');
  const segments = relativePath.split('/');
  const fileName = segments[segments.length - 1];
  const folders = segments.slice(0, -1);

  // When the folders do not fit next to the file name, the group clips from the
  // LEFT (it is end-justified) and an ellipsis overlay marks the cut. Measured,
  // not guessed: the overlay is absolute, so showing it never changes the layout.
  const foldersRef = useRef<HTMLDivElement>(null);
  const chainRef = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  const foldersKey = folders.join('/');
  useLayoutEffect(() => {
    const el = foldersRef.current;
    const chain = chainRef.current;
    if (!el || !chain) return;
    // Overflow on the left of an end-justified box is not scrollable, so
    // `scrollWidth` cannot see it: compare the chain's own width with the box.
    const measure = () => setClipped(chain.offsetWidth > el.clientWidth + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(chain);
    return () => ro.disconnect();
  }, [foldersKey, fileName]);

  const renderSegment = (seg: string, i: number, isLast = false) => {
    const parentDir = i === 0 ? projectPath : projectPath + '/' + segments.slice(0, i).join('/');
    return (
      <Fragment key={i}>
        {i > 0 && !isLast && <BreadcrumbSeparator />}
        <BreadcrumbSegment
          // Another folder is another level: its menu starts from there.
          key={parentDir}
          label={seg}
          className={`flex-shrink-0 text-mini transition-colors hover:text-primary hover:underline ${isLast ? 'text-app-text-secondary' : 'text-app-text-muted'}`}
          menu={(close) => <FolderChoices dir={parentDir} current={seg} openFile={openFile} close={close} />}
        />
      </Fragment>
    );
  };

  return (
    <div data-testid="breadcrumb-nav" className={foldersOnly ? 'flex min-w-0 items-center overflow-hidden' : 'flex items-center px-3 py-1 border-b border-app-border bg-elevated dark:bg-app-panel flex-shrink-0 overflow-hidden'}>
      <div className="flex items-center min-w-0 flex-1 overflow-hidden">
        {folders.length > 0 && (
          <div ref={foldersRef} className="relative flex items-center justify-end min-w-0 shrink overflow-hidden">
            {clipped && (
              <span
                data-testid="breadcrumb-ellipsis"
                aria-hidden="true"
                className={`absolute left-0 top-0 bottom-0 z-10 flex items-center pr-1 text-mini text-app-text-muted ${foldersOnly ? 'bg-surface' : 'bg-elevated dark:bg-app-panel'}`}
              >
                …
              </span>
            )}
            <div ref={chainRef} className="flex items-center flex-shrink-0">
              {folders.map((seg, i) => renderSegment(seg, i))}
            </div>
          </div>
        )}
        {!foldersOnly && folders.length > 0 && <BreadcrumbSeparator />}
        {foldersOnly
          // The name is on the tab; what stands beside the file is still one click away.
          ? <BreadcrumbSeparator next={fileName} menu={(close) => <FolderChoices dir={[projectPath, ...folders].join('/')} current={fileName} openFile={openFile} close={close} />} />
          : renderSegment(fileName, segments.length - 1, true)}
      </div>

      {actions && (
        <div className="ml-2 flex items-center gap-1 flex-shrink-0">
          {actions}
        </div>
      )}
    </div>
  );
}
