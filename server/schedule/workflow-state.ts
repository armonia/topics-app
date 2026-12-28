/** The shapes of a workflow and how a run's copy is read: apart, so the actions that run its steps can read them. */
import type { WorkflowStepState } from "../../shared/automation-workflow";
import type { AgentJobAction, CommandJobAction } from "./store";

export interface WorkflowStep {
  title: string;
  /** True: the run stops before this step until the person says ok. */
  ask: boolean;
  action: CommandJobAction | AgentJobAction;
}

export interface WorkflowJobAction { kind: "workflow"; steps: WorkflowStep[] }

export interface WorkflowState {
  at: number;
  steps: Array<WorkflowStep & { state: WorkflowStepState; note: string | null; approved?: boolean }>;
}

export function workflowStateOf(text: string | null | undefined): WorkflowState | null {
  return text ? JSON.parse(text) as WorkflowState : null;
}

/** The occurrence key of the step in flight: two agent steps of one run are two turns. */
export const stepKey = (occurrenceKey: string, at: number): string => `${occurrenceKey}#s${at}`;
