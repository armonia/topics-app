/**
 * The confirmation of an administrator command from a phone (CHAT-RUN-06),
 * inside its run: the whole command, then the passkey of this device (Face ID
 * on an iPhone) signs exactly what is shown. The Mac service verifies it.
 * No password is asked, taken or carried.
 */
import { useEffect, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { Button } from '../../ui/primitives/Button';
import { apiErrorCode, commandRunsApi } from '../../lib/api';
import type { AdminConfirm } from '../../../../shared/command-runs';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';

// Destructured: any other form hides the module's unused exports from the dead code check.
async function loadSigner() {
  const { signAdminRun } = await import('../../lib/shell/passkey');
  return signAdminRun;
}

/** Printable ASCII and newlines: anything else may hide or imitate, as in the window of the Mac. */
const SHOWABLE = /^[\x20-\x7e\n]*$/;

const REFUSALS: Record<string, string> = {
  signature_expired: 'confirm.expired',
  signature_used: 'confirm.used',
  not_waiting: 'confirm.used',
};

export function CommandConfirmPrompt({ asked, command, sessionKey, runId, onAnswered }: {
  asked: AdminConfirm;
  /** The command of the block this run belongs to: only that one is signed. */
  command: string;
  sessionKey: string;
  runId: string;
  onAnswered: () => void;
}) {
  const tr = useT();
  const { isIOS } = useMobile();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const offered = asked.command === command && SHOWABLE.test(asked.command) && SHOWABLE.test(asked.cwd) && !asked.cwd.includes('\n');
  // Loaded before the tap: Safari gives the passkey sheet only to a click still fresh.
  useEffect(() => { void loadSigner(); }, []);

  const send = async (answer: Record<string, unknown>) => {
    try {
      await commandRunsApi.confirm(sessionKey, runId, { nonce: asked.nonce, ...answer });
    } catch (err) {
      setRefused(tr(REFUSALS[apiErrorCode(err) ?? ''] ?? 'confirm.failed'));
    } finally {
      onAnswered();
    }
  };
  const sign = async () => {
    setBusy(true);
    setRefused(null);
    const signAdminRun = await loadSigner();
    const signed = await signAdminRun(asked);
    if (signed) await send(signed);
    else setRefused(tr('confirm.notSigned'));
    setBusy(false);
  };
  const cancel = () => { setBusy(true); void send({ cancel: true }).finally(() => setBusy(false)); };

  return (
    // The code block is dark in both themes: the kit's controls take their dark colours.
    <div className="dark px-2.5 py-2 border-b border-white/5 text-gray-100" data-testid="command-run-confirm">
      <div className="flex items-start gap-1.5 text-mini font-medium">
        <ShieldCheck size={12} className="mt-0.5 shrink-0 text-amber-300" aria-hidden="true" />
        <span className="min-w-0">{tr('confirm.title')}</span>
      </div>
      {/* All of it, wrapped: what is signed is what is read. */}
      <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-prose leading-[1.5]" data-testid="command-run-confirm-command">{asked.command}</pre>
      <p className="mt-0.5 break-all font-mono text-mini text-gray-400">{tr('confirm.folder', { folder: asked.cwd })}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {offered && (
          <Button variant="primary" size="lg" className="h-11!" onClick={busy ? false : () => { void sign(); }} testId="command-run-confirm-sign">
            {tr(isIOS ? 'confirm.faceId' : 'confirm.passkey')}
          </Button>
        )}
        <Button variant="ghost" size="lg" className="h-11!" onClick={busy ? false : cancel} testId="command-run-confirm-cancel">
          {tr('confirm.cancel')}
        </Button>
      </div>
      <p className="mt-1 text-mini text-gray-500">{tr(offered ? 'confirm.once' : 'confirm.unshowable')}</p>
      {/* The space is there before the words are: nothing moves when they come. */}
      <p role="alert" className="min-h-4 text-mini leading-4 text-rose-400" data-testid="command-run-confirm-error">{refused}</p>
    </div>
  );
}
