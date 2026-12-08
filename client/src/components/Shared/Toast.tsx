import { useState, useEffect, useCallback, useMemo, createContext, useContext } from 'react';
import { useT } from '../../hooks/useT';
import { useMobile } from '../../hooks/useMobile';
import { Check, X, AlertTriangle, Info } from 'lucide-react';
import { generateUUID } from '../../utils/uuid';
import { MOTION } from '../../lib/motion';
import { prefersReducedMotion } from '../../lib/reducedMotion';

type ToastType = 'success' | 'error' | 'info' | 'warning';

/**
 * Un bottone dentro il toast — nato per l'«Annulla» dello sfissaggio.
 *
 * Un avviso che dice solo «è successo» a una cosa che l'utente non voleva
 * perdere lo lascia dov'era: sa il danno, non ha il rimedio. Il rimedio deve
 * stare nello stesso posto e nello stesso momento dell'avviso, perché è lì che
 * la mano è ancora sul gesto. Cliccandolo il toast si chiude da sé: l'azione è
 * una sola, e restare aperto suggerirebbe che se ne possa fare un'altra.
 */
export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: string;
  type: ToastType;
  message: string;
  duration?: number;
  action?: ToastAction;
}

/**
 * DUE CONTEXT, E IL MOTIVO STA NEL COSTO.
 *
 * Chi manda un toast (17+ componenti, `ChatPane` compreso) e chi DISEGNA la
 * lista sono due popoli diversi: i primi vogliono solo delle funzioni, il
 * secondo vuole lo stato. Con un context solo il valore cambiava identità a
 * ogni render del provider — cioè a ogni render di App, perché l'oggetto era un
 * letterale nudo — e React sveglia OGNI consumatore quando l'identità cambia.
 * Quel risveglio attraversa `React.memo` e la bailout di `PaneKeepAlive`, quindi
 * arrivava dentro pane congelate e invisibili: `chatPanePropsEqual` esiste
 * proprio per fermare quel traffico, e questo lo scavalcava.
 *
 * Da qui la separazione: `ToastApiContext` non cambia MAI dopo il mount (i
 * mittenti non si ri-renderizzano più per colpa di un toast altrui), e la lista
 * viaggia su `ToastStateContext`, che ha un solo consumatore, l'outlet.
 */
interface ToastApi {
  toast: (type: ToastType, message: string, duration?: number, action?: ToastAction) => void;
  success: (message: string, duration?: number, action?: ToastAction) => void;
  error: (message: string, duration?: number, action?: ToastAction) => void;
  info: (message: string, duration?: number, action?: ToastAction) => void;
  warning: (message: string, duration?: number, action?: ToastAction) => void;
  removeToast: (id: string) => void;
  /** Mounted-outlet bookkeeping. Used by the root-level fallback outlet
   *  in App.tsx so we don't double-render the same toast list when a
   *  scoped outlet (e.g. ProjectWindow's) is also visible. The first
   *  non-fallback outlet to mount wins; the fallback shows up only when
   *  it has no scoped peer. */
  registerOutlet: () => () => void;
}

interface ToastState {
  toasts: Toast[];
  scopedOutletCount: number;
}

const ToastApiContext = createContext<ToastApi | null>(null);
const EMPTY_STATE: ToastState = { toasts: [], scopedOutletCount: 0 };
const ToastStateContext = createContext<ToastState>(EMPTY_STATE);

/** Fuori da `<ToastProvider>` (App stessa, che è chi lo renderizza) il toast è
 *  muto. È una COSTANTE di modulo e non un letterale nuovo a ogni chiamata: chi
 *  mette `toast` fra le dipendenze di un `useCallback` deve poterlo fare anche
 *  qui, senza che l'assenza del provider gli rifaccia le callback a ogni render. */
const NO_TOAST_API: ToastApi = {
  toast: () => {}, success: () => {}, error: () => {}, info: () => {}, warning: () => {},
  removeToast: () => {},
  registerOutlet: () => () => {},
};

// eslint-disable-next-line react-refresh/only-export-components -- idiomatic Context hook colocated with its ToastProvider/ToastOutlet components; splitting it out would fragment the toast module for no runtime benefit
export function useToast(): ToastApi {
  return useContext(ToastApiContext) ?? NO_TOAST_API;
}

const styles: Record<ToastType, { bg: string; icon: React.ReactNode }> = {
  success: { bg: 'bg-emerald-600', icon: <Check size={13} strokeWidth={2.5} /> },
  error:   { bg: 'bg-red-600',     icon: <X size={13} strokeWidth={2.5} /> },
  warning: { bg: 'bg-amber-500',   icon: <AlertTriangle size={13} strokeWidth={2.5} /> },
  info:    { bg: 'bg-blue-500',    icon: <Info size={13} strokeWidth={2.5} /> },
};

function ToastItem({ toast: t, onRemove }: { toast: Toast; onRemove: (id: string) => void }) {
  const tr = useT();
  const [state, setState] = useState<'enter' | 'visible' | 'exit'>('enter');

  useEffect(() => {
    requestAnimationFrame(() => setState('visible'));
    const dur = t.duration || 3000;
    // The exit starts one fade before the removal: `duration-fast` below.
    const exitTimer = setTimeout(() => setState('exit'), dur - MOTION.fast);
    const removeTimer = setTimeout(() => onRemove(t.id), dur);
    return () => { clearTimeout(exitTimer); clearTimeout(removeTimer); };
  }, [t.id, t.duration, onRemove]);

  // THE CLOSE BUTTON LEAVES THE WAY THE TIMER DOES. It removed the toast in
  // one frame while the timed dismissal faded it: the same card, two exits.
  // Now it plays the same `exit` state for one `fast` fade, then removes; with
  // reduced motion there is no fade to wait for, so it goes at once.
  const dismiss = useCallback(() => {
    if (prefersReducedMotion()) { onRemove(t.id); return; }
    setState('exit');
    setTimeout(() => onRemove(t.id), MOTION.fast);
  }, [onRemove, t.id]);

  const { bg, icon } = styles[t.type];

  return (
    <div
      // The handle every E2E uses to read a toast without guessing at its text
      // in a second language. `toast-action` was already here; the container was
      // not, so a test could only reach it through `getByText`.
      data-testid="toast"
      // `items-start` and not `items-center`: a message on two lines keeps the
      // icon and the close button on the FIRST line, where they belong.
      className={`flex items-start gap-2 px-3 py-2 rounded-lg shadow-lg text-mini font-medium text-white transition-all duration-fast ${bg} ${
        state === 'enter' ? 'opacity-0 translate-y-2' :
        state === 'exit'  ? 'opacity-0 -translate-y-1' :
                            'opacity-100 translate-y-0'
      }`}
    >
      <span className="flex-shrink-0 opacity-90">{icon}</span>
      {/* WRAP, DO NOT TRUNCATE. `truncate` cut every sentence longer than the
          320px of the box, which on an error means the half that says WHY is
          the half thrown away: "I terminali non sono disponibili in questa   allow-italian: quoted UI string
          insta…". Three lines is the cap — past that it is a dialog, not a
          toast — and the ellipsis stays for the pathological case. */}
      <span className="flex-1 min-w-0 line-clamp-3">{t.message}</span>
      {t.action && (
        <button
          data-testid="toast-action"
          onClick={() => { t.action!.onClick(); onRemove(t.id); }}
          className="flex-shrink-0 px-1.5 py-0.5 -my-0.5 rounded font-semibold underline underline-offset-2 decoration-white/40 hover:bg-white/15 transition-colors"
        >
          {t.action.label}
        </button>
      )}
      <button aria-label={tr('toast.close')} onClick={dismiss} className="flex-shrink-0 opacity-60 hover:opacity-100 transition-opacity">
        <X size={12} />
      </button>
    </div>
  );
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [scopedOutletCount, setScopedOutletCount] = useState(0);

  const removeToast = useCallback((id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  const addToast = useCallback((type: ToastType, message: string, duration = 3000, action?: ToastAction) => {
    const id = generateUUID();
    setToasts(prev => [...prev.slice(-4), { id, type, message, duration, action }]);
  }, []);

  const registerOutlet = useCallback(() => {
    setScopedOutletCount((n) => n + 1);
    return () => setScopedOutletCount((n) => Math.max(0, n - 1));
  }, []);

  // Le tre callback qui sopra hanno dipendenze vuote, quindi questo oggetto si
  // costruisce UNA volta per mount e non cambia mai più: è tutta la promessa di
  // `ToastApiContext`, e il test che la tiene è `Toast.test.ts`.
  const api = useMemo<ToastApi>(() => ({
    toast: addToast,
    success: (msg, dur, action) => addToast('success', msg, dur, action),
    error: (msg, dur, action) => addToast('error', msg, dur || 5000, action),
    info: (msg, dur, action) => addToast('info', msg, dur, action),
    warning: (msg, dur, action) => addToast('warning', msg, dur || 4000, action),
    removeToast,
    registerOutlet,
  }), [addToast, removeToast, registerOutlet]);

  const state = useMemo<ToastState>(() => ({ toasts, scopedOutletCount }), [toasts, scopedOutletCount]);

  return (
    <ToastApiContext.Provider value={api}>
      <ToastStateContext.Provider value={state}>
        {children}
      </ToastStateContext.Provider>
    </ToastApiContext.Provider>
  );
}

/**
 * Renders toasts inside the nearest relative-positioned ancestor.
 * Place this inside the project container to scope toasts to that area.
 * Falls back to fixed bottom-right if used without a positioned parent.
 *
 * `fallback` outlets only render when no other (scoped) outlet is mounted —
 * use this at the root of App so global toasts (e.g. agent completion)
 * surface even when the user isn't inside a project, without
 * double-rendering when ProjectWindow's scoped outlet is also visible.
 */
export function ToastOutlet({ fixed = false, fallback = false }: { fixed?: boolean; fallback?: boolean }) {
  // L'UNICO consumatore della lista. Tenerlo l'unico è il punto della
  // separazione dei due context: se un mittente tornasse a leggere di qui, ogni
  // toast lo sveglierebbe di nuovo.
  const { toasts, scopedOutletCount } = useContext(ToastStateContext);
  const { removeToast, registerOutlet } = useToast();
  const { isMobile } = useMobile();

  // Only scoped (= non-fallback) outlets register. The fallback then
  // checks the count and bows out if a scoped outlet is mounted.
  useEffect(() => {
    if (fallback) return;
    return registerOutlet();
  }, [fallback, registerOutlet]);

  if (fallback && scopedOutletCount > 0) return null;
  if (toasts.length === 0) return null;

  // On a phone the fixed outlet sat 16px off the glass: over the bottom bar
  // (z 60) and inside the home indicator's band, with its corners on the
  // screen's curve. There it stands above the bar, or above the band when the
  // bar is not mounted, edge to edge within the side insets.
  const phone = fixed && isMobile;
  const posClass = phone
    ? 'fixed z-[100]'
    : fixed
      ? 'fixed bottom-4 right-4 z-[100] max-w-xs'
      : 'absolute bottom-3 left-3 right-3 z-50';
  const phoneStyle = phone
    ? {
        bottom: 'calc(max(var(--mobile-chrome-h, 0px), env(safe-area-inset-bottom, 0px)) + 8px)',
        left: 'calc(env(safe-area-inset-left, 0px) + 12px)',
        right: 'calc(env(safe-area-inset-right, 0px) + 12px)',
      }
    : undefined;

  return (
    <div className={`${posClass} flex flex-col gap-1.5 pointer-events-auto`} style={phoneStyle} data-testid="toast-outlet">
      {toasts.map(t => <ToastItem key={t.id} toast={t} onRemove={removeToast} />)}
    </div>
  );
}
