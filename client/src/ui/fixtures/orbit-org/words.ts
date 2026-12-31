/**
 * The words of VERDEA: its name, the phrases of the copy that name its clients,
 * programs and sample sources. They stand in the shape of `OrgWords`
 * (`../../copy/org-words.ts`); `orbit-org/world.ts` hands them to the world.
 */
import type { OrgWords } from '../../copy/org-words';

export const ORBIT_WORDS: OrgWords = {
  name: 'VERDEA',
  articled: { the: 'VERDEA', of: 'di VERDEA', from: 'da VERDEA', for: 'per VERDEA', inAll: 'in tutta VERDEA' }, // allow-italian: fixture data, shown as written
  legalName: 'VERDEA S.r.l.',
  slug: 'orbit',
  refPrefix: 'VERDEA',
  registryName: 'RENTRI',
  it: {
    townsLabel: 'Comuni serviti',
    townsAbout: 'I comuni e i committenti di VERDEA, dati di esempio',
    servedTitle: (n) => `${n} comuni serviti, e Metropoli per Città Pulita`,
    servedBody: 'Il numero è quello del contatore della home page; la Dichiarazione ambientale parla di 20 comuni, una notizia di giugno 2026 di 25.',
    numbersBody: 'I contatori della home page di verdea.example, come li legge oggi.',
    organizationKeywords: 'partita iva sede legale borgoprova colleverde pec numero verde comuni certificazioni iso emas albo gestori flotta',
    sendExamples: 'ad Città Pulita, ai Comuni, ai fornitori',
    programsExamples: 'un ordine in OrdiniPro, un giro in RifiutiPro, le presenze in PresenzePro',
    flowEditExample: 'al passo 4 aggiungi chi avvisa Città Pulita se il recupero slitta',
    approveExamples: 'pagamenti con differenze, proroghe dei contratti a termine, partecipazione',
    variantReasonExample: 'Es. estensione dello spazzamento estivo nelle frazioni costiere',
    variantFlow: 'Variante di contratto',
    views: {
      stuckReports: 'Segnalazioni ferme',
      formsToCheck: 'Formulari da verificare',
      invoicesToCheck: 'Fatture da verificare',
      staffDue: 'Personale in scadenza entro 30 giorni',
    },
    tables: {
      segnalazioni: { label: 'Segnalazioni', about: 'Una riga per card dei flussi Segnalazioni Città Pulita e utenze e Rendiconto servizio foglie: Città Pulita, numero verde, app, AmbientePro' },
      fir: { label: 'Formulari FIR', about: 'Una riga per formulario del flusso Formulario FIR' },
      fatture: { label: 'Fatture passive', about: 'Una riga per fattura del flusso Fattura passiva' },
      gare: { label: 'Gare', about: 'Una riga per gara valutata' },
      personale: { label: 'Personale', about: 'Contratti a termine, presenze, ferie e turni' },
      varianti: { label: 'Varianti e atti', about: 'Varianti, rinnovi, subappalti e accordi in lavorazione' },
      contratti: { label: 'Contratti', about: 'Ogni contratto con la versione in vigore, il valore e le scadenze' },
      comuni: { label: 'Comuni serviti', about: 'I comuni e i committenti di VERDEA, dati di esempio' },
    },
  },
  en: {
    townsLabel: 'Towns served',
    townsAbout: 'The towns and clients of VERDEA, sample data',
    servedTitle: (n) => `${n} towns served, and Rome for Città Pulita`,
    servedBody: 'The number is the counter of the home page; the Environmental Statement says 20 towns, a news item of June 2026 says 25.',
    numbersBody: 'The counters of the verdea.example home page, as it reads today.',
    organizationKeywords: 'vat registered office borgoprova colleverde certified mail toll free towns certifications iso emas register fleet',
    sendExamples: 'to Città Pulita, the towns, suppliers',
    programsExamples: 'an order in OrdiniPro, a round in RifiutiPro, attendance in PresenzePro',
    flowEditExample: 'at step 4 add who tells Città Pulita when the recovery slips',
    approveExamples: 'payments with differences, extensions of fixed-term contracts, taking part',
    variantReasonExample: 'E.g. summer sweeping extended to the coastal villages',
    variantFlow: 'contract variation',
    views: {
      stuckReports: 'Stopped reports',
      formsToCheck: 'Forms to check',
      invoicesToCheck: 'Invoices to check',
      staffDue: 'Staff due within 30 days',
    },
    tables: {
      segnalazioni: { label: 'Reports', about: 'One row per card of the Segnalazioni Città Pulita e utenze and Rendiconto servizio foglie flows: Città Pulita, toll-free line, app, AmbientePro' },
      fir: { label: 'FIR forms', about: 'One row per form of the FIR form flow' },
      fatture: { label: 'Supplier invoices', about: 'One row per invoice of the supplier invoice flow' },
      gare: { label: 'Tenders', about: 'One row per tender assessed' },
      personale: { label: 'Staff', about: 'Fixed-term contracts, attendance, leave and shifts' },
      varianti: { label: 'Variations and deeds', about: 'Variations, renewals, subcontracts and agreements in progress' },
      contratti: { label: 'Contracts', about: 'Every contract with the version in force, its value and its dates' },
      comuni: { label: 'Towns served', about: 'The towns and clients of VERDEA, sample data' },
    },
  },
};
