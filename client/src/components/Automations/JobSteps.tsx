/**
 * The steps of a workflow as they stand in its open round, or in the last one:
 * what is done, where it is, and the ok it is stopped on.
 */
import { useT } from '../../hooks/useT';
import type { ScheduledJob } from '../../lib/scheduledJobs';
import type { WorkflowStepView } from '../../../../shared/automation-workflow';
import { WARNING_TEXT } from '../../lib/popoverStyles';
import { Button } from '../../ui/primitives/Button';
import type { ScheduledJobsData } from './useScheduledJobs';

function stepsOf(job: ScheduledJob): WorkflowStepView[] {
  if (job.action.kind !== 'workflow') return [];
  const { asks, lastRun } = job;
  // A later occurrence skipped as overlapping is the newest round: the wait is still what the steps show.
  if (lastRun?.steps && (!asks || asks.runId === lastRun.id)) return lastRun.steps;
  return job.action.steps.map((step, i) => ({ title: step.title, ask: step.ask, note: null, state: !asks ? 'todo' : i < asks.step ? 'done' : i === asks.step ? 'asking' : 'todo' }));
}

export function JobSteps({ job, data }: { job: ScheduledJob; data: ScheduledJobsData }) {
  const tr = useT();
  const steps = stepsOf(job);
  const said = job.asks ? steps[job.asks.step - 1]?.note : null;
  return (
    <div className="mb-3 grid gap-2">
      <ol className="m-0 grid list-none gap-1 p-0" data-testid="sj-flow">
        {steps.map((step, i) => (
          <li key={i} data-testid="sj-flow-step" data-state={step.state} className={`flex min-h-8 items-center gap-2 rounded-sm px-2 py-1 ${step.state === 'asking' ? 'bg-amber-500/10' : 'bg-app-inset'}`}>
            <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full border border-app-border text-mini tabular-nums text-app-text-secondary" aria-hidden="true">{i + 1}</span>
            <span className="min-w-0 flex-1 break-words text-compact text-app-text">{step.title}</span>
            <span className={`flex-none text-mini ${step.state === 'asking' ? WARNING_TEXT : step.state === 'failed' ? 'text-red-600 dark:text-red-400' : 'text-app-text-muted'}`}>
              {tr(step.ask && step.state === 'todo' ? 'sj.stepState.willAsk' : `sj.stepState.${step.state}`)}
            </span>
          </li>
        ))}
      </ol>
      {said && <pre className="m-0 max-h-32 overflow-auto whitespace-pre-wrap rounded-sm bg-app-inset p-2 font-mono text-mini text-app-text" data-testid="sj-ask-said" tabIndex={0} aria-label={tr('sj.output')}>{said}</pre>}
      {job.asks && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="sj-ask">
          <Button variant="primary" className="coarse:min-h-11" testId="sj-approve" onClick={() => { void data.answerStep(job, 'approve'); }}>{tr('sj.approve', { step: job.asks.title })}</Button>
          <Button variant="ghost" className="coarse:min-h-11" testId="sj-reject" onClick={() => { void data.answerStep(job, 'reject'); }}>{tr('sj.reject')}</Button>
        </div>
      )}
    </div>
  );
}
