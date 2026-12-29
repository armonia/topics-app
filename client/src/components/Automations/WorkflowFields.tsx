/** The steps of a workflow in the form: what each one does and where it stops for an ok. */
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { WORKFLOW_MAX_STEPS } from '../../../../shared/automation-workflow';
import { Button, IconButton } from '../../ui/primitives/Button';
import { Checkbox, TextArea, TextField } from '../../ui/primitives/Field';
import { Segmented } from '../Shared/Segmented';
import { emptyStep, type StepDraft } from './scheduledJobForm';

export function WorkflowFields({ steps, onChange }: { steps: StepDraft[]; onChange(steps: StepDraft[]): void }) {
  const tr = useT();
  const patch = (at: number, part: Partial<StepDraft>) => onChange(steps.map((step, i) => (i === at ? { ...step, ...part } : step)));
  const move = (at: number, by: -1 | 1) => {
    const next = [...steps];
    [next[at], next[at + by]] = [next[at + by]!, next[at]!];
    onChange(next);
  };
  return (
    <div className="grid gap-2" data-testid="sj-steps">
      <span className="text-mini text-app-text-secondary">{tr('sj.steps')}</span>
      <ol className="m-0 grid list-none gap-2 p-0">
        {steps.map((step, i) => (
          <li key={i} data-testid="sj-step" className="grid gap-2 rounded-sm border border-app-border-subtle bg-app-inset p-2">
            <div className="flex items-end gap-1">
              <div className="min-w-0 flex-1" data-testid="sj-step-title"><TextField label={tr('sj.step.title', { n: i + 1 })} value={step.title} onChange={(title) => patch(i, { title })} /></div>
              <IconButton icon={ArrowUp} label={tr('sj.step.up', { n: i + 1 })} className="coarse:h-11 coarse:w-11" onClick={i === 0 ? false : () => move(i, -1)} />
              <IconButton icon={ArrowDown} label={tr('sj.step.down', { n: i + 1 })} className="coarse:h-11 coarse:w-11" onClick={i === steps.length - 1 ? false : () => move(i, 1)} />
              <IconButton icon={Trash2} label={tr('sj.step.remove', { n: i + 1 })} className="coarse:h-11 coarse:w-11" onClick={steps.length === 1 ? false : () => onChange(steps.filter((_, at) => at !== i))} />
            </div>
            <Segmented<StepDraft['kind']> value={step.kind} ariaLabel={tr('sj.what')} testId="sj-step-kind" onChange={(kind) => patch(i, { kind, text: '', base: null })} options={[{ value: 'agent', label: tr('sj.action.agent') }, { value: 'command', label: tr('sj.action.command') }]} />
            <div data-testid="sj-step-text">
              {step.kind === 'agent'
                ? <TextArea label={tr('sj.prompt')} value={step.text} onChange={(text) => patch(i, { text })} rows={2} />
                : <TextField label={tr('sj.command')} value={step.text} onChange={(text) => patch(i, { text })} placeholder={tr('sj.commandPlaceholder')} mono />}
            </div>
            <div data-testid="sj-step-ask"><Checkbox checked={step.ask} onChange={(ask) => patch(i, { ask })} label={tr('sj.step.ask')} /></div>
          </li>
        ))}
      </ol>
      {steps.length < WORKFLOW_MAX_STEPS && (
        <Button variant="outline" icon={Plus} testId="sj-step-add" className="justify-self-start coarse:min-h-11" onClick={() => onChange([...steps, emptyStep()])}>{tr('sj.step.add')}</Button>
      )}
    </div>
  );
}
