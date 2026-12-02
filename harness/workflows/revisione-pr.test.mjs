// Barra di revisione-pr.js: stessa forma del runtime Workflow (corpo in una AsyncFunction con
// agent/parallel/log iniettati), agenti finti. Controlla la regola che decide cosa «regge».
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const SRC = readFileSync(new URL('./revisione-pr.js', import.meta.url), 'utf8').replace('export const meta', 'const meta')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

async function run(verdetti, { morti = [], extra = {} } = {}) {
  const spawns = []
  const agent = async (prompt, opts = {}) => {
    const l = opts.label || ''
    spawns.push({ l, opts })
    if (morti.includes(l)) return null
    if (l === 'revisione:correttezza') return { checked: ['x'], findings: Object.keys(verdetti).map((t) => ({ title: t, severity: 'major', file: 'a.ts', scenario: 's', evidence: 'e', introduced: 'pr' })).concat([{ title: 'stile', severity: 'nit', file: 'a.ts', scenario: 's', evidence: 'e', introduced: 'pr' }]) }
    if (l.startsWith('revisione:')) return { checked: ['y'], findings: [] }
    if (l === 'critico') return { gaps: [] }
    const [, chi, i] = l.split(':')
    return verdetti[Object.keys(verdetti)[Number(i) - 1]][chi]
  }
  const parallel = async (ts) => Promise.all(ts.map((t) => t().catch(() => null)))
  const logs = []
  const fn = new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', 'budget', SRC)
  const result = await fn({ repo: '/r', base: 'b', head: 'h', ...extra }, agent, parallel, parallel, () => {}, (m) => logs.push(m), {})
  return { result, spawns, logs }
}

const si = { real: true, reproduced: true, introduced: 'pr', severity: 'major', reasoning: '' }
const vero = { real: true, reproduced: false, introduced: 'pr', severity: 'major', reasoning: '' }
const smonta = { real: false, reproduced: true, introduced: 'pr', severity: 'nit', reasoning: '' }
const no = { real: false, reproduced: false, introduced: 'incerto', severity: 'nit', reasoning: '' }

const { result, spawns, logs } = await run({
  A: { riproduci: si, rilevanza: vero },   // riprodotto e rilevante → regge
  B: { riproduci: si, rilevanza: smonta }, // riprodotto ma in produzione non capita → non regge
  C: { riproduci: no, rilevanza: vero },   // non si riproduce → non regge
  D: { riproduci: si, rilevanza: vero },   // riproduttore morto → senza verdetto, non confutato
}, { morti: ['verifica:riproduci:4'] })

assert.deepEqual(result.reggono.map((f) => f.title), ['A'])
assert.deepEqual(result.confutati, ['B', 'C'])
assert.deepEqual(result.senza_verdetto, ['D'])
assert.deepEqual(result.nit, ['stile'])
assert.ok(logs.some((m) => m.includes('senza verdetto')))
// Il meccanico su Haiku, il giudizio no: la riproduzione non deve mai salire di modello.
assert.ok(spawns.filter((s) => s.l.startsWith('verifica:riproduci')).every((s) => s.opts.model === 'haiku'))
assert.ok(spawns.filter((s) => s.l.startsWith('verifica:rilevanza')).every((s) => s.opts.model === 'sonnet'))
assert.ok(!spawns.some((s) => s.l.startsWith('verifica:') && s.l.endsWith(':5')), 'il nit non va verificato')
await assert.rejects(() => new AsyncFunction('args', 'agent', 'parallel', 'pipeline', 'phase', 'log', 'budget', SRC)({}, null, null, null, () => {}, () => {}, {}), /servono args/)
// Quota bassa: modello scelto per revisori, critico e giudice; il riproduttore non sale mai.
const basso = await run({ A: { riproduci: si, rilevanza: vero } }, { extra: { modello: 'haiku' } })
assert.ok(basso.spawns.filter((s) => s.l.startsWith('revisione:') || s.l === 'critico' || s.l.startsWith('verifica:rilevanza')).every((s) => s.opts.model === 'haiku'))
assert.ok(spawns.filter((s) => s.l.startsWith('revisione:')).every((s) => !('model' in s.opts)), 'senza modello i revisori ereditano')
console.log('revisione-pr: 11 controlli verdi')
