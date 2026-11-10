/**
 * The towns and clients ORBIT serves, as the table «Comuni serviti» of «Dati» (allow-italian: quotes the Italian interface)
 * shows them. Every row comes from the public sources read on 8/11/2026 and
 * listed in `DATI-VERI-ORBIT.md` of the mockup: the service and the start are
 * written as the source says them, and `source` is the page that says it
 * (opened as an external link). Two rows are past services.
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
  /** A service ORBIT no longer runs. */
  past?: boolean;
  /** Ids of the contracts of `contracts.ts` that belong to it. */
  contracts: string[];
  /** How a card's `place` starts for it, when not with `name`. */
  place?: string;
}

const PORTAL_HOST = 'alfaimpianti-arera.com';
const SITE = 'alfaimpianti.it';
const portal = (slug: string) => `https://alfaimpianti-arera.com/home/comuni/${slug}/`;

export const ORBIT_TOWNS: OrbitTown[] = [
  { id: 'marinella', name: 'Marinella', province: 'SA', service: 'Servizio integrato di raccolta e smaltimento RSU porta a porta, lavaggio strade; spazzamento e servizi complementari', since: '2018 (contratto 8.2.2018); rinnovato nel 2022 per 5 anni', source: { host: PORTAL_HOST, url: portal('marinella') }, contracts: ['c-marinella'] }, // allow-italian: fixture data, shown as written
  { id: 'albereto', name: 'Albereto', province: 'SA', service: 'Raccolta e trasporto rifiuti urbani e altri servizi di igiene urbana, spazzamento meccanizzato, isole ecologiche informatizzate', since: 'Già servito nel 2023; nuovo appalto di 7 anni aggiudicato il 13.05.2025', source: { host: SITE, url: 'https://alfaimpianti.it/igiene-urbana-albereto-orbit/' }, contracts: ['c-albereto'] }, // allow-italian: fixture data, shown as written
  { id: 'bellaprova', name: 'Bellaprova', province: 'SA', service: 'Gestione integrata RSU e igiene urbana, porta a porta, lavaggio strade', since: '1997 (raccolta a cassonetto); 2001 porta a porta spinto; nuovo contratto nel 2021', source: { host: PORTAL_HOST, url: portal('bellaprovasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'camerina', name: 'Camerina', province: 'SA', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: "30/06/2017 (affidamento d'urgenza per 3 mesi)", source: { host: PORTAL_HOST, url: portal('camerinasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'capofonte-antica', name: 'Capofonte Antica', province: 'SA', service: 'Spazzamento, raccolta, trasporto e smaltimento rifiuti urbani e servizi complementari', since: '03/11/2020 (contratto)', source: { host: PORTAL_HOST, url: portal('capofonte-anticasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'castel-san-giorgio', name: 'Castel San Giorgio', province: 'SA', service: 'Igiene urbana: raccolta porta a porta, spazzamento e lavaggio strade, ingombranti e RAEE', since: 'Almeno dal 2023; nuovo piano a luglio 2026', source: { host: PORTAL_HOST, url: portal('castel-san-giorgiosa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'castelmodello', name: 'Castelmodello', province: 'SA', service: 'Gestione integrata rifiuti e spazzamento stradale', since: 'Contratto triennale del 2018; nuovo appalto di 4 anni dal 01/04/2026', source: { host: SITE, url: 'https://alfaimpianti.it/castelmodello-al-via-il-nuovo-servizio-di-gestione-integrata-dei-rifiuti-e-di-spazzamento-stradale/' }, contracts: ['c-castelmodello', 'c-sub-lavaggio', 'c-td-castelmodello', 'c-accordo-castelmodello'] }, // allow-italian: fixture data, shown as written
  { id: 'colleverde', name: 'Colleverde', province: 'SA', service: 'Piano di gestione dei rifiuti, porta a porta, centro di raccolta comunale; sede della direzione di ORBIT', since: 'Contratto 23/04/2020; gestore uscente', source: { host: PORTAL_HOST, url: portal('ebolisa') }, contracts: ['c-accordo-turni'] }, // allow-italian: fixture data, shown as written
  { id: 'grottaprova', name: 'Grottaprova', province: 'RM', service: 'Raccolta porta a porta, spazzamento, centri di raccolta comunali', since: '01/06/2021 (contratto Rep. 6841 del 04.08.2021)', source: { host: PORTAL_HOST, url: portal('grottaprovasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'colle-pugliano', name: 'Colle Pugliano', province: 'SA', service: 'Raccolta integrata porta a porta e trasporto, lavaggio strade', since: '2021 (aggiudicazione del 25/06/2021)', source: { host: PORTAL_HOST, url: portal('m-puglianosa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'colle-rovella', name: 'Colle Rovella', province: 'SA', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: '1989/1990 (primo comune servito); nuovo servizio da gennaio 2026', source: { host: PORTAL_HOST, url: portal('m-rovellasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pollaio', name: 'Pollaio', province: 'SA', service: 'Raccolta e smaltimento RSU porta a porta, lavaggio strade', since: 'non indicato', source: { host: PORTAL_HOST, url: portal('pollicasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'pontenuovo-marina', name: 'Pontenuovo Marina', province: 'SA', service: 'Spazzamento, raccolta, trasporto e smaltimento o recupero rifiuti urbani e servizi complementari', since: '2020; nuova aggiudicazione nel 2022', source: { host: PORTAL_HOST, url: portal('pontenuovo-marinasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rocca-modello', name: 'Rocca Modello', province: 'RM', service: 'Igiene urbana, raccolta e trasporto rifiuti con domiciliare differenziata', since: '2013 (primo comune nel Lazio); appalto di 8 anni aggiudicato il 02/11/2022', source: { host: PORTAL_HOST, url: portal('rocca-priorasa') }, contracts: ['c-rocca-modello'] }, // allow-italian: fixture data, shown as written
  { id: 'san-giovanni-a-piro', name: 'San Giovanni a Piro', province: 'SA', service: 'Gestione integrata RSU e igiene urbana', since: 'Già servito nel 2017; contratto del 22/09/2022', source: { host: PORTAL_HOST, url: portal('san-giovanni-a-pirosa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'rioprova', name: 'Rioprova', province: 'SA', service: 'Servizio integrato di igiene urbana: raccolta domiciliare, spazzamento, servizi complementari', since: '1992 (primo appalto di igiene urbana); contratto del 30/09/2022', source: { host: PORTAL_HOST, url: portal('sarnosa') }, contracts: ['c-rioprova'] }, // allow-italian: fixture data, shown as written
  { id: 'serre', name: 'Serre', province: 'SA', service: 'Raccolta, trasporto e recupero o smaltimento rifiuti urbani, spazzamento, servizi accessori', since: '05/12/2022 (contratto)', source: { host: PORTAL_HOST, url: portal('serresa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'signano-di-prova', name: 'Signano di Prova', province: 'SA', service: 'Servizio triennale di raccolta, trasporto, smaltimento RSU e igiene urbana', since: '11/10/2022 (contratto)', source: { host: PORTAL_HOST, url: portal('signano-di-provasa') }, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'valle-di-prova', name: 'Valle di Prova', province: 'SA', service: 'Igiene urbana e servizi complementari', since: '05/12/2017 (contratto); scaduto il 14/03/2025, servizio proseguito', source: { host: PORTAL_HOST, url: portal('valle-di-provasa') }, contracts: ['c-vallo'] }, // allow-italian: fixture data, shown as written
  { id: 'roma', name: 'Metropoli Capitale (committente Città Pulita S.p.A.)', province: 'RM', service: 'Raccolta porta a porta delle utenze non domestiche, raccolta foglie e diserbo, Foglie Pulite (spazzamento foglie in project financing)', since: '2013 (prime gare Città Pulita); Foglie Pulite da ottobre 2024', source: { host: PORTAL_HOST, url: 'https://alfaimpianti-arera.com/chi-siamo/' }, contracts: ['c-foglie'], place: 'Roma' }, // allow-italian: fixture data, shown as written
  { id: 'ostuni', name: 'Ostuni', province: 'BR', service: 'Igiene urbana', since: '2007', source: { host: SITE, url: 'https://alfaimpianti.it/chi-siamo/' }, past: true, contracts: [] }, // allow-italian: fixture data, shown as written
  { id: 'frascaprova', name: 'Frascaprova', province: 'RM', service: 'Igiene urbana: spazzamento, raccolta e trasporto RU (proroga tecnica 2019)', since: 'Fino al 31/05/2021', source: { host: 'trasparenza.comune.frascaprova.rm.it', url: 'https://trasparenza.comune.frascaprova.rm.it/archivio11_bandi-gare-e-contratti-fino-al-31122023_0_506117_876_1.html' }, past: true, contracts: [] }, // allow-italian: fixture data, shown as written
];
