/** Where an open file is and what can be done with it, on the bar that carries its name (`PaneCommands`). */
import type { ReactNode } from 'react';
import { CommandsMenu, PaneCommands } from '../Layout/PaneCommands';
import { BreadcrumbNav } from './BreadcrumbNav';

export function FileCommands({ filePath, projectPath, openFile, actions }: {
  filePath: string; projectPath: string; openFile: (path: string, name: string) => void; actions?: ReactNode;
}) {
  return (
    <PaneCommands tiers={[620]}>
      {(tier) => tier > 0
        ? <BreadcrumbNav onBar filePath={filePath} projectPath={projectPath} openFile={openFile} actions={actions} />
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
