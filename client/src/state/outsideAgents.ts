/**
 * The agents at work on a project outside Topics, as the usage hub counts them.
 * Written by the hub's own mark on the project's row, which travels in a chunk
 * of its own (`ProjectHub`), and read by the row's pills.
 */
import { create } from 'zustand';

export interface OutsideAgents { n: number; label: string }

const useStore = create<{ byProject: ReadonlyMap<string, OutsideAgents> }>(() => ({ byProject: new Map() }));

export function publishOutsideAgents(projectPath: string, agents: OutsideAgents | null): void {
  const { byProject } = useStore.getState();
  const was = byProject.get(projectPath);
  if (was?.n === agents?.n && was?.label === agents?.label) return;
  const next = new Map(byProject);
  if (agents) next.set(projectPath, agents); else next.delete(projectPath);
  useStore.setState({ byProject: next });
}

export const useOutsideAgents = (projectPath: string): OutsideAgents | undefined => useStore((s) => s.byProject.get(projectPath));
