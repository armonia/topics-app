/** Says, in a project's menu, that its folder is gone: why it does not open. */
import { useEffect, useState } from 'react';
import { FolderX } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { apiFetch } from '../../lib/shell/net';

export function MissingFolderHint({ projectPath }: { projectPath: string }) {
  const tr = useT();
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let alive = true;
    // The icon route answers 404 for a folder that is not there, and only then.
    apiFetch(`/api/projects/icon?path=${encodeURIComponent(projectPath)}`)
      .then((res) => { if (alive) setMissing(res.status === 404); })
      .catch(() => { /* offline: nothing to say about the disk */ });
    return () => { alive = false; };
  }, [projectPath]);
  if (!missing) return null;
  return (
    <p data-testid="project-folder-missing" className="flex max-w-64 items-start gap-1.5 px-3 pb-1.5 text-mini text-app-text-secondary">
      <FolderX size={12} className="mt-0.5 flex-shrink-0" />
      <span>{tr('sidebar.projectFolderMissing')}</span>
    </p>
  );
}
