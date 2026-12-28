/**
 * The password a running command asks for, inside its run (CHAT-RUN-06):
 * between the header and the output, never a window of its own. Drawn only from
 * the question the server holds open, so no output can imitate it.
 *
 * The password lives in this field until it is sent and nowhere else.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Lock } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { TextField } from '../../ui/primitives/Field';
import { commandRunsApi, apiErrorCode, type PasswordPrompt } from '../../lib/api';
import { useT } from '../../hooks/useT';
import { isComposingKey } from '../../lib/isComposingKey';

/** Is the person typing somewhere else? Then the field must not take the focus. */
function typingElsewhere(): boolean {
  const at = document.activeElement;
  return !!at && !!at.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .xterm');
}

export function CommandPasswordPrompt({ prompt, sessionKey, runId, onAnswered }: {
  prompt: PasswordPrompt;
  sessionKey: string;
  runId: string;
  /** The question changed or left: read the runs again. */
  onAnswered: () => void;
}) {
  const tr = useT();
  const [value, setValue] = useState('');
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  // A touch screen has no hover: a tap shows the whole line.
  const [wholeCommand, setWholeCommand] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // Over plain http from another device the password is not even typed.
  const secure = typeof window === 'undefined' || window.isSecureContext !== false;
  const checking = prompt.phase === 'checking';

  // A new question (the first one, or again after a wrong password).
  useEffect(() => {
    if (checking) return;
    setValue('');
    setRefused(null);
    if (!typingElsewhere()) inputRef.current?.focus({ preventScroll: true });
  }, [prompt.id, checking]);

  const send = async (answer: { password: string } | { cancel: true }) => {
    setSending(true);
    setRefused(null);
    try {
      await commandRunsApi.answerPassword(sessionKey, runId, { promptId: prompt.id, ...answer });
    } catch (err) {
      const code = apiErrorCode(err);
      // `prompt_gone`: the list says what became of it.
      if (code !== 'prompt_gone') setRefused(tr(code === 'insecure_connection' ? 'pass.insecure' : code === 'person_only' ? 'pass.unsigned' : 'pass.failed'));
    } finally {
      setSending(false);
      onAnswered();
    }
  };

  const confirm = () => {
    if (!value || sending || checking) return;
    const password = value;
    setValue('');
    void send({ password });
  };
  const cancel = () => { setValue(''); void send({ cancel: true }); };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' && e.key !== 'Escape') return;
    if (isComposingKey(e)) return;
    // Esc would otherwise reach the chat and stop the turn.
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Enter') confirm();
    else cancel();
  };

  const wrong = prompt.attempt > 1 && !checking;
  return (
    // The code block is dark in both themes: the kit's controls take their dark colours.
    <div className="dark px-2.5 py-2 border-b border-white/5 text-gray-100" data-testid="command-run-password">
      <div className="flex items-start gap-1.5 text-mini font-medium">
        <Lock size={12} className="mt-0.5 shrink-0 text-amber-300" aria-hidden="true" />
        <span className="min-w-0">{tr('pass.title', { user: prompt.user, host: prompt.host })}</span>
      </div>
      <Button
        variant="ghost"
        size="sm"
        className="mt-0.5 h-auto! w-full justify-start! px-0! font-mono text-mini text-gray-400"
        title={prompt.command}
        expanded={wholeCommand}
        onClick={() => setWholeCommand((w) => !w)}
        testId="command-run-password-command"
      >
        <span className={`min-w-0 text-left ${wholeCommand ? 'whitespace-pre-wrap break-all' : 'truncate'}`}>{prompt.command}</span>
      </Button>
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        {secure ? (
          <>
            <TextField
              type="password"
              verbatim
              size="lg"
              value={value}
              onChange={setValue}
              ariaLabel={tr('pass.field')}
              placeholder={tr('pass.field')}
              inputRef={inputRef}
              onKeyDown={onKeyDown}
              className="basis-full sm:basis-64"
              testId="command-run-password-input"
            />
            <Button variant="primary" size="lg" className="h-11!" onClick={value && !sending && !checking ? confirm : false} testId="command-run-password-confirm">
              {tr('pass.confirm')}
            </Button>
          </>
        ) : (
          <p className="basis-full text-mini text-amber-200">{tr('pass.insecure')}</p>
        )}
        <Button variant="ghost" size="lg" className="h-11!" onClick={cancel} testId="command-run-password-cancel">
          {tr('pass.cancel')}
        </Button>
      </div>
      {/* The space is there before the words are: nothing moves when they come. */}
      <p role="alert" className="mt-1 min-h-4 text-mini leading-4 text-rose-400" data-testid="command-run-password-error">
        {refused ?? (wrong ? tr('pass.wrong') : '')}
      </p>
    </div>
  );
}
