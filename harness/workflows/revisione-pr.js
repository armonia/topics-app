export const meta = {
  name: 'revisione-pr',
  description: '[claude] Revisione di una PR prima del deploy: 5 lenti, 2 verificatori per segnalazione, un critico. Giudizio sul modello pieno, riproduzioni su Haiku',
  whenToUse: "Prima di unire o distribuire una PR che tocca produzione o dati: args {repo, base, head, contesto, lenti?, modello?}; modello ('sonnet' o 'haiku') abbassa revisori, critico e giudice quando la quota è bassa. repo = copia SOLO LETTURA (un clone locale, non il checkout dove gira una barra che muta i file).",
  phases: [
    { title: 'Revisione', detail: 'una lente per agente sul diff base..head' },
    { title: 'Verifica', detail: 'riproduci (Haiku) e rilevanza (Sonnet) per ogni segnalazione sopra nit' },
    { title: 'Critico', detail: 'cosa non ha guardato nessuno' },
  ],
}

// Il costo sta nei verificatori: chi riproduce un caso fa lavoro meccanico e va su Haiku;
// chi giudica rilevanza e perimetro su Sonnet.

const A = args || {}
const R = A.repo, BASE = A.base, HEAD = A.head
if (!R || !BASE || !HEAD) throw new Error('servono args.repo, args.base, args.head')
// Quota bassa: tutto il giudizio su un modello più economico; il riproduttore resta su Haiku.
const MOD = A.modello ? { model: A.modello } : {}

const CONTESTO = `${A.contesto || ''}
Copia di revisione, SOLO LETTURA: ${R}. Base = ${BASE}. Testa = ${HEAD}. Diff: git -C ${R} diff ${BASE} ${HEAD}.
Regole: non modificare file della copia, niente commit né push, nessuna chiamata a servizi di produzione. Puoi eseguire singoli file di test e piccoli script in una cartella temporanea tua (mktemp -d). Non eseguire script che riscrivono i sorgenti sul posto (mutazioni) né test pesanti nel browser.
ISOLAMENTO OBBLIGATORIO quando esegui codice della PR (script, runner, test): lancialo SEMPRE con HOME=<la tua mktemp -d> (es. \`HOME=$(mktemp -d) bun run x.ts\`) e passa percorsi temporanei espliciti a ogni funzione che scandisce o cancella cartelle. Un default del codice (la home e le cartelle dati sotto di essa) punta ai DATI VERI della macchina: un GC lanciato senza HOME finta cancella cartelle vere.`

const LENTI = A.lenti || [
  { key: 'correttezza', lens: "Correttezza del comportamento cambiato: casi limite che capitano davvero con i dati e il traffico di questo progetto, regressioni rispetto alla base." },
  { key: 'dati', lens: "Dati e privacy: cosa esce, cosa si salva, cosa si cancella; migrazioni additive; un dato personale o un segreto che finisce dove non deve." },
  { key: 'robustezza', lens: "Robustezza nell'ambiente vero: browser, runtime, rete, concorrenza, errori di servizi esterni; un'eccezione o un evento perso o doppio in un caso reale." },
  { key: 'integrazione', lens: "Integrazione con il resto del sistema e con le PR unite di recente: build, deploy, configurazione, ordine dei passi, combinazioni di interruttori." },
  { key: 'barra', lens: "La barra: i test e le mutazioni coprono ciò che il diff cambia? Asserzioni indebolite, mutazioni che non combaciano più col sorgente, finti che nascondono un bug vero. Mostra il comportamento sbagliato che passerebbe." },
]

const FINDINGS = {
  type: 'object',
  properties: {
    checked: { type: 'array', items: { type: 'string' } },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          scenario: { type: 'string' },
          evidence: { type: 'string' },
          introduced: { type: 'string', enum: ['pr', 'preesistente', 'incerto'] },
          suggested_fix: { type: 'string' },
        },
        required: ['title', 'severity', 'file', 'scenario', 'evidence', 'introduced'],
      },
    },
  },
  required: ['checked', 'findings'],
}
const VERDICT = {
  type: 'object',
  properties: {
    real: { type: 'boolean' },
    reproduced: { type: 'boolean' },
    introduced: { type: 'string', enum: ['pr', 'preesistente', 'incerto'] },
    severity: { type: 'string', enum: ['blocker', 'major', 'minor', 'nit'] },
    reasoning: { type: 'string' },
    repro: { type: 'string' },
  },
  required: ['real', 'reproduced', 'introduced', 'severity', 'reasoning'],
}
const CRITIC = {
  type: 'object',
  properties: { gaps: { type: 'array', items: { type: 'object', properties: { area: { type: 'string' }, why: { type: 'string' }, how_to_check: { type: 'string' } }, required: ['area', 'why', 'how_to_check'] } } },
  required: ['gaps'],
}
const VLENTI = [
  { key: 'riproduci', model: 'haiku', lens: "Riproduci: scrivi ed esegui lo script minimo o il singolo test che mostra il comportamento sbagliato. Se non si riproduce, real=false." },
  { key: 'rilevanza', model: A.modello || 'sonnet', lens: "Rilevanza e perimetro: capita davvero in produzione con dati e traffico veri? È introdotto o peggiorato da questa PR rispetto alla base, o c'era già? Un caso che non capita è real=false, o al più nit." },
]

phase('Revisione')
const reviews = (await parallel(LENTI.map((l) => () =>
  agent(`${CONTESTO}\n\nLente: ${l.lens}\n\nRiporta solo difetti CONCRETI, ognuno con uno scenario riproducibile (input → risultato sbagliato), file e riga, e se è introdotto dalla PR o preesistente. Niente stile. In checked una riga per ogni cosa verificata davvero. Nessun difetto: findings vuoto.`,
    { label: `revisione:${l.key}`, phase: 'Revisione', schema: FINDINGS, agentType: 'worker', effort: 'high', ...MOD })
    .then((r) => (r ? { ...r, lente: l.key } : null))))).filter(Boolean)

const tutti = reviews.flatMap((r) => r.findings.map((f) => ({ ...f, lente: r.lente })))
const daVerificare = tutti.filter((f) => f.severity !== 'nit')
log(`${tutti.length} segnalazioni (${daVerificare.length} sopra nit) da ${reviews.length}/${LENTI.length} revisori`)

const risultati = await parallel([
  ...daVerificare.map((f, i) => () =>
    parallel(VLENTI.map((v) => () =>
      agent(`${CONTESTO}\n\nProva a CONFUTARE questo difetto (lente ${f.lente}). Di default è confutato se non regge.\nDifetto: ${f.title}\nScenario: ${f.scenario}\nDove: ${f.file}:${f.line || '?'}\nEvidenza: ${f.evidence}\n\nLente di verifica: ${v.lens}`,
        { label: `verifica:${v.key}:${i + 1}`, phase: 'Verifica', schema: VERDICT, agentType: 'worker', model: v.model, effort: 'medium' })))
      // Per chiave, non per posizione: un verificatore morto (null) non deve far slittare l'altro.
      .then((vs) => ({ finding: f, verdetti: Object.fromEntries(VLENTI.map((v, j) => [v.key, vs[j] || null])) }))),
  () => agent(`${CONTESTO}\n\nCritico della completezza. I revisori hanno verificato:\n${reviews.map((r) => `- ${r.lente}: ${r.checked.join(' | ')}`).join('\n')}\nE segnalato:\n${tutti.map((f) => `- [${f.lente}/${f.severity}] ${f.title}`).join('\n') || '(niente)'}\n\nCosa NON è stato verificato e potrebbe nascondere un difetto concreto? Solo buchi rischiosi, ognuno con come controllarlo in pochi minuti.`,
    { label: 'critico', phase: 'Critico', schema: CRITIC, agentType: 'worker', model: A.modello || 'sonnet', effort: 'high' }).then((c) => ({ critico: c })),
])

const verificati = risultati.filter((x) => x && x.finding)
// Regge se il riproduttore lo riproduce E chi giudica la rilevanza non lo smonta (real=false basta,
// anche se lui stesso l'ha riprodotto: un caso che in produzione non capita non regge).
const regge = ({ verdetti: { riproduci: rp, rilevanza: rl } }) => !!(rp && rp.real && rp.reproduced) && !(rl && rl.real === false)
// Senza il verdetto del riproduttore non si decide: si dice, non si scarta in silenzio.
const senza = verificati.filter((v) => !v.verdetti.riproduci)
const reggono = verificati.filter((v) => !senza.includes(v) && regge(v))
if (senza.length) log(`${senza.length} segnalazioni senza verdetto del riproduttore: in senza_verdetto`)
return {
  revisori: reviews.map((r) => ({ lente: r.lente, n: r.findings.length })),
  reggono: reggono.map((v) => ({ ...v.finding, verdetti: v.verdetti })),
  confutati: verificati.filter((v) => !senza.includes(v) && !reggono.includes(v)).map((v) => v.finding.title),
  senza_verdetto: senza.map((v) => v.finding.title),
  nit: tutti.filter((f) => f.severity === 'nit').map((f) => f.title),
  critico: (risultati.find((x) => x && x.critico) || {}).critico || null,
}
