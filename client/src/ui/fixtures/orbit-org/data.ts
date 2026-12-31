/**
 * The towns and clients VERDEA serves, as the table «Comuni serviti» of «Dati» (allow-italian: quotes the Italian interface)
 * shows them. All rows are invented: towns, services, dates and source links.
 * Two rows are past services.
 *
 * `contracts` names the contracts of `contracts.ts` signed with that town (or
 * that run there); `place` is how the cards of `cards.ts` name the place, when
 * it is not the town's name.
 */

export interface OrbitTown {
  /** Address segment: `/dati/comuni/castelmodello`. (allow-italian: address segment, not shown) */
  id: string;
  name: string;
  province: string;
  service: string;
  since: string;
  source: { host: string; url: string };
  /** A service VERDEA no longer runs. */
  past?: boolean;
  /** Ids of the contracts of `contracts.ts` that belong to it. */
  contracts: string[];
  /** How a card's `place` starts for it, when not with `name`. */
  place?: string;
}

const PORTAL_HOST = 'verdea-utenze.example';
const SITE = 'verdea.example';
const portal = (slug: string) => `https://verdea-utenze.example/home/comuni/${slug}/`;

export const ORBIT_TOWNS: OrbitTown[] = [
  { id: 'marinella', name: 'Marinella', province: 'XX', service: 'Servizio integrato di raccolta e smaltimento RSU porta a porta, lavaggio strade; spazzamento e servizi complementari', since: '2018 (contratto 15.3.2018); rinnovato nel 2022 per 5 anni', source: { host: PORTAL_HOST, url: portal('marinella') }, contracts: ['c-marinella'] }, // allow-italian: fixture data, shown as written
  { id: 'albereto', name: 'Albereto', province: 'XX', service: 'Raccolta e trasporto rifiuti urbani e altri servizi di igiene urbana, spazzamento meccanizzato, isole ecologiche informatizzate', since: 'Già servito nel 2023; nuovo appalto di 7 anni aggiudicato il 20.05.2025', source: { host: SITE, url: 'https://verdea.example/notizie/' }, contracts: ['c-albereto'] }, // allow-italian: fixture data, shown as written
  { id: 'bellaprova', name: 'Bellaprova', province: 'XX', service: 'Gestione integrata RSU e igiene urbana, porta a porta, lavaggio strade', since: '1999 (raccolta a cassonetto); 2003 porta a porta spinto; nuovo contratto nel 2021', source: { host: PORTAL_HOST, url: portal('bellaprova') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'camporosso', name: 'Camporosso', province: 'XX', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: "14/07/2017 (affidamento d'urgenza per 3 mesi)", source: { host: PORTAL_HOST, url: portal('camporosso') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'capofonte-antica', name: 'Capofonte Antica', province: 'XX', service: 'Spazzamento, raccolta, trasporto e smaltimento rifiuti urbani e servizi complementari', since: '17/11/2020 (contratto)', source: { host: PORTAL_HOST, url: portal('capofonte-antica') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'castel-prova', name: 'Castel Prova', province: 'XX', service: 'Igiene urbana: raccolta porta a porta, spazzamento e lavaggio strade, ingombranti e RAEE', since: 'Almeno dal 2023; nuovo piano a luglio 2026', source: { host: PORTAL_HOST, url: portal('castel-prova') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'castelmodello', name: 'Castelmodello', province: 'XX', service: 'Gestione integrata rifiuti e spazzamento stradale', since: 'Contratto triennale del 2018; nuovo appalto di 4 anni dal 01/03/2026', source: { host: SITE, url: 'https://verdea.example/notizie/' }, contracts: ['c-castelmodello', 'c-sub-lavaggio', 'c-td-castelmodello', 'c-accordo-castelmodello'] }, // allow-italian: fixture data, shown as written
  { id: 'colleverde', name: 'Colleverde', province: 'XX', service: 'Piano di gestione dei rifiuti, porta a porta, centro di raccolta comunale; sede della direzione di VERDEA', since: 'Contratto 12/05/2020; gestore uscente', source: { host: PORTAL_HOST, url: portal('colleverde') }, contracts: ['c-accordo-turni'] }, // allow-italian: fixture data, shown as written
  { id: 'fontechiara', name: 'Fontechiara', province: 'YY', service: 'Raccolta porta a porta, spazzamento, centri di raccolta comunali', since: '01/07/2021 (contratto Rep. 106 del 11.08.2021)', source: { host: PORTAL_HOST, url: portal('fontechiara') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'montemodello-basso', name: 'Montemodello Basso', province: 'XX', service: 'Raccolta integrata porta a porta e trasporto, lavaggio strade', since: '2021 (aggiudicazione del 15/07/2021)', source: { host: PORTAL_HOST, url: portal('m-modello-basso') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'montemodello-alto', name: 'Montemodello Alto', province: 'XX', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: '1991/1994 (primo comune servito); nuovo servizio da gennaio 2026', source: { host: PORTAL_HOST, url: portal('m-modello-alto') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'poggioverde', name: 'Poggioverde', province: 'XX', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: 'non indicato', source: { host: PORTAL_HOST, url: portal('poggioverde') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontenuovo-marina', name: 'Pontenuovo Marina', province: 'XX', service: 'Spazzamento, raccolta, trasporto e smaltimento o recupero rifiuti urbani e servizi complementari', since: '2020; nuova aggiudicazione nel 2022', source: { host: PORTAL_HOST, url: portal('pontenuovo-marina') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rocca-modello', name: 'Rocca Modello', province: 'YY', service: 'Igiene urbana, raccolta e trasporto rifiuti con domiciliare differenziata', since: '2014 (primo comune nel Valdimezzo); appalto di 8 anni aggiudicato il 14/11/2022', source: { host: PORTAL_HOST, url: portal('rocca-modello') }, contracts: ['c-rocca-modello'] }, // allow-italian: fixture data, shown as written
  { id: 'san-modello-a-mare', name: 'San Modello a Mare', province: 'XX', service: 'Gestione integrata RSU e igiene urbana', since: 'Già servito nel 2017; contratto del 12/09/2022', source: { host: PORTAL_HOST, url: portal('san-modello-a-mare') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rioprova', name: 'Rioprova', province: 'XX', service: 'Servizio integrato di igiene urbana: raccolta domiciliare, spazzamento, servizi complementari', since: '1994 (primo appalto di igiene urbana); contratto del 21/09/2022', source: { host: PORTAL_HOST, url: portal('rioprova') }, contracts: ['c-rioprova'] }, // allow-italian: fixture data, shown as written
  { id: 'selvette', name: 'Selvette', province: 'XX', service: 'Raccolta, trasporto e recupero o smaltimento rifiuti urbani, spazzamento, servizi accessori', since: '12/12/2022 (contratto)', source: { host: PORTAL_HOST, url: portal('selvette') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'sicomoro-dei-colli', name: 'Sicomoro dei Colli', province: 'XX', service: 'Servizio triennale di raccolta, trasporto, smaltimento RSU e igiene urbana', since: '18/10/2022 (contratto)', source: { host: PORTAL_HOST, url: portal('sicomoro-dei-colli') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'valle-di-prova', name: 'Valle di Prova', province: 'XX', service: 'Igiene urbana e servizi complementari', since: '12/12/2017 (contratto); scaduto il 21/03/2025, servizio proseguito', source: { host: PORTAL_HOST, url: portal('valle-di-prova') }, contracts: ['c-vallo'] }, // allow-italian: fixture data, shown as written
  { id: 'roma', name: 'Città Metropoli (committente Città Pulita S.p.A.)', province: 'YY', service: 'Raccolta porta a porta delle utenze non domestiche, raccolta foglie e diserbo, Foglie Pulite (spazzamento foglie in project financing)', since: '2014 (prime gare Città Pulita); Foglie Pulite da novembre 2024', source: { host: PORTAL_HOST, url: 'https://verdea-utenze.example/chi-siamo/' }, contracts: ['c-smart-leaf'], place: 'Metropoli' }, // allow-italian: fixture data, shown as written
  { id: 'olmeta', name: 'Olmeta', province: 'ZZ', service: 'Igiene urbana', since: '2008', source: { host: SITE, url: 'https://verdea.example/chi-siamo/' }, past: true, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'frassineto', name: 'Frassineto', province: 'YY', service: 'Igiene urbana: spazzamento, raccolta e trasporto RU (proroga tecnica 2019)', since: 'Fino al 30/06/2021', source: { host: 'trasparenza.comune.frassineto.rm.it', url: 'https://trasparenza.comune.frassineto.rm.it/archivio11_bandi-gare-e-contratti-fino-al-31122023_0_506117_876_1.html' }, past: true, contracts: [] }, // allow-italian: fixture data, shown as written
];
