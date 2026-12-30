/** The round-cornered Send of a field: the chat's and an open question's are this one button. */
import { Send } from 'lucide-react';
import { PressArea } from '../../ui/primitives/Bare';
import { Spinner } from '../Shared/Spinner';
import { COMPOSER_ICON_BUTTON } from './composerStyles';

const TONE = {
  send: 'bg-primary text-white hover:bg-primary-hover',
  // Amber like the question on screen: same colour, same thing.
  answer: 'bg-amber-500 text-white hover:bg-amber-600',
  queue: 'bg-orange-500 text-white hover:bg-orange-600',
  idle: 'bg-transparent text-app-placeholder',
} as const;

export function SendIconButton({ tone, label, title = label, sending = false, disabled = false, onClick, className = COMPOSER_ICON_BUTTON, testId, action }: {
  tone: keyof typeof TONE;
  /** Its accessible name. */
  label: string;
  title?: string;
  /** On its way: the ring takes the glyph's place. */
  sending?: boolean;
  disabled?: boolean;
  /** Absent: it submits the form around it. */
  onClick?: () => void;
  /** Its box, and its place where the field has one. */
  className?: string;
  testId?: string;
  action?: string;
}) {
  return (
    <PressArea
      onClick={onClick ?? ((e) => e.currentTarget.form?.requestSubmit())}
      data-testid={testId}
      data-composer-action={action}
      disabled={disabled}
      className={`${className} flex items-center justify-center rounded-lg transition-all ${TONE[sending ? 'send' : tone]}`}
      title={title}
      aria-label={label}
    >
      {/* `current`: the button already carries its colour, and the ring takes it. */}
      {sending ? <Spinner size="sm" tone="current" /> : <Send size={14} />}
    </PressArea>
  );
}
