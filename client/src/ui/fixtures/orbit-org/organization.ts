/**
 * The facts of VERDEA S.r.l. that Settings > Organization prints, each with a
 * source link. The company is invented: every value, link and quoted passage
 * here is sample data.
 *
 * The towns are not here: they are the table «Comuni serviti» of «Dati» (allow-italian: quotes the Italian interface)
 * (`data.ts`, `ORBIT_TOWNS`), so the two pages count the same list.
 */

export interface SourceLink {
  label: string;
  url: string;
  /** The words of the page that support the fact, verbatim. */
  quote: string;
}

export interface OrbitFact {
  id: string;
  label: string;
  value: string;
  source: SourceLink;
}

const HOME: Omit<SourceLink, 'quote'> = { label: 'verdea.example', url: 'https://verdea.example/' };
const DECLARATION: Omit<SourceLink, 'quote'> = { label: 'Dichiarazione ambientale EMAS, ente di esempio 15/05/2026', url: 'https://verdea.example/dichiarazione-ambientale.pdf' }; // allow-italian: fixture data, shown as written
const CERTIFICATIONS: Omit<SourceLink, 'quote'> = { label: 'verdea.example, certificazioni', url: 'https://verdea.example/certificazioni/' }; // allow-italian: fixture data, shown as written
const REGULATOR_PORTAL: Omit<SourceLink, 'quote'> = { label: 'portale ARERA di VERDEA', url: 'https://verdea-utenze.example/' }; // allow-italian: fixture data, shown as written

/** Who VERDEA is: name, tax numbers, offices, certified mail, toll-free number, register. */
export const ORBIT_IDENTITY: OrbitFact[] = [
  { id: 'name', label: 'Denominazione', value: 'VERDEA S.r.l., Società di esempio per i servizi ambientali', source: { label: 'verdea.example, chi siamo', url: 'https://verdea.example/chi-siamo/', quote: 'Verdea è una società di esempio per i servizi ambientali' } }, // allow-italian: fixture data, shown as written
  { id: 'vat', label: 'Partita IVA', value: '00000000001', source: { ...HOME, quote: 'p.iva: 00000000001' } }, // allow-italian: fixture data, shown as written
  { id: 'tax', label: 'Codice fiscale', value: '00000000002', source: { label: 'avviso TED 000000-2025', url: 'https://ted.europa.eu/it/notice/000000-2025/pdf', quote: 'Numero di registrazione: 00000000002' } }, // allow-italian: fixture data, shown as written
  { id: 'legal', label: 'Sede legale', value: 'Corso Esempio 1, 00000 Borgoprova (XX)', source: { ...HOME, quote: 'Corso Esempio, 1' } }, // allow-italian: fixture data, shown as written
  { id: 'operations', label: 'Sede amministrativa e operativa', value: 'Colleverde, Via dell’Officina, zona artigianale: uffici, deposito automezzi, officina', source: { ...DECLARATION, quote: 'la sede operativa è a Colleverde in Via dell’Officina in zona artigianale' } }, // allow-italian: fixture data, shown as written
  { id: 'pec', label: 'PEC', value: 'info@pec.verdea.example', source: { ...DECLARATION, quote: 'info@pec.verdea.example' } }, // allow-italian: fixture data, shown as written
  { id: 'freephone', label: 'Numero verde', value: '800.000000, dalle 08:00 alle 19:00', source: { ...REGULATOR_PORTAL, quote: '800.000000' } }, // allow-italian: fixture data, shown as written
  { id: 'register', label: 'Albo Nazionale Gestori Ambientali', value: 'XX00000, sezione Valdesempio: cat. 1 classe C, 2bis, 4 classe D, 5 classe E, 8 classe E', source: { ...DECLARATION, quote: 'n° iscrizione XX00000' } }, // allow-italian: fixture data, shown as written
  { id: 'holding', label: 'Controllata da', value: 'Capogruppo Esempio', source: { label: 'verdea.example, chi siamo', url: 'https://verdea.example/chi-siamo/', quote: 'Verdea fa parte della Capogruppo Esempio' } }, // allow-italian: fixture data, shown as written
];

export interface OrbitCertification {
  id: string;
  name: string;
  /** What it certifies, in plain words. */
  what: string;
  /** The expiry printed on the PDF on the site, when the source gives one (`YYYY-MM-DD`). */
  expires?: string;
}

export const ORBIT_CERTIFICATIONS_SOURCE: SourceLink = { ...CERTIFICATIONS, quote: 'Il sistema di gestione per la qualità dell’azienda è certificato.' }; // allow-italian: fixture data, shown as written

export const ORBIT_CERTIFICATIONS: OrbitCertification[] = [
  { id: 'iso9001', name: 'ISO 9001', what: 'qualità dei processi' }, // allow-italian: fixture data, shown as written
  { id: 'iso14001', name: 'ISO 14001', what: 'gestione ambientale' }, // allow-italian: fixture data, shown as written
  { id: 'iso45001', name: 'ISO 45001', what: 'salute e sicurezza sul lavoro' }, // allow-italian: fixture data, shown as written
  { id: 'iso37001', name: 'ISO 37001', what: 'prevenzione della corruzione', expires: '2026-12-15' }, // allow-italian: fixture data, shown as written
  { id: 'sa8000', name: 'SA 8000', what: 'responsabilità sociale verso i lavoratori', expires: '2028-04-15' }, // allow-italian: fixture data, shown as written
  { id: 'emas', name: 'EMAS IT-000000', what: 'registrazione ambientale europea, dichiarazione convalidata da un ente di esempio il 15/05/2026' }, // allow-italian: fixture data, shown as written
  { id: 'pdr125', name: 'UNI/PdR 125', what: 'parità di genere' }, // allow-italian: fixture data, shown as written
  { id: 'legality', name: 'Rating di legalità', what: 'due stelle, RT 0000' }, // allow-italian: fixture data, shown as written
];

/** The counters of the home page, as they read today. */
export const ORBIT_NUMBERS_SOURCE: SourceLink = { ...HOME, quote: 'FLOTTA 240 RISORSE 610' };

export const ORBIT_NUMBERS: Array<{ id: string; label: string; value: string }> = [
  { id: 'fleet', label: 'mezzi della flotta', value: '240' }, // allow-italian: fixture data, shown as written
  { id: 'people', label: 'risorse', value: '610' }, // allow-italian: fixture data, shown as written
  { id: 'towns', label: 'comuni serviti', value: '19' }, // allow-italian: fixture data, shown as written
  { id: 'waste', label: 'kg di rifiuti gestiti', value: '84.000.000' }, // allow-italian: fixture data, shown as written
];

/** The portal with one page per town served. */
export const ORBIT_SERVED_SOURCE: SourceLink = { ...REGULATOR_PORTAL, quote: 'servizio di gestione dei rifiuti urbani' }; // allow-italian: fixture data, shown as written
