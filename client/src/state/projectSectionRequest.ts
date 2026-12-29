/**
 * "Show me this section of the project", asked from outside its window: a
 * number on the project's tab (LAYOUT-TABS-02). The request waits until the
 * project's column takes it, so it also works when the click is what mounts
 * the window.
 */
import { useEffect } from 'react';

export type ProjectSection = 'git' | 'processes' | 'files';

const waiting = new Map<string, ProjectSection>();
const takers = new Set<() => void>();

export function requestProjectSection(projectPath: string, section: ProjectSection): void {
  waiting.set(projectPath, section);
  takers.forEach((take) => take());
}

export function useProjectSectionRequest(projectPath: string, onRequest: (section: ProjectSection) => void): void {
  useEffect(() => {
    const take = () => {
      const section = waiting.get(projectPath);
      if (!section) return;
      waiting.delete(projectPath);
      onRequest(section);
    };
    take();
    takers.add(take);
    return () => { takers.delete(take); };
  }, [projectPath, onRequest]);
}
