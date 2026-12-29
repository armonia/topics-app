import { useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import { projectSidebarWidthKey, readProjectSidebarWidth } from './projectSidebarHeights';

/**
 * The column's width, per project like its open sections and heights: a deep
 * tree and a flat one do not want the same column. The number and its reader
 * live in `projectSidebarHeights` because the Suspense placeholder of this lazy
 * column has to read the width before the column exists, or it shifts.
 */
export function useProjectSidebarWidth(
  projectPath: string,
  write: (key: string, value: string) => void,
): [number, Dispatch<SetStateAction<number>>] {
  const key = projectSidebarWidthKey(projectPath);
  const [width, setWidth] = useState<number>(() => readProjectSidebarWidth(projectPath));
  useEffect(() => {
    write(key, String(width));
    // `write` is a new function at every render; the key and the width decide.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, width]);
  return [width, setWidth];
}
