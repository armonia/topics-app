/**
 * THE SESSION PROFILE OF A CHAT, IN ONE PILL (card 2e4d42e3).
 *
 * The composer row used to carry three controls for one idea, how this chat
 * answers: the model chip, the effort pill and the Fast lightning. In a
 * narrow pane they pushed each other out of the row, and two of them said
 * nothing new most of the time (the default effort, Fast off).
 *
 * The pill names the model and nothing else while the chat follows its
 * default profile (`useSessionDefaults`, over the provider's own default).
 * Effort and Fast appear on it only when the chat departs from that profile,
 * Fast with its cost. A click opens ONE panel with four sections side by
 * side in depth, none nested in another: the model (the selector's own list,
 * with the check on the model in use), the effort, Fast, and the model the
 * sub-agents are delegated to. Run in Topics sits at its foot.
 *
 * The panel is the shared `ModelSelector` (its `Menu`, its levels, its lazy
 * chunk): the other three sections are its footer, not a second popover.
 */
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ChevronDown, Route, Zap } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { primeSessionDefaults, useSessionDefaults } from '../../hooks/useSessionDefaults';
import { sessionDefaultsApi } from '../../lib/api';
import { ModelSelector } from '../Shared/ModelSelector/ModelSelector';
import { RoutingBand } from '../Shared/ModelSelector/RoutingBand';
import { routeOf } from '../Shared/ModelSelector/routing';
import { loadModelList, modelListReady } from '../Shared/ModelSelector/modelListLazy';
import { isChunkLoadError, isChunkUnreachable } from '../../lib/chunkReloadGuard';
import { EFFORT_TIERS, providerEffortTier, resolveEffectiveProvider } from '../../lib/effortTiers';
import { effortBadgeLabel } from '../../lib/effortBadgeLabel';
import type { FastModeUi } from '../../lib/fastMode';
import { chatRouteTarget, chatTopicsRoute } from '../../lib/topicsRoutingGate';
import { effectiveTopicsRouting } from '../../../../shared/task-coding-models';
import { SUBAGENT_MODELS } from '../../../../shared/subagent-models';
import { modelTriggerText } from '../../lib/modelLabel';
import { HOME_ANCHOR_ATTR, HOME_ANCHOR_FOCUSED_ATTR, OPEN_MODEL_SELECTOR_EVENT, type OpenModelSelectorDetail } from '../../lib/openHome';
import type { ProvidersTarget } from '../Settings/AIProvidersSection';
import { Spinner } from '../Shared/Spinner';
import { Button } from '../../ui/primitives/Button';

export interface ProviderModelOverride {
  provider: string;
  model: string;
}

/** Which section a door outside the pill puts the focus in. */
export type ProfileSection = 'model' | 'effort' | 'fast';

/** Tall enough for the models and the three sections under them. */
const PANEL_MAX_PX = 640;
/** Room (px) on the roomier side of the pill from which the profile sections open spread out. */
const ROOMY_PX = 560;

const SECTION = 'shrink-0 border-t border-app-border px-3 py-1.5';
const SECTION_TITLE = 'text-mini font-semibold uppercase tracking-wider text-app-text-tertiary';
const SEGMENT = 'h-7 coarse:h-11 min-w-0 flex-1 truncate rounded-md px-1 text-mini font-medium transition-colors';
const SEGMENT_ON = 'bg-primary/15 text-app-text ring-1 ring-inset ring-primary/40';
const SEGMENT_OFF = 'bg-app-inset text-app-text-secondary hover:bg-app-hover hover:text-app-text';

interface Props {
  override: ProviderModelOverride | null;
  defaultProviderLabel?: string;
  /** The topic's model when no runtime is pinned (what `/model` writes): the
   *  server judges the route on it, so the pill and the band do too. */
  pinnedModel?: string | null;
  /** The model Automatic moved this chat up to (MSEL-15). */
  autoModel?: string | null;
  onChange: (override: ProviderModelOverride | null) => void;
  /** «Automatico» within one engine (an engine that lists no model, revision
   *  §3.7): the chat's provider, with no model of its own. */
  onProviderOnly?: (provider: string) => void;
  /** AICTRL-01 switch: null = never set explicitly (legacy topics: fallback). */
  topicsRouting?: boolean | null;
  onTopicsRoutingChange?: (next: boolean) => void;
  /** Per-topic effort override; null = follow the default profile. */
  effort?: string | null;
  onEffortChange?: (effort: string | null) => void;
  /** The topic's Fast flag and what the CLI says about it (`fastModeUi`);
   *  `fast` null = Fast cannot be served here, the section is not drawn. */
  fastMode?: boolean;
  fast?: FastModeUi | null;
  onToggleFastMode?: () => void;
  /** The phone layout: the pill is as tall as a finger, whatever points. */
  tall?: boolean;
  /** The project whose default profile this chat follows (null = global). */
  projectId?: string | null;
  /** Filled with the panel's door, for a typed `/model`, `/effort`, ⌘⇧M and
   *  the Fast door; `toggle` closes it when open. */
  openRef?: React.RefObject<((mode?: 'open' | 'toggle', section?: ProfileSection) => void) | null>;
  /** Filled with the door to Claude Code's detail inside this panel, for a
   *  typed `/usage` or `/cost`; the focus goes back to `returnFocus` on close. */
  openProvidersRef?: React.RefObject<((returnFocus?: HTMLElement | null) => void) | null>;
  /** What is in use, in words, for the row of the «+» that opens this panel. */
  onSaid?: (said: ProfileSaid) => void;
  /** This pill's pane is the focused one: a door with no anchor (the palette) opens here. */
  paneFocused?: boolean;
  /** Who gets the focus once the panel closes, when it is not the pill: the field it was opened from. */
  returnFocus?: React.RefObject<HTMLElement | null>;
  /** Which edge of the pill the panel keeps: the right one where the pill ends a row. */
  align?: 'left' | 'right';
}

/**
 * A door that named a section puts the focus on its live control once the
 * panel is placed (CMDUI-02), after the model search took it.
 */
function focusSectionSoon(sectionRef: React.RefObject<ProfileSection | null>) {
  const section = sectionRef.current;
  if (!section) return;
  let frames = 0;
  const tick = () => {
    const target = document.querySelector<HTMLElement>(
      section === 'effort'
        ? '[data-testid="session-profile-section-effort"] [aria-pressed="true"], [data-testid="session-profile-section-effort"] button'
        : '[data-testid="session-profile-fast"]',
    );
    if (target && target.offsetParent !== null) {
      sectionRef.current = null;
      target.focus({ preventScroll: true });
      return;
    }
    if (frames++ < 20) requestAnimationFrame(tick);
  };
  requestAnimationFrame(() => requestAnimationFrame(tick));
}

/** What the rows of the «+» say of a chat's profile. */
export interface ProfileSaid { model: string; effort: string; effortDeparts: boolean }

/** Out of sight, still where its panel hangs from. */
const PILL_AWAY = 'invisible w-0 overflow-hidden';
/** A narrow card has little room for it beside the words: what departs from the usual, in its shortest form. */
const PILL_NARROW = 'max-md:@max-lg:max-w-20 max-md:@max-lg:justify-center max-md:@max-lg:px-1';
/** Under a finger the four buttons take 176px of the card: the name gives up its own room before the words do, down to its first letters. */
const PILL_NAME_YIELDS = 'max-md:coarse:@max-lg:px-0.5 max-md:coarse:@max-lg:max-w-[clamp(3.125rem,calc(100cqw-20.125rem),5rem)]';

export function SessionProfilePill({
  override, defaultProviderLabel, pinnedModel = null, autoModel = null, onChange, onProviderOnly, topicsRouting, onTopicsRoutingChange,
  effort = null, onEffortChange, fastMode = false, fast = null, onToggleFastMode, projectId = null,
  openRef, openProvidersRef, paneFocused = false, returnFocus, align, tall, onSaid,
}: Props) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [roomy, setRoomy] = useState(true);
  const [profileOpen, setProfileOpen] = useState<boolean | null>(null);
  const profileShown = profileOpen ?? roomy;
  // The providers and keys are a level of this panel (revision 2026-10-04, §5.1):
  // the doors outside it (the palette, the plan-limit notice, a typed
  // `/usage`) open it on that level, and the focus goes back where the door
  // says once it closes.
  const [initialLevel, setInitialLevel] = useState<ProvidersTarget | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const focusSectionRef = useRef<ProfileSection | null>(null);
  const close = () => {
    setOpen(false);
    setInitialLevel(null);
    const back = returnFocusRef.current ?? returnFocus?.current;
    returnFocusRef.current = null;
    // After the menu has given the focus back to the pill.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      // The usual model's pill goes out of sight as its panel closes, and the focus with it: the «+» of its card
      // stands for it. Read now: under the open panel the pill is always in sight. A field pressed to close keeps the focus.
      const pill = buttonRef.current;
      const lost = !pill?.offsetWidth && (document.activeElement ?? document.body).contains(pill);
      const home = back ?? (lost ? pill?.closest('form')?.querySelector<HTMLElement>('[data-composer-more]') : null);
      if (home?.isConnected) home.focus({ preventScroll: true });
    }));
  };
  const openNowRef = useRef(open);
  useEffect(() => { openNowRef.current = open; }, [open]);
  // Where the panel chunk stands, as far as this pill knows: a click that
  // waits shows it is working, a load that failed shows it on the pill.
  // `failed` = the chunk is not there (a reload is the cure); `offline` = nobody
  // answered, and the next click tries again; `broken` = it arrived and threw, a
  // bug a reload does not fix.
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'failed' | 'offline' | 'broken'>('idle');
  const onLoadError = (error: unknown) => setLoadState(isChunkUnreachable(error) ? 'offline' : isChunkLoadError(error) ? 'failed' : 'broken');
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { snapshot } = useProvidersSnapshot();
  const { defaults } = useSessionDefaults(projectId);
  const entries = useMemo(() => snapshot?.providers ?? [], [snapshot]);
  const effective = useMemo(
    () => resolveEffectiveProvider(entries, override, defaultProviderLabel),
    [entries, override, defaultProviderLabel],
  );
  // Review bug #2: the routing switch must agree with the send gate on what ON
  // targets, which needs the topic's pin even with no active override.
  const routingTarget = useMemo(
    () => chatRouteTarget(topicsRouting, override, defaultProviderLabel, snapshot, pinnedModel),
    [topicsRouting, override, defaultProviderLabel, snapshot, pinnedModel],
  );
  // What the chat saved: a complete choice, an engine with no model of its own
  // («Automatico» within an engine, revision §3.7), or nothing (Automatico).
  const chatProvider = override?.provider ?? defaultProviderLabel ?? null;
  const value = { provider: chatProvider, model: override?.model ?? null };
  // What answers now: the saved model, the pin `/model` wrote, else the
  // engine's own default. The pill names it and the list checks it.
  const inUse = useMemo(() => {
    if (override) return { provider: override.provider, model: override.model };
    if (pinnedModel) return { provider: chatProvider ?? snapshot?.defaultProvider ?? null, model: pinnedModel };
    return effective ? { provider: effective.provider, model: effective.model } : null;
  }, [override, pinnedModel, chatProvider, snapshot, effective]);
  // Automatico saves nothing on the chat, so the one who decides is the app's
  // default provider, never the engine the chat is on now (§3.7).
  const appDefault = snapshot?.defaultProvider ?? entries.find((entry) => entry.isDefault)?.name ?? null;
  const appDefaultLabel = appDefault ? entries.find((entry) => entry.name === appDefault)?.label ?? appDefault : null;

  // The profile the chat is measured against: the resolved session default,
  // else what the active provider imposes.
  const providerTier = providerEffortTier(entries, effective, override);
  const defaultTier = defaults.effort ?? providerTier ?? null;
  const shownTier = effort ?? defaultTier;
  const effortDeparts = !!onEffortChange && !!effort && effort !== defaultTier;
  const fastDeparts = !!fast && !!onToggleFastMode && !!fastMode !== !!defaults.fast;

  const prefetchMenu = () => {
    if (modelListReady()) return;
    loadModelList().then(() => setLoadState('idle'), onLoadError);
  };
  // The panel body is a chunk of its own (`ModelSelector/modelListLazy`).
  // Opening waits for it, so the panel is placed and focused with its rows in
  // it. A chunk that fails leaves the panel closed but not the click
  // unanswered: the loader raises the reload prompt, the pill turns to a warning.
  const show = () => {
    // Tight room (a mid-screen chip, a short window): the models keep the
    // height and the profile sections fold into one summary row.
    const rect = buttonRef.current?.getBoundingClientRect();
    setRoomy(!rect || Math.max(rect.top, window.innerHeight - rect.bottom) >= ROOMY_PX);
    // A door that names a section (`/effort`, `/fast`) opens it unfolded: its
    // control has to be there to take the focus.
    setProfileOpen(focusSectionRef.current ? true : null);
    if (modelListReady()) { setOpen(true); return; }
    setLoadState('loading');
    loadModelList().then(() => { setLoadState('idle'); setOpen(true); }, onLoadError);
  };
  const toggle = () => {
    if (open) { close(); return; }
    focusSectionRef.current = null;
    setInitialLevel(null);
    show();
  };
  const showRef = useRef(show);
  const closeRef = useRef(close);
  useEffect(() => { showRef.current = show; closeRef.current = close; });
  // A typed `/model` or `/effort`, ⌘⇧M (MSEL-08) and the Fast door open the
  // same panel; ⌘⇧M pressed again closes it.
  useEffect(() => {
    if (!openRef) return;
    openRef.current = (mode = 'open', section) => {
      if (mode === 'toggle' && openNowRef.current) { closeRef.current(); return; }
      focusSectionRef.current = section && section !== 'model' ? section : null;
      setInitialLevel(null);
      if (openNowRef.current) {
        if (focusSectionRef.current) setProfileOpen(true);
        focusSectionSoon(focusSectionRef);
        return;
      }
      showRef.current();
    };
    return () => { openRef.current = null; };
  }, [openRef]);
  const openOnLevel = useRef<(target: ProvidersTarget, returnFocus: HTMLElement | null) => void>(() => {});
  useEffect(() => {
    openOnLevel.current = (target, returnFocus) => {
      returnFocusRef.current = returnFocus;
      focusSectionRef.current = null;
      // The pill holds the focus as the panel opens, so the last Escape gives
      // it back here (the menu returns it to what held it on opening).
      buttonRef.current?.focus({ preventScroll: true });
      setInitialLevel(target);
      show();
    };
  });
  useEffect(() => {
    if (!openProvidersRef) return;
    openProvidersRef.current = (returnFocus) => openOnLevel.current({ account: 'claude-code' }, returnFocus ?? null);
    return () => { openProvidersRef.current = null; };
  }, [openProvidersRef]);
  useEffect(() => {
    const pill = buttonRef.current;
    if (!pill) return;
    const onDoor = (event: Event) => {
      const detail = (event as CustomEvent<OpenModelSelectorDetail>).detail;
      event.preventDefault();
      openOnLevel.current(detail?.level === 'account' && detail.account ? { account: detail.account } : {}, detail?.returnFocus ?? null);
    };
    pill.addEventListener(OPEN_MODEL_SELECTOR_EVENT, onDoor);
    return () => pill.removeEventListener(OPEN_MODEL_SELECTOR_EVENT, onDoor);
  }, []);
  useEffect(() => { if (open) focusSectionSoon(focusSectionRef); }, [open]);

  // MSEL-07: a mark on the pill when the current choice runs through Topics.
  const route = useMemo(
    () => chatTopicsRoute(topicsRouting, override, defaultProviderLabel, snapshot, pinnedModel),
    [topicsRouting, override, defaultProviderLabel, snapshot, pinnedModel],
  );
  const routingEnabled = effectiveTopicsRouting(topicsRouting, null, 'chat');
  const automaticWho = appDefaultLabel ?? '';
  // Moved up by Automatic: the chat runs that model while nothing was chosen by
  // hand and the turn still goes through the Topics engine (MSEL-15).
  const climbed = !override && !pinnedModel && autoModel && (chatProvider === 'topics' || route.via === 'topics') ? autoModel : null;
  // The model's name alone: who runs it and the route live in the panel.
  const shownModel = climbed ? { provider: chatProvider ?? 'topics', model: climbed } : inUse;
  const shownName = shownModel?.model
    ? modelTriggerText(shownModel, { snapshot, tr, surface: 'chat' }).label
    : tr('ai.selector.chipNone');
  const modelName = climbed ? tr('ai.selector.auto.running', { model: shownName }) : shownName;
  const failed = loadState === 'failed' || loadState === 'offline' || loadState === 'broken';
  const effortSaid = shownTier ? effortBadgeLabel(shownTier, tr) : tr('chat.profile.effortDefault');
  useEffect(() => { onSaid?.({ model: modelName, effort: onEffortChange ? effortSaid : '', effortDeparts }); }, [onSaid, onEffortChange, modelName, effortSaid, effortDeparts]);
  // The usual model says nothing before sending: the pill stands in the card only for what departs from it.
  const usualModel = resolveEffectiveProvider(entries, null, appDefault ?? undefined)?.model ?? null;
  // Only the composer has that «+» row (it passes `onSaid`); elsewhere the pill is the only way in.
  const usual = !!onSaid && !effortDeparts && !fastDeparts && route.via !== 'topics' && loadState === 'idle' && (!inUse?.model || inUse.model === usualModel || !(override?.model ?? pinnedModel));
  const pillTitle = loadState === 'failed'
    ? tr('chat.picker.menuFailed')
    : loadState === 'offline' ? tr('chat.picker.menuOffline')
    : loadState === 'broken' ? tr('chat.picker.menuBroken') : tr('chat.profile.title');

  // Delegate to: the sub-agents' model, a field of the PROJECT's profile (the
  // server reads it when a chat of the project spawns one). Without a project
  // it is the global setting, changed in Settings.
  const delegate = defaults.subagentModel;
  const [delegateSaving, setDelegateSaving] = useState(false);
  const pickDelegate = (model: string) => {
    if (!projectId || delegateSaving) return;
    setDelegateSaving(true);
    sessionDefaultsApi.updateProject(projectId, { subagentModel: model === delegate ? null : model })
      .then((view) => primeSessionDefaults(projectId, view))
      .catch(() => { /* the section keeps the value the server holds */ })
      .finally(() => setDelegateSaving(false));
  };

  const summary = [
    effortBadgeLabel(shownTier, tr),
    fast?.pressed ? tr('chat.profile.fast') : null,
    delegate ? delegate.charAt(0).toUpperCase() + delegate.slice(1) : tr('chat.profile.delegateInherit'),
  ].filter(Boolean).join(' · ');

  const footer = (
    <>
      {!roomy && (
        <Button
          variant="ghost"
          size="sm"
          testId="session-profile-more"
          expanded={profileShown}
          onClick={() => setProfileOpen(!profileShown)}
          className="!h-8 w-full shrink-0 justify-between !rounded-none border-t border-app-border px-3 coarse:!h-11"
        >
          <FoldArrow open={profileShown} className="text-app-text-muted" />
          <span className="min-w-0 flex-1 truncate text-left"><span className="font-semibold text-app-text">{tr('chat.profile.more')}</span>{' · '}{summary}</span>
        </Button>
      )}
      {profileShown && (
        <>
      {onEffortChange && (
        <div data-testid="session-profile-section-effort" className={SECTION}>
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <span className={SECTION_TITLE}>{tr('chat.profile.effort')}</span>
            <span data-testid="session-profile-effort-note" className="min-w-0 truncate text-mini text-app-text-muted">
              {effort && effort !== defaultTier
                ? tr('chat.profile.effortOwn', { tier: defaultTier ? effortBadgeLabel(defaultTier, tr) : '' })
                : tr('chat.profile.effortDefault')}
            </span>
          </div>
          {/* One click sets a tier; the default one sets nothing, so the chat
              keeps following the profile when the profile changes. */}
          <div role="group" aria-label={tr('chat.config.reasoningEffort')} className="flex gap-1">
            {EFFORT_TIERS.map((tier) => (
              <button
                key={tier}
                type="button"
                aria-pressed={tier === shownTier}
                data-testid={`session-profile-effort-${tier}`}
                data-default={tier === defaultTier ? 'true' : undefined}
                title={tier === defaultTier ? tr('chat.profile.effortIsDefault') : undefined}
                onClick={() => onEffortChange(tier === defaultTier ? null : tier)}
                className={`${SEGMENT} flex-auto! ${tier === shownTier ? SEGMENT_ON : SEGMENT_OFF}`}
              >
                {effortBadgeLabel(tier, tr)}
              </button>
            ))}
          </div>
        </div>
      )}
      {fast && onToggleFastMode && (
        <div data-testid="session-profile-section-fast" className={SECTION}>
          <button
            type="button"
            role="switch"
            aria-checked={fast.pressed}
            title={fast.title}
            data-testid="session-profile-fast"
            onClick={onToggleFastMode}
            className="flex w-full items-center gap-2.5 rounded-md text-left coarse:min-h-11"
          >
            <Zap className={`h-4 w-4 shrink-0 ${fast.pressed ? 'text-amber-500' : 'text-app-text-secondary'}`} fill={fast.pressed ? 'currentColor' : 'none'} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              <span className="text-mini font-semibold leading-snug text-app-text">{tr('chat.profile.fast')}</span>
              <span className="text-mini leading-snug text-app-text-secondary">
                {' · '}{fast.costMultiplier ? tr('chat.profile.fastCost', { n: fast.costMultiplier }) : tr('chat.profile.fastHint')}
              </span>
            </span>
            <span className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${fast.pressed ? 'bg-primary' : 'bg-app-border'}`} aria-hidden="true">
              <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${fast.pressed ? 'translate-x-4' : 'translate-x-0.5'}`} />
            </span>
          </button>
        </div>
      )}
      <div data-testid="session-profile-section-delegate" className={SECTION}>
        <div className="mb-1 flex items-baseline justify-between gap-2">
          <span className={SECTION_TITLE}>{tr('chat.profile.delegate')}</span>
          <span className="min-w-0 truncate text-mini text-app-text-muted">
            {projectId ? tr('chat.profile.delegateProject') : tr('chat.profile.delegateGlobal')}
          </span>
        </div>
        <div role="group" aria-label={tr('chat.profile.delegate')} className="flex gap-1">
          {SUBAGENT_MODELS.map((model) => (
            <button
              key={model}
              type="button"
              aria-pressed={model === (delegate ?? 'inherit')}
              disabled={!projectId || delegateSaving}
              data-testid={`session-profile-delegate-${model}`}
              onClick={() => pickDelegate(model)}
              className={`${SEGMENT} disabled:cursor-default ${model === (delegate ?? 'inherit') ? SEGMENT_ON : SEGMENT_OFF}`}
            >
              {model === 'inherit' ? tr('chat.profile.delegateInherit') : model.charAt(0).toUpperCase() + model.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {onTopicsRoutingChange && (
        <div className="shrink-0 border-t border-app-border pt-1">
          <RoutingBand
            enabled={routingEnabled}
            route={routeOf(routingEnabled, routingTarget, snapshot, 'chat')}
            engineLabel={entries.find((entry) => entry.name === (routingTarget.provider ?? appDefault))?.label ?? routingTarget.provider ?? appDefault ?? ''}
            onToggle={() => onTopicsRoutingChange(!routingEnabled)}
          />
        </div>
      )}
        </>
      )}
    </>
  );

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        onPointerEnter={prefetchMenu}
        onFocus={prefetchMenu}
        data-testid="session-profile-pill"
        // The providers' home (SETHOME-01): a door with no anchor of its own
        // (the palette) opens this panel on the providers level.
        {...{ [HOME_ANCHOR_ATTR]: 'providers', [HOME_ANCHOR_FOCUSED_ATTR]: paneFocused ? '' : undefined }}
        data-model={inUse?.model ?? undefined}
        data-effort={effortDeparts ? effort ?? undefined : undefined}
        data-fast={fastDeparts ? String(!!fastMode) : undefined}
        data-load-state={loadState === 'idle' ? undefined : loadState}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={loadState === 'loading' || undefined}
        // THE ONLY ELASTIC CONTROL OF THE ROW: it shrinks and truncates the
        // model's name, so no sibling is pushed out of a narrow pane (seen:
        // the effort pill at x=837 in an 800px window).
        data-usual={usual || undefined}
        className={`inline-flex ${tall ? 'h-11' : 'h-8 coarse:h-11'} min-w-0 items-center gap-1 rounded-lg text-mini ${!onSaid ? 'max-w-55 shrink px-2' : usual && !open ? `shrink-0 ${PILL_AWAY}` : `shrink-0 max-w-40 px-2 coarse:min-w-11 ${PILL_NARROW} ${effortDeparts || fastDeparts ? '' : PILL_NAME_YIELDS}`} font-medium transition-colors hover:bg-app-hover hover:text-app-text ${
          open ? 'bg-app-hover text-app-text' : failed ? 'text-amber-600 dark:text-amber-400' : 'text-app-text-muted'
        }`}
        title={pillTitle}
      >
        {route.via === 'topics' && (
          <span data-testid="model-route-mark" title={tr('ai.selector.route.topics')} className={`inline-flex shrink-0 items-center rounded px-0.5 py-0.5 bg-primary/10 text-primary ${onSaid ? 'max-md:@max-lg:hidden' : ''}`}>
            <Route className="h-2.5 w-2.5" aria-label={tr('ai.selector.route.topics')} />
          </span>
        )}
        <span data-testid="session-profile-pill-label" className={`min-w-0 truncate ${onSaid && (effortDeparts || fastDeparts) ? 'max-md:@max-lg:hidden' : ''}`}>{modelName}</span>
        {effortDeparts && (
          <span data-testid="session-profile-pill-effort" className="shrink-0 rounded bg-primary/15 px-1 py-px text-mini font-semibold text-primary">
            {effortBadgeLabel(effort, tr)}
          </span>
        )}
        {fastDeparts && (
          <span data-testid="session-profile-pill-fast" className={`inline-flex shrink-0 items-center gap-px ${fastMode ? 'text-amber-500' : 'text-app-text-secondary line-through'}`}>
            <Zap className="h-3 w-3" fill={fastMode ? 'currentColor' : 'none'} aria-label={tr('chat.profile.fast')} />
            {fastMode && fast?.costMultiplier && <span className="text-mini font-medium leading-none tabular-nums">{fast.costMultiplier}×</span>}
          </span>
        )}
        {loadState === 'loading' ? (
          <Spinner size="sm" tone="current" />
        ) : failed ? (
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronDown className={`h-3 w-3 shrink-0 ${onSaid ? 'max-md:@max-lg:hidden' : ''}`} />
        )}
      </button>
      <ModelSelector
        open={open}
        anchorRef={buttonRef}
        onClose={close}
        initialLevel={initialLevel}
        align={align}
        testId="session-profile-panel"
        ariaLabel={tr('chat.profile.title')}
        maxPanelPx={PANEL_MAX_PX}
        scope="chat"
        variant="compact"
        value={value}
        inUse={climbed ? shownModel : inUse}
        routingTarget={routingTarget}
        sectionTestId="session-profile-section-model"
        hideRoutingBand
        footer={footer}
        onSelect={(selection) => {
          if (selection.provider && !selection.model && onProviderOnly) { onProviderOnly(selection.provider); return; }
          onChange(selection.provider && selection.model
            ? { provider: selection.provider, model: selection.model }
            : null);
        }}
        automatic={{
          who: automaticWho,
          hint: appDefaultLabel
            ? tr('ai.selector.auto.usesDefault', { name: appDefaultLabel })
            : tr('chat.picker.noneConfigured'),
        }}
        topicsRouting={onTopicsRoutingChange ? { enabled: routingEnabled, onToggle: onTopicsRoutingChange } : undefined}
      />
    </>
  );
}
