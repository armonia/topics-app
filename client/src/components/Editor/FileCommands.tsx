/** What can be done with an open file, on the bar that carries its name and its folders (`PaneCommands`). */
import type { ReactNode } from 'react';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { BreadcrumbNav } from './BreadcrumbNav';

export function FileCommands({ filePath, projectPath, openFile, actions }: {
  filePath: string; projectPath: string; openFile: (path: string, name: string) => void; actions?: ReactNode;
}) {
  return (
    <PaneCommands tiers={[560]}>
      {(tier, spare, strip) => tier > 0
        // A title says the folders itself, each with its menu (`TitleTrail`); a tab on the strip has only the name.
        ? <>
          {strip && <div className="flex min-w-0 justify-end" style={{ maxWidth: 160 + spare }}><BreadcrumbNav filePath={filePath} projectPath={projectPath} openFile={openFile} foldersOnly /></div>}
          {actions && <div data-testid="file-bar-commands" className="flex items-center gap-1">{actions}</div>}
        </>
        : (
          <CommandsMenu testId="file-commands">
            <div className="flex flex-col gap-2 pb-2">
              <BreadcrumbNav filePath={filePath} projectPath={projectPath} openFile={openFile} />
              {actions && <div className="flex flex-wrap items-center gap-2 px-3">{actions}</div>}
            </div>
          </CommandsMenu>
        )}
    </PaneCommands>
  );
}
