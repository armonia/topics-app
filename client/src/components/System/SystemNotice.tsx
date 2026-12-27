import { useLayoutEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { noticeActions, useNotices, type NoticeId, type NoticeTone } from '../../state/notices';
import { Button, IconButton } from '../../ui/primitives/Button';

export interface NoticeAction { label: string; /** `bar`: the line, for a surface that gives the focus back when it closes. */ run: (bar: HTMLElement | null) => void; testId?: string }

/**
 * ONE SYSTEM NOTICE, wherever it is raised from: one line (icon, what happens,
 * until when) and, in the box a press opens, what it means in plain words and
 * what can be done. `SystemNoticeBar` holds the line of the gravest one.
 */
export function SystemNotice({ id, tone, icon, lead, title, children, actions = [], onDismiss, testId, phase }: {
  id: NoticeId;
  tone: NoticeTone;
  icon: ReactNode;
  title: string;
  /** Its first words, that the icon says too: they leave the line when others wait beside it and it has no room. */
  lead?: string;
  /** The explanation. */
  children?: ReactNode;
  /** The first one is the way out, and is on the line too where there is room. */
  actions?: readonly NoticeAction[];
  onDismiss?: () => void;
  testId?: string;
  /** Where it stands, for a notice that goes through steps. */
  phase?: string;
}) {
  const tr = useT();
  const first = useNotices((s) => s.entries[0]?.id === id);
  const order = useNotices((s) => s.entries.findIndex((e) => e.id === id));
  const line = useNotices((s) => s.line);
  const panel = useNotices((s) => s.panel);
  useLayoutEffect(() => noticeActions.raise({ id, tone }), [id, tone]);
  const full = [lead, title].filter(Boolean).join(' · ');
  return (
    <>
      {/* No pointer of its own: this is drawn into the bar's button from another tree, and a press on these words would
          never reach the button's handler. */}
      {first && line && createPortal(
        <span className="pointer-events-none flex min-w-0 flex-1 items-center gap-2" data-testid={testId} data-notice={id} data-phase={phase} role="status">
          <span className="notice-icon" data-tone={tone}>{icon}</span>
          <span className="min-w-0 flex-1 truncate tabular-nums">{lead && <span className="notice-lead">{lead} · </span>}<span className="notice-title">{title}</span></span>
        </span>,
        line,
      )}
      {panel && createPortal(
        <section data-notice-detail={id} style={{ order }} className="notice-detail">
          <div className="flex items-start gap-2">
            <span className="notice-icon mt-0.5" data-tone={tone}>{icon}</span>
            <h3 className="min-w-0 flex-1 break-words text-prose font-semibold text-app-text tabular-nums">{full}</h3>
            {onDismiss && <IconButton icon={X} label={tr('common.close')} onClick={onDismiss} className="-mr-1 -mt-0.5 h-6 w-6 !bg-transparent !shadow-none hover:!bg-app-hover coarse:-mr-2.5 coarse:-mt-2.5 coarse:h-11 coarse:w-11" />}
          </div>
          {children && <div className="mt-1 space-y-1 pl-5.5 text-compact leading-snug text-app-text-secondary">{children}</div>}
          {actions.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5 pl-5.5">
              {actions.map((a, i) => (
                <Button key={a.label} variant={i === 0 ? 'primary' : 'outline'} size="compact" testId={a.testId} onClick={() => noticeActions.run(a.run)} className="coarse:min-h-11">{a.label}</Button>
              ))}
            </div>
          )}
        </section>,
        panel,
      )}
    </>
  );
}
