// SessionConfigPopover — the per-chat knobs you actually want to change MID
// conversation, in one place, reachable from the composer.
//
// Before this they were scattered and half-hidden:
//   - EFFORT lived inside the provider/model popover, below a provider search
//     field, behind a trigger labelled "Provider & model". The composer showed
//     the current tier only as a non-clickable badge, so "change the effort"
//     meant opening a menu about something else.
//
// L'effort passa dal funnel `onEffortChange` che esisteva già (e che respawna
// una CLI a riposo): qui non si inventa niente, si dà una superficie a uno stato
// per-topic che il composer aveva già in mano.
//
// Qui c'era anche AUTONOMIA, rimossa il 30/07: mostrava "Chiedi — Approvi ogni
// azione" selezionato su ogni topic mentre lo spawn usa `bypassPermissions`.
// Non è collegabile finché il server non gestisce il canale di permesso della
// CLI — vedi openspec/changes/autonomy-level-needs-permission-channel/.
import { EffortBadge } from './EffortBadge';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { createPortal } from 'react-dom';
import { RotateCcw } from 'lucide-react';
import { useDismissable } from '@/hooks/useDismissable';
import { POPOVER_PANEL, POPOVER_MARGIN, Z_POPOVER } from '@/lib/popoverStyles';
import { useExitGhost } from '@/lib/exitGhost';
import { toFixed } from '@/lib/fixedFrame';
import { useProvidersSnapshot } from '@/hooks/useProvidersSnapshot';
import {
  EFFORT_TIERS,
  effortIndex,
  resolveShownEffortTier,
  type ProviderSelection,
} from '@/lib/effortTiers';


/** Own width — lets the horizontal clamp work without a measure pass. */
const PANEL_W = 260;

interface SessionConfigPopoverProps {
  /** Per-topic effort override; null = provider default. */
  effort: string | null;
  onEffortChange?: (effort: string | null) => void;
  /** Absent when the active provider exposes no effort tiers. */
  effortSupported: boolean;
  /** Override provider/modello in forza, per risalire al tier di DEFAULT: senza
   *  quello lo slider non saprebbe dove mettere il pollice quando non c'è
   *  override, e "default" resterebbe una parola senza posizione. */
  providerOverride?: ProviderSelection | null;
  defaultProviderLabel?: string;
  /** Filled with this panel's door, for a typed `/effort`. */
  openRef?: React.RefObject<(() => void) | null>;
}

export function SessionConfigPopover({
  effort,
  onEffortChange,
  effortSupported,
  providerOverride,
  defaultProviderLabel,
  openRef,
}: SessionConfigPopoverProps) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  useDismissable({ open, onClose: () => setOpen(false), refs: [panelRef, btnRef] });
  // The panel exists once it is placed (`pos`), and that is when the exit arms.
  useExitGhost(panelRef, open && pos !== null);

  // Stessa risoluzione del picker (lib/effortTiers.ts): il tier di default è
  // quello del provider attivo, ed è il riferimento contro cui si legge
  // l'override per-topic.
  const { snapshot } = useProvidersSnapshot();
  const entries = useMemo(() => snapshot?.providers ?? [], [snapshot]);
  const defaultTier = useMemo(
    () => resolveShownEffortTier(entries, null, providerOverride ?? null, defaultProviderLabel),
    [entries, providerOverride, defaultProviderLabel],
  );

  // Il pollice sta SEMPRE da qualche parte: sull'override se c'è, altrimenti
  // sul default del provider. Se nemmeno quello si conosce (provider senza
  // tier, snapshot non ancora arrivato) si parte da 'high', il centro scala,
  // ma senza spacciarlo per un valore in forza: la riga sotto dice quale dei
  // due casi è.
  const sliderTier = effort ?? defaultTier ?? null;
  const sliderIndex = Math.max(0, effortIndex(sliderTier) >= 0 ? effortIndex(sliderTier) : 2);
  // Quello che il trigger MOSTRA: lo stesso valore del pollice dello slider —
  // l'override se c'è, altrimenti il default del provider. Non è un dettaglio
  // grafico: un badge che compariva solo con l'override lasciava il caso comune
  // (nessun override) senza nessun numero, cioè con un bottone che non diceva
  // cosa governava. `null` solo quando l'effort in forza non si conosce davvero,
  // ed è l'unico caso in cui si torna all'icona: meglio nessun numero che uno
  // inventato.
  const shownTier = resolveShownEffortTier(entries, effort, providerOverride ?? null, defaultProviderLabel);

  // Opens ABOVE the composer (it sits at the bottom of the pane), so the
  // anchor is the button's top edge. Clamped on both axes.
  const placePanel = () => {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const top = Math.max(POPOVER_MARGIN, r.top - 8);
    setPos(toFixed({
      top,
      left: Math.max(
        POPOVER_MARGIN,
        Math.min(r.left, window.innerWidth - PANEL_W - POPOVER_MARGIN),
      ),
      // The room above the button is what the eye sees: measured in client
      // coordinates, so it does not move into the fixed frame with `top`.
      maxHeight: top - POPOVER_MARGIN,
    }));
  };
  // A typed `/effort` opens this panel, the one place the effort is set.
  // Opened by the command, the focus goes inside, on the slider (CMDUI-02).
  const focusOnOpenRef = useRef(false);
  useEffect(() => {
    if (!openRef) return;
    openRef.current = () => { focusOnOpenRef.current = true; placePanel(); setOpen(true); };
    return () => { openRef.current = null; };
  });
  useEffect(() => {
    if (!open || !pos || !focusOnOpenRef.current) return;
    focusOnOpenRef.current = false;
    panelRef.current?.querySelector<HTMLInputElement>('[data-testid="session-effort-slider"]')?.focus();
  }, [open, pos]);

  // With neither knob available there is nothing to show — stay invisible
  // rather than offer an empty panel.
  // Rimasto solo l'effort (piu' l'etichetta del provider, informativa): senza
  // supporto all'effort il popover non ha piu' niente da mostrare. Prima la
  // guardia teneva in vita anche il caso "solo autonomia".
  if (!effortSupported) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={() => {
          placePanel();
          setOpen((v) => !v);
        }}
        className={`flex-shrink-0 flex items-center justify-center h-8 coarse:h-11 coarse:min-w-11 px-1.5 rounded-lg transition-colors ${
          open ? 'bg-app-hover text-app-text' : 'text-app-text-muted hover:bg-app-hover hover:text-app-text'
        }`}
        title={shownTier
          ? effort
            ? tr('chat.effort.set', { effort, fallback: defaultTier ? tr('chat.effort.providerDefaultIs', { tier: defaultTier }) : '' })
            : tr('chat.effort.fromProvider', { tier: shownTier })
          : tr('chat.config.effort')}
        aria-label={shownTier
          ? tr('chat.config.aria', { tier: shownTier, how: effort ? tr('chat.effort.setSuffix') : tr('chat.effort.defaultSuffix') })
          : tr('chat.config')}
        aria-expanded={open}
        data-testid="chat-session-config"
      >
        {/* IL VALORE AL POSTO DELL'ICONA. Un `SlidersHorizontal` dice "qui si
            regola qualcosa" e nient'altro: il tier in forza — l'unica cosa che
            questo bottone governa — stava sul bottone del MODELLO, cioè su un
            controllo che apre un'altra lista e non lo cambia. Adesso il numero è
            sul controllo che lo cambia, ed è l'icona a essere superflua.
            SLOT A LARGHEZZA FISSA: le sigle vanno da 3 (LOW) a 6 (MEDIUM)
            caratteri, e l'icona ne occupa 16 di pixel. A larghezza libera ogni
            cambio di effort — e l'arrivo stesso dello snapshot dei provider —
            avrebbe spostato tutto ciò che sta a destra nella barra. Con lo slot
            fisso e il testo centrato non si muove un pixel, in nessuno dei tre
            stati.
            AS WIDE AS THE WIDEST LABEL, NOT FIXED NOR FREE: a fixed 42-pixel
            slot let the two longest labels spill out of the pill (seen at 402 and at
            1440), a free one moved the whole bar at every effort change
            (EFFORTUI-01). Invisible copies of those two labels share the grid cell with
            the real one, so the slot is always as wide as the longest label
            and the visible pill fills it. */}
        <span className="grid items-center justify-items-stretch">
          <EffortBadge tier="medium" overridden={false} testId="session-effort-badge-sizer" className="invisible col-start-1 row-start-1 whitespace-nowrap" />
          <EffortBadge tier="xhigh" overridden={false} testId="session-effort-badge-sizer-extra" className="invisible col-start-1 row-start-1 whitespace-nowrap" />
          <EffortBadge tier={shownTier} overridden={!!effort} className="col-start-1 row-start-1 whitespace-nowrap" />
        </span>
      </button>

      {open && pos && createPortal(
        <div
          ref={panelRef}
          className={`fixed ${POPOVER_PANEL} p-3 overflow-y-auto overscroll-contain`}
          style={{
            // translateY(-100%) puts the panel entirely above the trigger
            // without needing to measure its height first.
            top: pos.top,
            left: pos.left,
            width: PANEL_W,
            transform: 'translateY(-100%)',
            maxHeight: pos.maxHeight,
            zIndex: Z_POPOVER,
          }}
          data-testid="chat-session-config-panel"
        >
          {effortSupported && onEffortChange && (
            <div className="mb-3">
              <div className="flex items-center justify-between mb-1.5">
                <span className="text-mini font-semibold uppercase tracking-wider text-app-text-tertiary">
                  Effort
                </span>
                {effort && (
                  <button
                    type="button"
                    onClick={() => onEffortChange(null)}
                    className="flex items-center gap-1 text-mini text-app-text-muted hover:text-app-text transition-colors"
                    title={tr('chat.effort.reset')}
                  >
                    <RotateCcw size={10} />
                    Default
                  </button>
                )}
              </div>
              {/* Slider, non pill: la scala low→max è ORDINATA, e cinque
                  bottoni affiancati non lo dicono. Trascinare sul tier che è
                  già il default del provider CANCELLA l'override, così la
                  topic continua a seguire il default se cambia. */}
              <input
                type="range"
                min={0}
                max={EFFORT_TIERS.length - 1}
                step={1}
                value={sliderIndex}
                onChange={(e) => {
                  const tier = EFFORT_TIERS[Number(e.target.value)];
                  onEffortChange(tier === defaultTier ? null : tier);
                }}
                aria-label={tr('chat.config.reasoningEffort')}
                aria-valuetext={EFFORT_TIERS[sliderIndex]}
                data-testid="session-effort-slider"
                data-effort-tier={EFFORT_TIERS[sliderIndex]}
                data-effort-overridden={effort ? 'true' : undefined}
                className="w-full accent-primary cursor-pointer"
              />
              <div className="flex justify-between mt-0.5">
                {EFFORT_TIERS.map((t, i) => (
                  <span
                    key={t}
                    data-testid={`session-effort-${t}`}
                    className={`text-mini uppercase tracking-wide ${
                      i === sliderIndex
                        ? effort
                          ? 'text-primary font-semibold'
                          : 'text-app-text-secondary font-semibold'
                        : 'text-app-text-muted'
                    }`}
                  >
                    {t}
                  </span>
                ))}
              </div>
              <div className="mt-1 text-mini text-app-text-muted">
                {effort
                  ? `Override per questa chat${defaultTier ? ` · default ${defaultTier}` : ''}`
                  : defaultTier
                    ? `Default del provider (${defaultTier})`
                    : 'Default del provider'}
              </div>
            </div>
          )}

          {/* Il selettore "Autonomia" stava qui, e MENTIVA: mostrava "Chiedi —
              Approvi ogni azione" selezionato su ogni topic (è il default di
              schema, tutti i 461 nel DB reale) mentre lo spawn usa
              `bypassPermissions`. I livelli non sono collegabili finché il
              server non gestisce il canale di permesso della CLI —
              `can_use_tool` non compare da nessuna parte, quindi un
              `--permission-mode` che CHIEDE lascia il turno appeso al watchdog.
              Motivo e piano in
              openspec/changes/autonomy-level-needs-permission-channel/.
              Colonna, PATCH e tipo restano intatti. */}

        </div>,
        document.body,
      )}
    </>
  );
}
