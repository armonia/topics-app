/**
 * The new tab's field and the box it sits in: one drawing for the page
 * (`NewTabPage`) and for the field that waits for it (`NewTabWaiting`), so
 * nothing moves when the first takes the place of the second.
 */
import { useLayoutEffect, type ClipboardEvent, type ComponentPropsWithRef, type ReactNode, type Ref, type RefObject } from 'react';
import { ChevronDown, Folder, Search } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { useT } from '../../hooks/useT';

/** A long text has room: the field grows up to half of the pane, then scrolls. */
export function useFieldHeight(field: RefObject<HTMLTextAreaElement | null>, root: RefObject<HTMLDivElement | null>, text: string): void {
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.max(120, (root.current?.clientHeight ?? 0) / 2);
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [field, root, text]);
}

export function NewTabFrame({ rootRef, testId, busy, onPaste, field, mono, project, box, children }: {
  rootRef: Ref<HTMLDivElement>;
  testId: string;
  busy: boolean;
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
    <div ref={rootRef} className="@container/newtab relative min-h-0 flex-1 overflow-auto bg-app-bg" data-testid={testId} onPaste={onPaste} aria-busy={busy}>
      <div className="mx-auto w-full max-w-178 px-3 pb-8 pt-3 @xl/newtab:px-4 @xl/newtab:pt-28">
        <div className="overflow-hidden rounded-lg border border-app-border bg-surface shadow-lg max-md:bg-app-input">
          <div className="flex min-h-13 items-start gap-2.5 px-3.5 py-2">
            <Search size={17} className="mt-2.5 flex-shrink-0 text-app-text-muted coarse:mt-3.5" aria-hidden="true" />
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
              {...field}
              className={`min-w-0 flex-1 resize-none bg-transparent py-1.5 text-title font-normal leading-6 text-app-text outline-none placeholder:text-app-placeholder coarse:py-2.5 ${mono ? 'font-mono' : ''}`}
            />
            {project && <div className="mt-1 flex-shrink-0 coarse:mt-0">{project}</div>}
          </div>
          {box}
        </div>
        {children}
      </div>
    </div>
  );
}

/** The button that names the project; what it opens is `NewTabProject`'s. */
export function NewTabProjectButton({ buttonRef, name, expanded, onClick }: {
  buttonRef?: Ref<HTMLButtonElement>;
  name: string;
  expanded: boolean;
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
      className="max-w-40 coarse:h-11"
    >
      <span className="min-w-0 truncate @max-xl/newtab:sr-only">{name}</span>
    </Button>
  );
}
