import '../../lib/i18n-board-words';
import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, MoreHorizontal } from 'lucide-react';
import { useT } from '../../hooks/useT';
import type { BoardTask } from '../../lib/board';
import { reviewPlaceOf, reviewPlaceText } from '../../lib/reviewPlace';
import { LandingMark } from './LandingMark';
import { landsAlone, type Landing } from './landingChoices';
import type { DecideWhen } from '../../../../shared/review-place';
import { Button, RowButton } from '../../ui/primitives/Button';
import type { ObjectMenuTarget } from '../Shared/ObjectMenu';
import { Menu } from '../Shared/Menu';

type Entry = Pick<BoardTask, 'id' | 'projectId' | 'text' | 'status' | 'reviewPlace'> & Landing;

/** «When do you want to decide?», where there is a setting to write: absent, the choice is not offered. */
export interface DecideWhenControl { value: DecideWhen; onChange: (next: DecideWhen) => void; everyProject: boolean }

/**
 * REVIEW, IN TWO PARTS: what is up to you, then what goes on without you. The place says it, so there is no sentence about
 * the rule. The first part is always there, and says so when there is nothing to decide; an empty second one is not drawn.
 */
export function ReviewSections<T extends Entry>({ yours, yoursTotal, moving, others, renderCard, renderMenu, onOpen, decideWhen, yoursFoot, elsewhere }: {
  /** The cards that ask, as many as are drawn; `yoursTotal` counts the ones still to page in too. */
  yours: readonly T[];
  yoursTotal: number;
  moving: readonly T[];
  /** The ids, at the tail of `yours`, of the cards that do not reach the person: under their own line, in no number. */
  others?: ReadonlySet<string>;
  /** The whole card, for the part that asks. */
  renderCard: (card: T) => ReactNode;
  /** The board's own card menu around a short row: a row opens the same one the whole card does. */
  renderMenu: (card: T, row: (target: ObjectMenuTarget) => ReactNode) => ReactNode;
  onOpen: (id: string) => void;
  decideWhen?: DecideWhenControl;
  /** Under the cards that ask: the way to the next page of them. */
  yoursFoot?: ReactNode;
  elsewhere?: ElsewhereRowProps;
}) {
  const tr = useT();
  // More than one column can be on screen (a lane per project): the headings' ids are each one's own.
  const uid = useId();
  const mine = others ? yours.filter((card) => !others.has(card.id)) : yours;
  const rest = others ? yours.filter((card) => others.has(card.id)) : [];
  return (
    <div className="space-y-4" data-testid="review-sections">
      <section aria-labelledby={`${uid}-yours`} data-testid="review-yours" className="space-y-2">
        <SectionHead id={`${uid}-yours`} title={tr('board.review.yours')} count={yoursTotal} countTestId="review-yours-count">
          {decideWhen && <DecideWhenMenu {...decideWhen} />}
        </SectionHead>
        {mine.length === 0 && yoursTotal === 0
          ? <p data-testid="review-yours-empty" className="px-1 text-compact leading-4 text-app-text-secondary">{tr('board.review.nothing')}</p>
          : mine.map(renderCard)}
        {rest.length === 0 && yoursFoot}
        {elsewhere && elsewhere.count > 0 && <ElsewhereRow {...elsewhere} />}
      </section>
      {rest.length > 0 && (
        <section aria-labelledby={`${uid}-others`} data-testid="review-others" className="space-y-2">
          <h3 id={`${uid}-others`} className="px-1 text-compact font-medium leading-4 text-app-text-secondary">{tr('board.forYou.aside', { n: others!.size })}</h3>
          {rest.map(renderCard)}
          {yoursFoot}
        </section>
      )}
      {moving.length > 0 && (
        <section aria-labelledby={`${uid}-moving`} data-testid="review-moving" className="space-y-2">
          <SectionHead id={`${uid}-moving`} title={tr('board.review.moving')} count={moving.length} countTestId="review-moving-count" />
          <ul className="divide-y divide-app-border overflow-hidden rounded-md border border-app-border bg-surface shadow-sm">
            {moving.map((card) => {
              const place = reviewPlaceOf(card);
              const at = place ? reviewPlaceText(place, tr) : '';
              // One that lands by itself says it in its status line, which is then a control of its own, under the row.
              const alone = !!at && landsAlone(card);
              return (
                // `data-task-card`: the board's motion follows it, so a card that starts asking travels to the part above.
                <li key={card.id} data-task-card={card.id}>
                  {renderMenu(card, (target) => (
                    <RowButton {...target} data-testid="review-moving-row" onClick={() => onOpen(card.id)} className={`block px-2.5 ${alone ? 'pb-0 pt-2' : 'py-2'}`}>
                      <span className="block break-words text-body-lg leading-5 text-app-text">{card.text}</span>
                      {at && !alone && <span data-testid="review-at" className="block break-words text-compact leading-4 text-app-text-secondary">{at}</span>}
                    </RowButton>
                  ))}
                  {alone && (
                    <LandingMark task={card} className="block w-full px-2.5 pb-2 text-left text-compact! leading-4 font-normal!">
                      <span data-testid="review-at" className="block break-words">{tr('board.landing.then', { at })}</span>
                    </LandingMark>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}

export interface ElsewhereRowProps {
  count: number;
  /** The column they are in, by its name. */
  column: string;
  onGo: () => void;
}

/** «1 more in In Progress»: an agent that asks while it works is not in this column, and nothing here would say so. */
function ElsewhereRow({ count, column, onGo }: ElsewhereRowProps) {
  const tr = useT();
  return (
    <RowButton data-testid="review-elsewhere" onClick={onGo} className="flex items-center gap-1 rounded-md px-1 py-1 text-compact leading-4 text-app-text-secondary">
      <span className="min-w-0 flex-1"><span className="font-medium text-app-text">{tr(count === 1 ? 'board.review.elsewhere.one' : 'board.review.elsewhere.many', { n: count })}</span> {tr('board.review.elsewhere.in', { column })}</span>
      <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
    </RowButton>
  );
}

export function SectionHead({ id, title, count, countTestId, children }: { id: string; title: string; count: number; countTestId: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-6 items-center gap-2 px-1">
      <h3 id={id} className="text-body-lg font-semibold leading-5 text-app-text">{title}</h3>
      {/* The card just answered stays a moment with its receipt: a zero over it would read as a mistake. */}
      <span data-testid={countTestId} className={`text-compact tabular-nums leading-4 text-app-text-secondary ${count === 0 ? 'sr-only' : ''}`}>{count}</span>
      {children && <span className="ml-auto">{children}</span>}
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
            <RowButton
              key={choice} role="radio" aria-checked={on} tabIndex={on ? 0 : -1} data-testid={`review-when-${choice}`} onClick={() => pick(choice)}
              className={`flex items-start gap-2.5 rounded-md px-2 py-2 ${on ? 'bg-app-hover' : ''}`}
            >
              <span aria-hidden="true" className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center rounded-full border ${on ? 'border-primary bg-primary' : 'border-app-text-muted'}`}>
                {on && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
              </span>
              <span className="min-w-0">
                <span className="block text-body-lg leading-5 text-app-text">{tr(`board.review.when.${choice}`)}</span>
                <span className="block text-compact leading-4 text-app-text-secondary">{tr(`board.review.when.${choice}Why`)}</span>
              </span>
            </RowButton>
          );
        })}
      </div>
      {everyProject && <p className="mt-2 border-t border-app-border px-2 pb-1 pt-2 text-compact leading-4 text-app-text-secondary">{tr('board.review.when.everyProject')}</p>}
    </div>
  );
}
