import { useEffect, useState } from 'react';
import { Folder } from 'lucide-react';
import { filesApi } from '../../lib/api';
import { getFileIconDef } from '../../lib/fileIcons';
import { LevelChoices } from '../Shared/BreadcrumbTrail';
import type { FileNode } from '../../types';

/** What a folder holds, as a breadcrumb level's menu: a file opens, a folder is entered in place. */
export function FolderChoices({ dir, current, openFile, close }: {
  dir: string;
  /** The name the trail goes through, marked in its own folder. */
  current: string;
  openFile: (path: string, name: string) => void;
  close: () => void;
}) {
  const [at, setAt] = useState(dir);
  // Kept with the folder it was read for: a folder just entered never shows the previous list.
  const [read, setRead] = useState<{ dir: string; nodes: FileNode[] } | null>(null);
  useEffect(() => {
    let live = true;
    const take = (nodes: FileNode[]) => { if (live) setRead({ dir: at, nodes }); };
    filesApi.list(at, 1).then(take).catch(() => take([]));
    return () => { live = false; };
  }, [at]);

  if (read?.dir !== at) return <LevelChoices choices={null} />;
  const nodes = [...read.nodes].sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  return (
    <LevelChoices
      choices={nodes.map((node) => {
        const isFolder = node.type === 'dir';
        const def = getFileIconDef(node.name);
        const Icon = def.icon;
        return {
          key: node.path,
          label: node.name,
          icon: isFolder ? <Folder size={14} className="text-app-text-muted" /> : <Icon size={14} style={{ color: def.color }} />,
          current: at === dir && node.name === current,
          onSelect: () => {
            if (isFolder) { setAt(node.path); return; }
            openFile(node.path, node.name);
            close();
          },
        };
      })}
    />
  );
}
