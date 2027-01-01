/**
 * The comuni of the comprensorio «Rioprova», as the table «Comuni del allow-italian: quotes the words on screen
 * comprensorio» of «Dati» shows them. Every row is invented: two lists, «Comuni allow-italian: quotes the words on screen
 * del comprensorio Alto» (11) and «Comuni del comprensorio Basso» (10), and the allow-italian: quotes the words on screen
 * canals, torrents and basins each comune carries. No start date and no
 * service per comune is given, so `since` says so and `service` names the
 * comprensorio and the works listed there. Provinces are written as XX.
 *
 * The place names are made up for the example.
 *
 * `contracts` is empty: the contract author fills it with the ids of
 * `contracts.ts` that run in that comune. `place` is how the cards name the
 * place, when it is not the name of the comune.
 */
import type { OrbitTown } from '../orbit-org/data';

const BOOK = 'https://www.pontesempio.example/documenti/rapporto-annuale-2025.pdf';
const source = { host: 'pontesempio.example', url: BOOK };

const NO_START = "non indicato nel Rapporto annuale 2025"; // allow-italian: fixture data, shown as written

const high = (text: string) => `Comprensorio Alto. ${text}`; // allow-italian: fixture data, shown as written
const low = (text: string) => `Comprensorio Basso. ${text}`; // allow-italian: fixture data, shown as written
const NO_WORKS = "Nessun intervento citato nel Rapporto annuale 2025."; // allow-italian: fixture data, shown as written
const works = (list: string) => `Nel Rapporto annuale 2025: ${list}.`; // allow-italian: fixture data, shown as written

export const PONTESEMPIO_TOWNS: OrbitTown[] = [
  { id: 'bracciolo', name: 'Bracciolo', province: 'XX', service: high(works('Torrente Sassoso, Vallone Iris, Vallone Mandorlo, Vallone Pino, Vallone Sambuco')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'montefinto', name: 'Montefinto', province: 'XX', service: high(works('Canale Alloro, Canale Faggio, Vallone Valletta, Fiumicello Finto')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'sorbara', name: 'Sorbara', province: 'XX', service: high(works('Vallone Sorbo, Vallone della Stella, Vallone Salvia')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'solata', name: 'Solata', province: 'XX', service: high(works('Vallone Tufo, Vallone Castagno, Vasca Prato, Vasca Sorbo')), since: NO_START, source, contracts: ['ct-convenzione-difesa-suolo'] }, // allow-italian: fixture data, shown as written
  { id: 'castel-prova', name: 'Castel Prova', province: 'XX', service: high(works('Canale delle Noci, Canale Tiglio, Canale Ginepro, Canale Airone, Vasca Lecci')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'mercatello-di-sopra', name: 'Mercatello di Sopra', province: 'XX', service: high(works('Canale Mulino Vecchio, Canale Olmeto, Torrente Sassoso, Vasca Ciliegi')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'fiorzano', name: 'Fiorzano', province: 'XX', service: high(works('Torrente Brentella, Torrente San Finto')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'calvarolo', name: 'Calvarolo', province: 'XX', service: high(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'roccaprova', name: 'Roccaprova', province: 'XX', service: high(works('Collettore Cascine, Collettore Roccaprova')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontesempio-alta', name: 'Pontesempio Alta', province: 'XX', service: high(works('Alveo Rovere, Alveo Cedro, Canale Santa Prova, Vasca Santa Prova')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'cava-dei-campioni', name: "Cava dei Campioni", province: 'XX', service: high(works('Vallone Arbusto, Vallone Rovere, Vallone Cedro, Vallone Confine')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'palmeto-finto', name: 'Palmeto Finto', province: 'XX', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rioprova', name: 'Rioprova', province: 'XX', service: low(works('Canale Felce, Rio Brughiera, Vallone Tasso')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'poggioprova', name: 'Poggioprova', province: 'XX', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'stradella', name: 'Stradella', province: 'XX', service: low(works('Canale Chiaro, Canale Svolta')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'san-fittizio', name: 'San Fittizio', province: 'XX', service: low(works('Canale Rio Pioppi, Canale Rio Ginestra')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'boscofinto', name: 'Boscofinto', province: 'XX', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'scalandra', name: 'Scalandra', province: 'XX', service: low(works('Canale Salice, Rio Guado, Canale Controfosso Destro del fiume Rioprova')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'ortolano-sul-rio', name: 'Ortolano sul Rio', province: 'XX', service: low(works('Canale Betulla, Canale Quercia, Alveo Comune di Valle')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pievetta', name: 'Pievetta', province: 'XX', service: low(works('Alveo Comune di Valle, Vasca Pigne')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontesempio', name: 'Pontesempio', province: 'XX', service: low(`Sede del Consorzio. ${works('Alveo Comune di Valle, Canale Fosso del Mugnaio, Vasca Cicale')}`), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
];
