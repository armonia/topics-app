/**
 * The project the new tab works in, on the field and one click away: it decides
 * which files and scripts a text names, and where a chat is born.
 */
import { useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import { ProjectPickerBody } from '../Board/ProjectPicker';
import { Button } from '../../ui/primitives/Button';
import type { NewTabProject as Project } from '../../lib/newtabClassify';
import { useT } from '../../hooks/useT';
import { NewTabProjectButton } from './NewTabFrame';

export function NewTabProject({ projects, value, onChange, onClosed, tall }: {
  projects: readonly Project[];
  value: string | undefined;
  onChange: (path: string | undefined) => void;
  /** The caret goes back to the field. */
  onClosed: () => void;
  /** The phone layout: as tall as a finger, whatever points. */
  tall?: boolean;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const none = tr('newTab.project.none');
  const name = projects.find((p) => p.path === value)?.name ?? none;
  const rows = useMemo(() => projects.map((p) => ({ projectId: p.path, name: p.name, path: p.path })), [projects]);
  const close = () => { setOpen(false); onClosed(); };
  const pick = (path: string | undefined) => { onChange(path); close(); };
  return (
    <>
      <NewTabProjectButton tall={tall} buttonRef={anchor} name={name} expanded={open} onClick={() => setOpen((o) => !o)} />
      {open && <Menu open anchorRef={anchor} onClose={close} align="right" width="list" role="dialog" unmanagedFocus restoreFocus={false} ariaLabel={tr('newTab.project.list')} testId="new-tab-project-menu">
        <ProjectPickerBody
          projects={rows}
          selectedId={value ?? null}
          onPick={(p) => pick(p.projectId)}
          busy={false}
          listLabel={tr('newTab.project.list')}
          headerNote={
            <Button variant="ghost" onClick={() => pick(undefined)} pressed={!value} trailing={!value && <Check size={12} aria-hidden="true" />} className="w-full justify-between">
              {none}
            </Button>
          }
        />
      </Menu>}
    </>
  );
}
