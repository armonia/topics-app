/**
 * The import under way. Outside the component: applying a file can redraw the
 * page (tabs on top instead of on the side), and «Undo» has to survive that.
 */
import { create } from 'zustand';
import type { FileProblem } from './settingsFile';
import type { SettingsPatch } from './model';

export interface Applied { undo: SettingsPatch; count: number; failed: boolean }

interface ImportState {
  /** The text of the file under review. */
  text: string | null;
  problem: FileProblem | null;
  /** The boxes the person touched; the others follow the plan. */
  choices: Record<string, boolean>;
  applied: Applied | null;
  undone: boolean;
  /** How many imports and undos wrote something: the other pages on screen read again. */
  revision: number;
}

const CLEAN = { text: null, problem: null, choices: {}, applied: null, undone: false };

export const useImport = create<ImportState>(() => ({ ...CLEAN, revision: 0 }));

/** A new file, a new problem or nothing: whatever was there before is over. */
export function startImport(next: Partial<ImportState> = {}): void {
  useImport.setState({ ...CLEAN, ...next });
}
