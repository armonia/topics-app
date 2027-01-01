/**
 * The facts of the Consorzio di Bonifica di Pontesempio that
 * Settings > Organization prints, each with an example source and a sentence
 * that supports it. All of them are invented for the preview: the organization,
 * its annual report, its home page and every figure.
 *
 * Each fact keeps a source, so the screen can show where it would come from.
 *
 * The comuni are not here: they are the table «Comuni del comprensorio» of allow-italian: quotes the words on screen
 * «Dati» (`data.ts`, `PONTESEMPIO_TOWNS`), so the two pages count the same list.
 * Same shape as `../orbit-org/organization.ts`.
 */
import type { OrbitFact, SourceLink } from '../orbit-org/organization';

const BOOK: Omit<SourceLink, 'quote'> = {
  label: "Rapporto annuale 2025 del Consorzio", // allow-italian: fixture data, shown as written
  url: 'https://www.pontesempio.example/documenti/rapporto-annuale-2025.pdf',
};
const HOME: Omit<SourceLink, 'quote'> = { label: 'pontesempio.example', url: 'https://www.pontesempio.example' };

/** Who the Consorzio is: name, nature, law, seat, certified mail, phone, tax code, territory. */
export const PONTESEMPIO_IDENTITY: OrbitFact[] = [
  { id: 'name', label: 'Denominazione', value: 'Consorzio di Bonifica di Pontesempio', source: { ...BOOK, quote: 'l’ente si chiama oggi “Consorzio di Bonifica di Pontesempio”' } }, // allow-italian: fixture data, shown as written
  { id: 'founded', label: 'Costituzione', value: "12 marzo 1956, con DPR, come Consorzio di Bonifica dell'Agro di Pontesempio", source: { ...BOOK, quote: 'ente di diritto pubblico nato con DPR del 12 marzo 1956' } }, // allow-italian: fixture data, shown as written
  { id: 'nature', label: 'Natura giuridica', value: 'Ente pubblico economico a carattere associativo (L.R. Valdesempio 1 del 10 febbraio 2020, art. 9, comma 3)', source: { ...BOOK, quote: 'i Consorzi sono enti pubblici economici di natura associativa (art.9, comma 3)' } }, // allow-italian: fixture data, shown as written
  { id: 'law', label: 'Legge di riferimento', value: 'L.R. Valdesempio 1 del 10 febbraio 2020, che ha abrogato la L.R. 2/2001', source: { ...BOOK, quote: 'la L.R. n.1 del 10 febbraio 2020 prende il posto della L.R. n. 2/2001' } }, // allow-italian: fixture data, shown as written
  { id: 'seat', label: 'Sede', value: 'Via Esempio 1, 00000 Pontesempio (XX)', source: { ...HOME, quote: '00000 Pontesempio (XX)' } }, // allow-italian: fixture data, shown as written
  { id: 'pec', label: 'PEC', value: 'protocollo@pec.pontesempio.example', source: { ...HOME, quote: 'protocollo@pec.pontesempio.example' } }, // allow-italian: fixture data, shown as written
  { id: 'phone', label: 'Telefono', value: '000.0000000', source: { ...HOME, quote: 'Tel.: 000.0000000' } }, // allow-italian: fixture data, shown as written
  { id: 'tax', label: 'Codice fiscale', value: '00000000000', source: { ...HOME, quote: 'Cod. Fiscale 00000000000' } }, // allow-italian: fixture data, shown as written
  { id: 'territory', label: 'Comprensorio', value: 'Rioprova: bacini Rioprova, Torrenti Collinari e Valchiara', source: { ...BOOK, quote: 'oggi il Consorzio lavora nel comprensorio “Rioprova”, che riunisce i bacini Rioprova, Torrenti Collinari e Valchiara' } }, // allow-italian: fixture data, shown as written
  { id: 'members', label: 'Chi ne fa parte', value: 'Tutti i proprietari degli immobili che beneficiano delle opere di bonifica', source: { ...HOME, quote: "Fanno parte del Consorzio i proprietari di terreni e fabbricati che traggono beneficio dalle opere di bonifica." } }, // allow-italian: fixture data, shown as written
];

/** The example publishes no certification: the list stays empty on purpose. */
export interface PontesempioCertification {
  id: string;
  name: string;
  what: string;
  expires?: string;
}

export const PONTESEMPIO_CERTIFICATIONS: PontesempioCertification[] = [];

/** Where the empty list comes from: the example home page names none. */
export const PONTESEMPIO_CERTIFICATIONS_SOURCE: SourceLink = { ...HOME, quote: '' };

/** A figure of the Consorzio with its example source. */
export interface PontesempioNumber {
  id: string;
  label: string;
  value: string;
  source: SourceLink;
}

/** The figures «Organizzazione» prints, with invented values. */
export const PONTESEMPIO_NUMBERS: PontesempioNumber[] = [
  { id: 'area', label: 'ettari di comprensorio', value: '37.260', source: { ...BOOK, quote: 'Il comprensorio in cui il Consorzio opera misura 37.260 ettari.' } }, // allow-italian: fixture data, shown as written
  { id: 'network', label: 'km di rete idraulica', value: '520', source: { ...BOOK, quote: 'la rete idraulica è di circa 520 km' } }, // allow-italian: fixture data, shown as written
  { id: 'basins', label: 'vasche assorbenti e laminanti', value: '18', source: { ...BOOK, quote: 'Sono in esercizio 18 vasche' } }, // allow-italian: fixture data, shown as written
  { id: 'wells', label: 'pozzi della rete irrigua', value: '32', source: { ...BOOK, quote: '32 pozzi profondi, con 1.415 litri/secondo in tutto.' } }, // allow-italian: fixture data, shown as written
  { id: 'irrigated', label: 'ettari irrigati su 8.420 irrigabili', value: '1.236', source: { ...BOOK, quote: '1.236,00 ettari irrigati su 8.420,00 irrigabili' } }, // allow-italian: fixture data, shown as written
  /* The staff count is invented too; its quote is an example sentence. */
  { id: 'staff', label: 'dipendenti al 31/12/2024', value: '112', source: { label: 'pontesempio.example, Amministrazione trasparente, conto economico 2024', url: 'https://www.pontesempio.example/amministrazione-trasparente/', quote: '112 dipendenti (3 dirigenti, 27 impiegati, 82 operai)' } }, // allow-italian: fixture data, shown as written
];

/** The generic source of the figures, for the screens that print one link under all of them. */
export const PONTESEMPIO_NUMBERS_SOURCE: SourceLink = { ...BOOK, quote: 'Il comprensorio in cui il Consorzio opera misura 37.260 ettari.' }; // allow-italian: fixture data, shown as written

/** The towns and the table that lists them. */
export const PONTESEMPIO_SERVED_SOURCE: SourceLink = { ...BOOK, quote: 'COMUNI DEL COMPRENSORIO ALTO' }; // allow-italian: fixture data, shown as written
