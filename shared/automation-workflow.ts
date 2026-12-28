/** A workflow (change automazioni-pannello-unico): the shapes server and client both read. */

/** Where one step of a run stands. `asking` = stopped, waiting for the person's ok. */
export type WorkflowStepState = 'todo' | 'asking' | 'running' | 'done' | 'failed';

/** A step as the panel shows it. */
export interface WorkflowStepView {
  title: string;
  ask: boolean;
  state: WorkflowStepState;
  /** The end of what the step printed, for the person who is asked about the next one. */
  note: string | null;
}

/** The step a run is stopped on. */
export interface WorkflowAsk {
  runId: string;
  step: number;
  title: string;
}

export const WORKFLOW_MAX_STEPS = 12;
export const WORKFLOW_NOTE_MAX = 500;
