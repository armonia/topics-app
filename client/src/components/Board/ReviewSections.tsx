import '../../lib/i18n-board-words';
import { useId, useRef, useState, type ReactNode } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { reviewPlaceOf, reviewPlaceText } from '../../lib/reviewPlace';
import type { DecideWhen } from '../../../../shared/review-place';
import { Button } from '../../ui/primitives/Button';
import type { ObjectMenuTarget } from '../Shared/ObjectMenu';
import { Menu } from '../Shared/Menu';

/** One answer to a question. The recommended one is filled; it does what it says. */
export interface ReviewAnswer { id: string; label: string; recommended?: boolean; onPick: () => void }

type Entry = Pick<BoardTask, 'id' | 'text' | 'status' | 'reviewPlace'>;

/** «When do you want to decide?», where there is a setting to write: absent, the choice is not offered. */
export interface DecideWhenControl { value: DecideWhen; onChange: (next: DecideWhen) => void; everyProject: boolean }

/**
 * REVIEW, IN TWO PARTS: what is up to you, then what goes on without you. The place says it, so there is no sentence about
 * the rule. The first part is always there, and says so when there is nothing to decide; an empty second one is not drawn.
 */
export function ReviewSections<T extends Entry>({ yours, yoursTotal, moving, renderCard, renderMenu, onOpen, decideWhen, yoursFoot }: {
  /** The cards that ask, as many as are drawn; `yoursTotal` counts the ones still to page in too. */
  yours: readonly T[];
  yoursTotal: number;
  moving: readonly T[];
  /** The whole card, for the part that asks. */
  renderCard: (card: T) => ReactNode;
  /** The board's own card menu around a short row: a row opens the same one the whole card does. */
  renderMenu: (card: T, row: (target: ObjectMenuTarget) => ReactNode) => ReactNode;
  onOpen: (id: string) => void;
  decideWhen?: DecideWhenControl;
  /** Under the cards that ask: the way to the next page of them. */
  yoursFoot?: ReactNode;
}) {
  const tr = useT();
  // More than one column can be on screen (a lane per project): the headings' ids are each one's own.
  const uid = useId();
  return (
    <div className="space-y-4" data-testid="review-sections">
      <section aria-labelledby={`${uid}-yours`} data-testid="review-yours" className="space-y-2">
        <SectionHead id={`${uid}-yours`} title={tr('board.review.yours')} count={yoursTotal} countTestId="review-yours-count">
          {decideWhen && <DecideWhenMenu {...decideWhen} />}
        </SectionHead>
        {yoursTotal === 0
          ? <p data-testid="review-yours-empty" className="px-1 text-compact leading-4 text-app-text-secondary">{tr('board.review.nothing')}</p>
          : yours.map(renderCard)}
        {yoursFoot}
      </section>
      {moving.length > 0 && (
        <section aria-labelledby={`${uid}-moving`} data-testid="review-moving" className="space-y-2">
          <SectionHead id={`${uid}-moving`} title={tr('board.review.moving')} count={moving.length} countTestId="review-moving-count" />
          <ul className="divide-y divide-app-border overflow-hidden rounded-md border border-app-border bg-surface shadow-sm">
            {moving.map((card) => {
              const place = reviewPlaceOf(card);
              return (
                // `data-task-card`: the board's motion follows it, so a card that starts asking travels to the part above.
                <li key={card.id} data-task-card={card.id}>
                  {renderMenu(card, (target) => (
                    <button
                      {...target} type="button" data-testid="review-moving-row" onClick={() => onOpen(card.id)}
                      className="block w-full px-2.5 py-2 text-left hover:bg-app-hover focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary coarse:min-h-11"
                    >
                      <span className="block break-words text-body-lg leading-5 text-app-text">{card.text}</span>
                      {place && <span data-testid="review-at" className="block break-words text-compact leading-4 text-app-text-secondary">{reviewPlaceText(place, tr)}</span>}
                    </button>
                  ))}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

function SectionHead({ id, title, count, countTestId, children }: { id: string; title: string; count: number; countTestId: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2 px-1">
      <h3 id={id} className="text-body-lg font-semibold leading-5 text-app-text">{title}</h3>
      <span data-testid={countTestId} className="text-compact tabular-nums leading-4 text-app-text-secondary">{count}</span>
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
