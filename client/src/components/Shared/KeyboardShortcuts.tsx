import { useT } from '../../hooks/useT';
import { Dialog } from './Dialog';
// The ONE source of truth. The same registry generates the native shell's
// chord-forwarding allowlist (shortcuts_generated.rs) — add a chord once and
// both the window below and the desktop forwarder pick it up. See the file.
import { SHORTCUT_GROUPS } from '../../../../shared/shortcuts';
import { chordLabel, keyLabel } from '../../lib/shortcutLabel';
import { shortcutShownHere } from '../../lib/shortcutsShown';

interface KeyboardShortcutsProps {
  isOpen: boolean;
  onClose: () => void;
}

export function KeyboardShortcuts({ isOpen, onClose }: KeyboardShortcutsProps) {
  const t = useT();
  if (!isOpen) return null;

  return (
    <Dialog width="ask" title={t('shortcuts.title')} closeLabel={t('shortcuts.close')} onClose={onClose} testId="keyboard-shortcuts">
        <div className="space-y-5">
          {SHORTCUT_GROUPS.map(group => {
            const shortcuts = group.shortcuts.filter(shortcutShownHere);
            if (shortcuts.length === 0) return null;
            return (
              <div key={group.titleKey}>
                <h4 className="text-mini font-semibold text-app-text-muted uppercase tracking-wider mb-2">{t(group.titleKey)}</h4>
                <div className="space-y-1.5">
                  {shortcuts.map(s => (
                    <div key={s.labelKey} className="flex items-center justify-between gap-3">
                      <span className="text-compact text-app-text-secondary">{t(s.labelKey)}</span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {s.keys.map((k, i) => <kbd key={i} className="kbd">{keyLabel(k)}</kbd>)}
                        {/* The alias only when it READS different: on Windows
                            ⌃⇧Tab and ⌘⇧Tab are the same caption. */}
                        {s.alias && chordLabel(s.alias) !== chordLabel(s.keys) && (
                          <>
                            <span className="px-0.5 text-mini text-app-text-muted">/</span>
                            {s.alias.map((k, i) => <kbd key={`a${i}`} className="kbd">{keyLabel(k)}</kbd>)}
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
    </Dialog>
  );
}
