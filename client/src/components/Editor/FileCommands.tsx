/** What can be done with an open file, on the bar that carries its name and its folders (`PaneCommands`). */
import type { ReactNode } from 'react';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { BreadcrumbNav } from './BreadcrumbNav';

export function FileCommands({ filePath, projectPath, openFile, actions }: {
  filePath: string; projectPath: string; openFile: (path: string, name: string) => void; actions?: ReactNode;
}) {
  return (
    <PaneCommands tiers={[560]}>
      {(tier) => tier > 0
        // The title itself says the folders, each with its menu (`TitleTrail`).
        ? actions && <div data-testid="file-bar-commands" className="flex items-center gap-1">{actions}</div>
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
