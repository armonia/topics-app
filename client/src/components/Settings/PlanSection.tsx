import { Check, Copy, CreditCard, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../../hooks/useT';
import {
  chiaveMotivo, colpaNostra, giorniAllaScadenza,
  mostraMotivo, POSTI_MAX_ACQUISTO, POSTI_MIN_ACQUISTO, postiValidi, scadenzaVicina,
  siPuoComprare,
} from './pianoState';
import { usePlan } from './usePlan';

/**
 * IL PIANO: cosa questa installazione può fare, e come si cambia.
 *
 * ── PERCHÉ ESISTE ───────────────────────────────────────────────────────────
 * Il server sapeva già rispondere a tutto — `/api/license` per cosa è concesso,
 * `/api/billing` per il pagamento — e nell'interfaccia non c'era una riga che
 * lo chiedesse. Il risultato: una persona che voleva pagare non aveva un
 * bottone da premere, e una che aveva un problema di licenza non aveva nessun
 * posto in cui vederlo. Il prodotto era vendibile ovunque tranne che nello
 * schermo.
 *
 * ── IL GRATUITO NON È UNA MANCANZA ──────────────────────────────────────────
 * Questa sezione si apre dicendo cosa hai, non cosa ti manca. Il confine del
 * listino è quello di ORG-08 — tutto il locale e tutta la rete di casa sono
 * gratis, per sempre e senza account; si paga l'essere raggiunti da un'ALTRA
 * rete — quindi su quasi tutte le installazioni qui non c'è niente di rotto da
 * segnalare, e la sezione deve leggersi come una constatazione.
 *
 * ── SI DICE SEMPRE PERCHÉ ───────────────────────────────────────────────────
 * I sette motivi che `licenza.ts` distingue arrivano fin qui separati
 * (`pianoState.ts`). Il caso che conta più di tutti è `no_verification_key`:
 * vuol dire che questa build non ha con cosa controllare NESSUNA licenza, e
 * senza dirlo la persona resta a incollare gettoni che non potranno mai
 * funzionare, convinta di sbagliare lei.
 *
 * ── E NON SI FINGE DI POTER VENDERE ─────────────────────────────────────────
 * Senza Stripe configurato il bottone d'acquisto non si disegna affatto. Un
 * bottone che apre un checkout e torna `not_configured` è peggio di nessun
 * bottone: il rifiuto arriva dopo il clic, e sembra un guasto.
 */
export function PlanSection() {
  const t = useT();
  const {
    plan: piano, payment: pagamento, seats: posti, setSeats: setPosti, token: gettone, setToken: setGettone,
    errorKey: errore, busy: inCorso, copied: copiato, buy: compra, install: installa, remove: rimuovi, copyId,
  } = usePlan();
  // Read when the level opens: a clock read while drawing gives two renders two answers.
  const [now] = useState(() => Date.now());

  if (!piano) return null;

  const campo = 'flex-1 min-w-0 rounded border border-app-border bg-app-bg px-2 py-1 text-compact text-app-text coarse:min-h-11';
  const bottone = 'flex-shrink-0 rounded border border-app-border px-2 py-1 text-mini text-app-text hover:bg-app-hover disabled:opacity-50 coarse:min-h-11 coarse:min-w-11';

  const giorni = giorniAllaScadenza(piano.expiresAt, now);
  const warnExpiry = scadenzaVicina(piano.expiresAt, now);

  return (
    <div className="space-y-2">
      {/* The title is the level's header in the user menu (`FormLevel`). */}
      <p className="text-mini leading-relaxed text-app-text-tertiary">{t('plan.blurb')}</p>

      <div className="space-y-2.5 rounded-lg border border-app-border px-3 py-2.5">
        {/* ── COSA HAI. Prima riga, sempre, anche sul gratuito. */}
        <div className="flex items-center gap-2">
          <CreditCard size={12} className="flex-shrink-0 text-app-text-tertiary" />
          <span className="min-w-0 flex-1 text-compact text-app-text">
            {t(piano.plan === 'team' ? 'plan.current.team' : 'plan.current.free', {
              posti: String(piano.seats),
            })}
          </span>
        </div>

        <p className="text-mini leading-relaxed text-app-text-tertiary">
          {t(piano.remoteAccess ? 'plan.remote.on' : 'plan.remote.off')}
        </p>

        {/* La scadenza si nomina solo quando è vicina: un conto alla rovescia
            che parte da un anno è rumore, e il rumore addestra a non leggere. */}
        {warnExpiry && giorni !== null && (
          <p className="text-mini leading-relaxed text-app-text">
            {t(giorni < 0 ? 'plan.expiredSince' : 'plan.expiresIn', { giorni: String(Math.abs(giorni)) })}
          </p>
        )}

        {/* ── PERCHÉ, quando c'è un perché da dire. */}
        {mostraMotivo(piano.reason) && (
          <p className={`rounded border px-2 py-1.5 text-mini leading-relaxed ${
            colpaNostra(piano.reason)
              ? 'border-app-border bg-app-bg text-app-text'
              : 'border-app-border text-app-text-secondary'
          }`}>
            {t(chiaveMotivo(piano.reason))}
          </p>
        )}

        {/* ── COMPRARE, solo se si può davvero. */}
        {siPuoComprare(pagamento) && piano.plan !== 'team' && (
          <div className="flex items-center gap-1.5 border-t border-app-border pt-2.5">
            <label htmlFor="plan-seats" className="text-mini text-app-text-tertiary">
              {t('plan.seatsLabel')}
            </label>
            <input
              id="plan-seats"
              type="number"
              min={POSTI_MIN_ACQUISTO}
              max={POSTI_MAX_ACQUISTO}
              value={posti}
              onChange={(e) => setPosti(Number(e.target.value))}
              onBlur={() => setPosti(postiValidi(posti))}
              className="w-16 rounded border border-app-border bg-app-bg px-2 py-1 text-compact text-app-text coarse:min-h-11"
            />
            <button disabled={inCorso} onClick={() => void compra()} className={`${bottone} ml-auto`}>
              {t('plan.subscribe')}
            </button>
          </div>
        )}

        {/* ── INCOLLARE UN GETTONE. Resta sempre: è la strada di chi ha pagato
            fuori da qui, ed è anche l'unica su un'installazione senza Stripe. */}
        <div className="space-y-1.5 border-t border-app-border pt-2.5">
          <div className="text-mini text-app-text-tertiary">{t('plan.tokenHint')}</div>
          <div className="flex gap-1.5">
            <input
              value={gettone}
              onChange={(e) => setGettone(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void installa(); }}
              aria-label={t('plan.tokenLabel')}
              placeholder={t('plan.tokenPlaceholder')}
              className={campo}
            />
            <button disabled={inCorso || !gettone.trim()} onClick={() => void installa()} className={bottone}>
              {t('plan.install')}
            </button>
          </div>
        </div>

        {errore && <p className="text-mini leading-relaxed text-app-text">{t(errore)}</p>}

        {/* ── L'IDENTIFICATIVO. Serve a chi conia il gettone, e senza un modo di
            copiarlo la persona lo trascrive a mano da uno schermo. */}
        {piano.installationId && (
          <div className="flex items-center gap-2 border-t border-app-border pt-2.5">
            <span className="text-mini text-app-text-tertiary">{t('plan.installationId')}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-mini text-app-text-secondary">
              {piano.installationId}
            </code>
            <button
              onClick={copyId}
              title={t('plan.copyId')}
              aria-label={t('plan.copyId')}
              className={bottone}
            >
              {copiato ? <Check size={11} /> : <Copy size={11} />}
            </button>
          </div>
        )}

        {/* ── TOGLIERE. Esiste perché una licenza che non si può togliere è una
            licenza che non si può spostare su un'altra macchina. */}
        {piano.plan === 'team' && (
          <div className="border-t border-app-border pt-2.5">
            <button disabled={inCorso} onClick={() => void rimuovi()} className={bottone}>
              <span className="flex items-center gap-1">
                <Trash2 size={11} />
                {t('plan.remove')}
              </span>
            </button>
          </div>
        )}
      </div>

      <p className="text-mini leading-relaxed text-app-text-tertiary">{t('plan.footnote')}</p>
    </div>
  );
}
