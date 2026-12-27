/**
 * The new tab's field and the box it sits in: one drawing for the page
 * (`NewTabPage`) and for the field that waits for it (`NewTabWaiting`), so
 * nothing moves when the first takes the place of the second.
 */
import type { ClipboardEvent, ComponentPropsWithRef, ReactNode, Ref } from 'react';
import { ChevronDown, Folder, Search } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';

export function NewTabFrame({ rootRef, testId, busy, over, tall, onPaste, field, mono, project, box, children }: {
  rootRef: Ref<HTMLDivElement>;
  testId: string;
  busy: boolean;
  /** Over the page: the whole width of its panel, and the field stays on top while the rows scroll. */
  over?: boolean;
  /** A phone, whatever the pointer says of itself: everything one touches is 44px. */
  tall?: boolean;
  onPaste: (e: ClipboardEvent) => void;
  field: ComponentPropsWithRef<'textarea'>;
  mono?: boolean;
  /** The project's button, beside the field. */
  project?: ReactNode;
  /** Below the field, inside its box. */
  box?: ReactNode;
  /** Below the box. */
  children?: ReactNode;
}) {
  return (
    <div ref={rootRef} data-new-tab-page={over ? undefined : ''} className={`under-chrome-scroll ${over ? '@container/newtab' : '[container:newtab/size]'} relative min-h-0 flex-1 overflow-auto bg-app-bg`} data-testid={testId} onPaste={onPaste} aria-busy={busy}>
      {/* In the middle of what the title bar leaves of the pane: 32rem is the page with its usual rows. Counted
          on the pane and not on what is really below, or the field would jump when the rows land and at every letter. */}
      <div className={over ? 'w-full pb-4' : 'mx-auto w-full max-w-178 px-3 pb-8 pt-3 @xl/newtab:px-4 @xl/newtab:pt-[max(3rem,calc((100cqh-var(--chat-gutter)-32rem)/2))]'}>
        {/* No focus ring: the only field here, with the caret from the first frame, is told apart by the
            caret and by the line under it. Raised contrast makes that line stronger. */}
        <div className={over ? 'sticky top-(--chat-gutter) z-10 border-b border-app-border bg-surface contrast-more:border-app-text-muted' : 'overflow-hidden rounded-lg border border-app-border bg-surface shadow-lg contrast-more:border-app-text-muted max-md:bg-app-input'}>
          <div className="flex min-h-13 items-start gap-2.5 px-3.5 py-2">
            <Search size={17} className={`flex-shrink-0 text-app-text-muted ${tall ? 'mt-3.5' : 'mt-2.5 coarse:mt-3.5'}`} aria-hidden="true" />
            <textarea
              rows={1}
              role="combobox"
              aria-autocomplete="list"
              enterKeyHint="go"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              data-testid="browser-new-tab-input"
              // Over the page it draws no ring on purpose: the layout check accepts that only while it is its dialog's one field.
              data-sole-field={over ? '' : undefined}
              {...field}
              className={`min-w-0 flex-1 resize-none bg-transparent text-title font-normal leading-6 text-app-text outline-hidden placeholder:text-app-placeholder ${tall ? 'py-2.5' : 'py-1.5 coarse:py-2.5'} ${mono ? 'font-mono' : ''}`}
            />
            {project && <div className={`flex flex-shrink-0 items-center ${tall ? 'h-11' : 'h-9 coarse:h-11'}`}>{project}</div>}
          </div>
          {box}
        </div>
        {children}
      </div>
    </div>
  );
}

/** The button that names the project; what it opens is `NewTabProject`'s. */
export function NewTabProjectButton({ buttonRef, name, expanded, tall, onClick }: {
  buttonRef?: Ref<HTMLButtonElement>;
  name: string;
  expanded: boolean;
  tall?: boolean;
  onClick: () => void;
}) {
  const tr = useT();
  return (
    <Button
      buttonRef={buttonRef}
      icon={Folder}
      trailing={<ChevronDown size={12} className="flex-shrink-0" aria-hidden="true" />}
      onClick={onClick}
      hasPopup="dialog"
      expanded={expanded}
      title={tr('newTab.project.pick', { name })}
      testId="new-tab-project"
      className={`max-w-52 ${tall ? 'h-11' : 'coarse:h-11'}`}
    >
      <span className="min-w-0 truncate @max-xl/newtab:sr-only">{name}</span>
    </Button>
  );
}
