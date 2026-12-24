/**
 * The project the new tab works in, on the field and one click away: it decides
 * which files and scripts a text names, and where a chat is born.
 */
import { useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Folder } from 'lucide-react';
import { Menu } from '../Shared/Menu';
import { ProjectPickerBody } from '../Board/ProjectPicker';
import { Button } from '../../ui/primitives/Button';
import type { NewTabProject as Project } from '../../lib/newtabClassify';
import { useT } from '../../hooks/useT';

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
      <Button
        buttonRef={anchor}
        icon={Folder}
        trailing={<ChevronDown size={12} className="flex-shrink-0" aria-hidden="true" />}
        onClick={() => setOpen((o) => !o)}
        hasPopup="dialog"
        expanded={open}
        title={tr('newTab.project.pick', { name })}
        testId="new-tab-project"
        className={`max-w-40 ${tall ? 'h-11' : 'coarse:h-11'}`}
      >
        <span className="min-w-0 truncate @max-xl/newtab:sr-only">{name}</span>
      </Button>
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
