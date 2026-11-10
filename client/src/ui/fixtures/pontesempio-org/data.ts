/**
 * The comuni of the comprensorio «Rioprova», as the table «Comuni del allow-italian: quotes the words on screen
 * comprensorio» of «Dati» shows them. Every row comes from the Libro dell'anno allow-italian: quotes the words on screen
 * 2025 of the Consorzio: the two lists «Comuni del comprensorio Alto» (11) and allow-italian: quotes the words on screen
 * «Comuni del comprensorio Basso» (10), and the canals, torrents and basins allow-italian: quotes the words on screen
 * each comune carries in the book. The book gives no start date and no
 * service per comune, so `since` says so and `service` names the comprensorio
 * and the works the book lists there. The provinces are the ones the book
 * prints next to the works (SA, AV) or the known ones (NA).
 *
 * `contracts` is empty: the contract author fills it with the ids of
 * `contracts.ts` that run in that comune. `place` is how the cards name the
 * place, when it is not the name of the comune.
 */
import type { OrbitTown } from '../orbit-org/data';

const BOOK = 'https://www.pontesempio.example/site/wp-content/uploads/2026/03/web_librodellanno-2025-consorziobonifica.pdf';
const source = { host: 'pontesempio.example', url: BOOK };

const NO_START = "non indicato nel Libro dell'anno 2025"; // allow-italian: fixture data, shown as written

const high = (text: string) => `Comprensorio Alto. ${text}`; // allow-italian: fixture data, shown as written
const low = (text: string) => `Comprensorio Basso. ${text}`; // allow-italian: fixture data, shown as written
const NO_WORKS = "Nessun intervento citato nel Libro dell'anno 2025."; // allow-italian: fixture data, shown as written
const works = (list: string) => `Nel Libro dell'anno 2025: ${list}.`; // allow-italian: fixture data, shown as written

export const PONTESEMPIO_TOWNS: OrbitTown[] = [
  { id: 'bracciolo', name: 'Bracciolo', province: 'SA', service: high(works('Torrente Sassoso, Vallone Ionne, Vallone Marzio, Vallone Pesco, Vallone Salto')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'montefinto', name: 'Montefinto', province: 'AV', service: high(works('Canale Alloro, Canale Vietri, Vallone Valle, Fiumicello Borgo')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'fragola', name: 'Fragola', province: 'AV', service: high(works('Vallone San Vito, Vallone della Starza, Vallone Santo Spirito')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'siano', name: 'Solata', province: 'SA', service: high(works('Vallone Tufo, Vallone Castagno, Vasca Campo, Vasca San Vito')), since: NO_START, source, contracts: ['ct-convenzione-difesa-suolo'] }, // allow-italian: fixture data, shown as written
  { id: 'castel-san-giorgio', name: 'Castel San Giorgio', province: 'SA', service: high(works('Canale dei Mulini, Canale Lauro, Canale Ginepro, Canale Airone, Vasca Lanterna')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'mercatello-di-sopra', name: 'Mercatello di Sopra', province: 'SA', service: high(works('Canale Mulino Vecchio, Canale Noceto, Torrente Sassoso, Vasca Ciottoli')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'fiorzano', name: 'Fiorzano', province: 'SA', service: high(works('Torrente Brentella, Torrente San Rocco')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'calvoprova', name: 'Calvoprova', province: 'SA', service: high(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'roccaprova', name: 'Roccaprova', province: 'SA', service: high(works('Collettore Cascine, Collettore Roccaprova')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontesempio-alta', name: 'Pontesempio Alta', province: 'SA', service: high(works('Alveo Bagnara, Alveo Citola, Canale Santa Croce, Vasca Santa Croce')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'cava-dei-campioni', name: "Cava dei Campioni", province: 'SA', service: high(works('Vallone Arbusto, Vallone Bagnara, Vallone Citola, Vallone Confine')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'palma-campania', name: 'Palma Campania', province: 'NA', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rioprova', name: 'Rioprova', province: 'SA', service: low(works('Canale Frana, Rio Brughiera, Vallone Trave')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'poggioprova', name: 'Poggioprova', province: 'NA', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'stradella', name: 'Stradella', province: 'NA', service: low(works('Canale Corrente, Canale Rivolta')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'san-fittizio', name: 'San Fittizio', province: 'SA', service: low(works('Canale Rio Casette, Canale Rio Ginestra')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'boscofinto', name: 'Boscofinto', province: 'NA', service: low(NO_WORKS), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'scalandra', name: 'Scalandra', province: 'SA', service: low(works('Canale Salice, Rio Guado, Canale Controfosso Destro del fiume Rioprova')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'san-marzano-sul-rioprova', name: 'Ortolano sul Rioprova', province: 'SA', service: low(works('Canale Betulla, Canale Quercia, Alveo Comune di Valle')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pagani', name: 'Pievetta', province: 'SA', service: low(works('Alveo Comune di Valle, Vasca Pigne')), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontesempio', name: 'Pontesempio', province: 'SA', service: low(`Sede del Consorzio. ${works('Alveo Comune di Valle, Canale Fosso del Mugnaio, Vasca Cicale')}`), since: NO_START, source, contracts: [] }, // allow-italian: fixture data, shown as written
];
