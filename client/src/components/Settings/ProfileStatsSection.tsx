import '../../lib/i18n-people-words';
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../../hooks/useT';
import { profileApi, type ProfileStats } from '../../lib/api';
import { copyText } from '../../lib/clipboard';
import { bannerMarkdown } from '../../lib/bannerShare';
import { serverHttpBase } from '../../lib/shell/net';
import { openLink, isExternalLinkGesture } from '../../lib/openLink';
import { compactCount } from '../../lib/compactCount';
import { usePublicPage } from './usePublicPage';

/**
 * LE TUE STATISTICHE: quanto lavoro è passato davvero di qui.
 *
 * ── I NUMERI VENGONO DA DOVE QUALCUNO SCRIVE ────────────────────────────────
 * `agent_sessions` (e `usage_records`, scritta solo dalle chiamate laterali) sono tabelle che NESSUNO riempie per il lavoro vero: un
 * pannello che le leggesse mostrerebbe zeri per sempre, e uno zero è la bugia
 * peggiore — «0 sessioni» si legge «non hai lavorato», non «non lo so». La
 * fonte è `messages`/`tasks`/`topics`, e la storia sta in cima a
 * `server/services/profile-stats.ts`.
 *
 * ── NESSUN COSTO ──────────────────────────────────────────────────────────
 * The history of the quota covers a week: a lifetime total has no share to
 * give, so the consumption here is the token figure alone.
 */

function Cifra({ valore, etichetta, nota }: { valore: string; etichetta: string; nota?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-headline font-semibold leading-tight text-app-text tabular-nums">{valore}</div>
      <div className="truncate text-mini uppercase tracking-wide text-app-text-tertiary">{etichetta}</div>
      {nota && <div className="truncate text-mini text-app-text-muted">{nota}</div>}
    </div>
  );
}

/** Lo sparkline dei 30 giorni. Tutto a zero ⇒ niente curva: una linea piatta
 *  disegnerebbe una costanza che non c'è. */
function Sparkline({ serie }: { serie: ProfileStats['activity']['last30'] }) {
  const max = Math.max(0, ...serie.map((p) => p.tokens));
  if (serie.length < 2 || max <= 0) return null;
  const w = 100;
  const h = 22;
  const dx = w / (serie.length - 1);
  const punti = serie.map((p, i) => `${(i * dx).toFixed(1)},${(h - (p.tokens / max) * h).toFixed(1)}`);
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" className="h-6 w-full" aria-hidden="true">
      <path d={`M0,${h} L${punti.join(' L')} L${w},${h} Z`} className="fill-primary/15" />
      <path d={`M${punti.join(' L')}`} fill="none" strokeWidth={1.2} vectorEffect="non-scaling-stroke" className="stroke-primary" />
    </svg>
  );
}



export function ProfileStatsSection() {
  const t = useT();
  const [stats, setStats] = useState<ProfileStats | null>(null);
  const [nome, setNome] = useState<string | null>(null);
  const [errore, setErrore] = useState(false);
  const [copiato, setCopiato] = useState(false);
  // L'avviso vive finche' non si ricopia: e' la risposta a un gesto.
  const [avviso, setAvviso] = useState<string | null>(null);
  const [copiatoLink, setCopiatoLink] = useState(false);
  const {
    known: settingsKnown, token, url: publicUrl, reach, busy: tokenBusy, error: tokenError, publish: handlePublish, revoke: handleRevoke,
  } = usePublicPage();

  useEffect(() => {
    let vivo = true;
    profileApi.stats()
      .then((r) => { if (vivo) { setStats(r.stats); setNome(r.name); } })
      .catch(() => { if (vivo) setErrore(true); });
    return () => { vivo = false; };
  }, []);

  // Absolute on purpose: under the desktop shell a relative href is normalised
  // against `tauri://localhost`, which the OS handler refuses. `serverHttpBase()`
  // is empty off-desktop, so the web client keeps the same-origin URL.
  const bannerUrl = (theme?: 'light') => {
    const params = new URLSearchParams();
    if (theme) params.set('theme', theme);
    if (nome) params.set('name', nome);
    const query = params.toString();
    return `${serverHttpBase()}/api/profile/banner.svg${query ? `?${query}` : ''}`;
  };

  if (errore) {
    return (
      <div className="space-y-2">
        <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-secondary">{t('profile.stats.title')}</h3>
        <p className="text-mini text-app-text-tertiary">{t('profile.stats.unavailable')}</p>
      </div>
    );
  }

  const s = stats;
  const fromWhen = s?.activity.firstSeen
    ? new Date(s.activity.firstSeen).toLocaleDateString(undefined, { year: 'numeric', month: 'short' })
    : null;

  return (
    <div className="space-y-2">
      <h3 className="text-mini font-semibold uppercase tracking-wide text-app-text-secondary">
        {t('profile.stats.title')}
      </h3>
      <p className="text-mini leading-relaxed text-app-text-tertiary">
        {fromWhen ? t('profile.stats.blurbSince', { data: fromWhen }) : t('profile.stats.blurb')}
      </p>

      <div className="@container space-y-3 rounded-lg border border-app-border px-3 py-3" data-testid="profile-stats">
        {!s ? (
          <div className="text-mini text-app-text-tertiary">{t('profile.stats.loading')}</div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-3 @lg:grid-cols-5">
              <Cifra
                valore={compactCount(s.sessions.total)}
                etichetta={t('profile.stats.sessions')}
                nota={t('profile.stats.open', { n: compactCount(s.sessions.open) })}
              />
              <Cifra
                valore={compactCount(s.tasks.done)}
                etichetta={t('profile.stats.tasksDone')}
                nota={t('profile.stats.ofTotal', { n: compactCount(s.tasks.total) })}
              />
              <Cifra
                valore={compactCount(s.tokens.total)}
                etichetta={t('profile.stats.tokens')}
                nota={t('profile.stats.cacheIncluded')}
              />
              <Cifra
                valore={compactCount(Math.round(s.agentHours))}
                etichetta={t('profile.stats.agentHours')}
                nota={t('profile.stats.activeDays', { n: s.activity.activeDays })}
              />
              <Cifra
                valore={compactCount(s.projects)}
                etichetta={t('profile.stats.projects')}
                nota={s.activity.streakDays > 0 ? t('profile.stats.streak', { n: s.activity.streakDays }) : '-'}
              />
            </div>

            <Sparkline serie={s.activity.last30} />


            {/* Il banner sta qui e non in una scheda sua: è la stessa misura,
                in un formato che si può portare fuori. */}
            <div className="flex flex-wrap items-center gap-2 border-t border-app-border pt-2">
              <span className="text-mini text-app-text-secondary">{t('profile.banner.label')}</span>
              {/* `coarse:min-h-11`: dentro una riga flex questi `<a>` sono
                  elementi flex, quindi non ricadono nell'esenzione WCAG per il
                  link INLINE dentro una frase — sono bottoni a tutti gli
                  effetti, e sotto il dito devono misurare 44px come tali. */}
              <a
                href={bannerUrl()}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => { e.preventDefault(); openLink(bannerUrl(), { external: isExternalLinkGesture(e), origin: e.target }); }}
                className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover coarse:min-h-11"
              >
                {t('profile.banner.open')}
              </a>
              <a
                href={bannerUrl('light')}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => { e.preventDefault(); openLink(bannerUrl('light'), { external: isExternalLinkGesture(e), origin: e.target }); }}
                className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover coarse:min-h-11"
              >
                {t('profile.banner.light')}
              </a>
              {/* IL MARKDOWN GIA' SCRITTO, non le istruzioni per scriverlo.
                  Il suggerimento diceva «da salvare e mettere in un README»:
                  cioe' apri, salva, cerca la sintassi, ricordati l'URL. La
                  riga che serve e' una sola, e la sa gia' l'app. Segnalato:
                  «ci deve potere essere il banner da mettere sul mio profilo
                  di github». */}
              <button
                type="button"
                data-testid="profile-banner-copy"
                onClick={async () => {
                  // `bannerMarkdown` non costruisce solo la stringa: risponde
                  // anche alla domanda che il bottone deve porsi PRIMA di
                  // copiarla - questo indirizzo lo raggiunge qualcuno che non
                  // sono io? Da localhost la risposta e' no, e allora il
                  // markdown si copia lo stesso (chi ha un tunnel lo adatta)
                  // ma accompagnato dall'avviso: un link rotto scoperto dopo
                  // averlo incollato su GitHub e' il momento peggiore.
                  const m = bannerMarkdown(window.location.origin, nome);
                  setAvviso(m.condivisibile ? null : m.avviso);
                  setCopiato(await copyText(m.testo));
                  // Torna com'era da solo: un «copiato» che resta acceso
                  // diventa un'etichetta e smette di dire che e' successo ORA.
                  setTimeout(() => setCopiato(false), 2000);
                }}
                className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover coarse:min-h-11"
              >
                {copiato ? t('profile.banner.copied') : t('profile.banner.copy')}
              </button>
              <span className="text-mini text-app-text-muted">{t('profile.banner.hint')}</span>
              {avviso && (
                <p data-testid="profile-banner-warning" className="w-full text-mini leading-snug text-amber-400">{avviso}</p>
              )}
            </div>

            {/* ── Pagina pubblica: token-gated, condivisione deliberata. ── */}
            <div className="flex flex-col gap-1.5 border-t border-app-border pt-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-mini text-app-text-secondary">{t('profile.public.label')}</span>
                {/* Pubblica / Revoca — il gesto deliberato. */}
                {!token ? (
                  <button
                    type="button"
                    data-testid="profile-public-publish"
                    onClick={handlePublish}
                    disabled={tokenBusy != null || !settingsKnown}
                    className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover disabled:opacity-50 coarse:min-h-11"
                  >
                    {tokenBusy === 'publishing' ? t('profile.public.publishing') : t('profile.public.publish')}
                  </button>
                ) : (
                  <>
                    <a
                      href={publicUrl!}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => { e.preventDefault(); openLink(publicUrl!, { external: isExternalLinkGesture(e), origin: e.target }); }}
                      className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover coarse:min-h-11"
                    >
                      {t('profile.public.open')}
                    </a>
                    <button
                      type="button"
                      data-testid="profile-public-copy"
                      onClick={async () => {
                        if (!publicUrl) return;
                        setCopiatoLink(await copyText(publicUrl));
                        setTimeout(() => setCopiatoLink(false), 2000);
                      }}
                      className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text hover:bg-app-hover coarse:min-h-11"
                    >
                      {copiatoLink ? t('profile.public.copied') : t('profile.public.copy')}
                    </button>
                    <button
                      type="button"
                      data-testid="profile-public-revoke"
                      onClick={handleRevoke}
                      disabled={tokenBusy != null}
                      className="flex items-center rounded border border-app-border px-2 py-0.5 text-mini text-app-text-tertiary hover:bg-app-hover hover:text-app-text disabled:opacity-50 coarse:min-h-11"
                    >
                      {tokenBusy === 'revoking' ? t('profile.public.revoking') : t('profile.public.revoke')}
                    </button>
                  </>
                )}
              </div>
              {/* The refusal, NEXT TO the two buttons that produced it. Both
                  ended in an empty `catch`: «Revoke» left the label back at
                  rest and the link still in the list, which reads exactly like
                  a click that did nothing. */}
              {tokenError && (
                <p data-testid="profile-public-error" className="text-mini leading-snug text-red-500">
                  {tokenError}
                </p>
              )}
              {/* State: unpublished, or how far the link actually reaches. */}
              <p className="text-mini text-app-text-muted">
                {!token
                  ? t('profile.public.notPublished')
                  : reach === 'public'
                  ? t('profile.public.hint')
                  : reach === 'lan'
                  ? t('profile.public.hintLanOnly')
                  : t('profile.public.hintThisComputer')}
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
