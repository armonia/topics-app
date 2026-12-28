import '../../lib/i18n-board-words';
import { useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { Button } from '../../ui/primitives/Button';
import { Menu } from '../Shared/Menu';

/**
 * WHERE A CARD IN REVIEW STANDS, as these components need it. They draw it and never work it out: one function in
 * `shared/` decides it, the same one that decides the merge, so a card cannot say one thing and do another.
 */
export interface ReviewPlace {
  /** `you`: it asks for a decision. `moving`: it goes on by itself. */
  section: 'you' | 'moving';
  /** What it asks, whole: the agent's question, or why it stopped, put as one. Only in `you`. */
  reason?: string;
  /** Where it has got to («Checks running»). Only in `moving`. */
  at?: string;
}

/** «When do you want to decide?». `always`: every finished piece of work waits, so nothing is ever `moving`. */
export type DecideWhen = 'needed' | 'always';

/** One answer to a question. The recommended one is filled; it does what it says. */
export interface ReviewAnswer { id: string; label: string; recommended?: boolean; onPick: () => void }

interface Entry { id: string; title: string; place: ReviewPlace }

/**
 * REVIEW, IN TWO PARTS: what is up to you, then what goes on without you. The place says it, so there is no sentence about
 * the rule. The first part is always there, and says so when there is nothing to decide; an empty second one is not drawn.
 */
export function ReviewSections<T extends Entry>({ entries, renderCard, onOpen, decideWhen, onDecideWhen, everyProject }: {
  entries: readonly T[];
  /** The whole card, for the part that asks. */
  renderCard: (entry: T) => ReactNode;
  onOpen: (id: string) => void;
  decideWhen: DecideWhen;
  onDecideWhen: (next: DecideWhen) => void;
  /** The general board: the choice holds for every project, and the menu says where one project has its own. */
  everyProject: boolean;
}) {
  const tr = useT();
  const yours = entries.filter((e) => e.place.section === 'you');
  const moving = entries.filter((e) => e.place.section === 'moving');
  return (
    <div className="space-y-4" data-testid="review-sections">
      <section aria-labelledby="review-yours" data-testid="review-yours" className="space-y-2">
        <SectionHead id="review-yours" title={tr('board.review.yours')} count={yours.length}>
          <DecideWhenMenu value={decideWhen} onChange={onDecideWhen} everyProject={everyProject} />
        </SectionHead>
        {yours.length === 0
          ? <p data-testid="review-yours-empty" className="px-1 text-compact leading-4 text-app-text-secondary">{tr('board.review.nothing')}</p>
          : yours.map((e) => <div key={e.id}>{renderCard(e)}</div>)}
      </section>
      {moving.length > 0 && (
        <section aria-labelledby="review-moving" data-testid="review-moving" className="space-y-2">
          <SectionHead id="review-moving" title={tr('board.review.moving')} count={moving.length} />
          <ul className="divide-y divide-app-border overflow-hidden rounded-md border border-app-border bg-surface shadow-sm">
            {moving.map((e) => (
              // `data-task-card`: the board's motion follows it, so a card that starts asking travels to the part above.
              <li key={e.id} data-task-card={e.id}>
                <button
                  type="button" data-testid="review-moving-row" onClick={() => onOpen(e.id)}
                  className="block w-full px-2.5 py-2 text-left hover:bg-app-hover focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-11"
                >
                  <span className="block break-words text-body-lg leading-5 text-app-text">{e.title}</span>
                  {e.place.at && <span className="block break-words text-compact leading-4 text-app-text-secondary">{e.place.at}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function SectionHead({ id, title, count, children }: { id: string; title: string; count: number; children?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2 px-1">
      <h3 id={id} className="text-body-lg font-semibold leading-5 text-app-text">{title}</h3>
      <span className="text-compact tabular-nums leading-4 text-app-text-secondary">{count}</span>
      {children && <span className="ml-auto">{children}</span>}
    </div>
  );
}

/** What the card asks, and the answers. A press on an answer is not a press on the card, which opens it. */
export function ReviewAsk({ question, answers, busy = false }: { question: string; answers: readonly ReviewAnswer[]; busy?: boolean }) {
  return (
    <div className="mt-1.5 space-y-2.5">
      <p data-testid="review-ask" className="break-words text-body-lg leading-5 text-app-text">{question}</p>
      {answers.length > 0 && (
        <div className="flex flex-wrap gap-2" onClick={(e) => e.stopPropagation()}>
          {answers.map((a) => (
            <Button
              key={a.id} testId={`review-answer-${a.id}`} variant={a.recommended ? 'confirm' : 'outline'}
              onClick={busy ? false : a.onPick} className="coarse:h-11 coarse:px-4"
            >{a.label}</Button>
          ))}
        </div>
      )}
    </div>
  );
}

const CHOICES: readonly DecideWhen[] = ['needed', 'always'];

function DecideWhenMenu({ value, onChange, everyProject }: { value: DecideWhen; onChange: (next: DecideWhen) => void; everyProject: boolean }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const title = tr('board.review.when');
  return (
    <>
      <Button
        buttonRef={anchor} testId="review-when-open" variant="ghost" size="sm" hasPopup="dialog" expanded={open} label={title} title={title}
        onClick={() => setOpen((v) => !v)} className="coarse:h-11 coarse:min-w-11"
      ><MoreHorizontal className="h-4 w-4" aria-hidden="true" /></Button>
      <Menu open={open} anchorRef={anchor} onClose={() => setOpen(false)} align="right" width="panel" role="dialog" unmanagedFocus ariaLabel={title} testId="review-when">
        <DecideWhenChoice value={value} onChange={(next) => { setOpen(false); onChange(next); }} everyProject={everyProject} />
      </Menu>
    </>
  );
}

/** The menu's body, on its own: a project's settings show the same two choices. */
export function DecideWhenChoice({ value, onChange, everyProject }: { value: DecideWhen; onChange: (next: DecideWhen) => void; everyProject: boolean }) {
  const tr = useT();
  const pick = (next: DecideWhen) => { if (next !== value) onChange(next); };
  return (
    <div className="p-2">
      <h4 id="review-when-title" className="px-2 pb-1.5 pt-1 text-body-lg font-semibold leading-5 text-app-text">{tr('board.review.when')}</h4>
      <div
        role="radiogroup" aria-labelledby="review-when-title"
        onKeyDown={(e) => {
          if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
          e.preventDefault();
          const radios = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
          radios[(radios.indexOf(document.activeElement as HTMLElement) + 1) % radios.length]?.focus();
        }}
      >
        {CHOICES.map((choice) => {
          const on = choice === value;
          return (
            <button
              key={choice} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} data-testid={`review-when-${choice}`} onClick={() => pick(choice)}
              className={`flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left coarse:min-h-11 ${on ? 'bg-app-hover' : 'hover:bg-app-hover'}`}
            >
              <span aria-hidden="true" className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${on ? 'border-primary bg-primary' : 'border-app-text-muted'}`}>
                {on && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
              </span>
              <span className="min-w-0">
                <span className="block text-body-lg leading-5 text-app-text">{tr(`board.review.when.${choice}`)}</span>
                <span className="block text-compact leading-4 text-app-text-secondary">{tr(`board.review.when.${choice}Why`)}</span>
              </span>
            </button>
          );
        })}
      </div>
      {everyProject && <p className="mt-2 border-t border-app-border px-2 pb-1 pt-2 text-compact leading-4 text-app-text-secondary">{tr('board.review.when.everyProject')}</p>}
    </div>
  );
}
