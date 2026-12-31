/**
 * A comparison of three invented stays, as `show_view` arguments (GENUI-01).
 *
 * Names, links, ratings and dates are made up. The content is DATA, which is
 * the whole point of `show_view`.
 *
 * `img` is the folder the photos are served from: the spec writes generated
 * stand-ins under the test server's uploads.
 */

export const STAY_PHOTOS = {
  casa: ["casa_01.jpg", "casa_04.jpg", "casa_06.jpg", "casa_03.jpg", "casa_02.jpg", "casa_11.jpg"],
  faro: ["faro_00.jpg", "faro_02.jpg", "faro_03.jpg", "faro_01.jpg", "faro_07.jpg"],
  segno: ["segno_00.jpg", "segno_01.jpg", "segno_02.jpg", "segno_04.jpg", "segno_06.jpg"],
} as const;

const walk = (centre: number, beach: number, station: number, bus: number) => [
  { label: "centro", value: centre, unit: "min", better: "lower" },
  { label: "spiaggia", value: beach, unit: "min", better: "lower" },
  { label: "stazione", value: station, unit: "min", better: "lower" },
  { label: "bus aeroporto", value: bus, unit: "min", better: "lower" },
];

const photos = (img: string, files: readonly string[], captions: string[]) =>
  files.map((f, i) => ({ src: `${img}/${f}`, caption: captions[i] }));

export function staysCompare(img: string) {
  return {
    view: "compare",
    title: "Lidofinto, lun 13 - mer 15 maggio",
    subtitle: "2 notti, 2 persone. Prezzi totali con tasse; minuti a piedi, posizione CasaDemo indicativa.",
    verdict: "Faro Finto: suite tutta vostra a 3 minuti dal centro e 6 dalla stazione, e il regolamento permette di mangiare sul balcone. Chiedete all'host la suite col balcone.",
    options: [
      {
        title: "Casa Campione",
        subtitle: "Camera in casa dell'host, lungomare ovest · CasaDemo · 4,70 su 30",
        price: { amount: 184, currency: "EUR", note: "totale, 2 notti" },
        images: photos(img, STAY_PHOTOS.casa, ["Terrazza vista mare", "Colazione in terrazza", "Camera", "Soggiorno della casa", "Piscina condominiale", "Vista dalla finestra"]),
        pros: ["Colazione inclusa", "Terrazza vista mare: l'annuncio dice che lì si cena", "Mare a 30 m, zona tranquilla, piscina"],
        cons: ["In casa dell'host: terrazza in comune, camera senza serratura", "Il più lontano da centro e stazione"],
        metrics: walk(12, 3, 17, 9),
        link: { url: "https://casademo.example/rooms/1000000001?check_in=2030-05-13&check_out=2030-05-15&adults=2", label: "Apri su CasaDemo" },
      },
      {
        title: "Faro Finto",
        subtitle: "Suite in boutique hotel, centro storico · CasaDemo · 4,50 su 80",
        price: { amount: 184, currency: "EUR", note: "totale, 2 notti" },
        images: photos(img, STAY_PHOTOS.faro, ["Camera con porta-finestra", "Letto", "Angolo TV e tavolino", "Bagno", "La via"]),
        pros: ["Il più centrale: tutto entro 7 minuti", "Regolamento: si mangia sui balconi, se la suite ce l'ha", "Suite tutta vostra, voto posizione 4,7"],
        cons: ["Niente colazione: al bar, circa 10 € a testa", "Il balcone va chiesto all'host: non tutte le suite ce l'hanno"],
        metrics: walk(3, 4, 6, 7),
        link: { url: "https://casademo.example/rooms/1000000002?check_in=2030-05-13&check_out=2030-05-15&adults=2", label: "Apri su CasaDemo" },
        recommended: true,
      },
      {
        title: "Hotel Segnaposto",
        subtitle: "Camera con balcone, 16 m² · HotelDemo · posizione 9,0 su 1.000 giudizi",
        price: { amount: 180, currency: "EUR", note: "colazione inclusa, 2 notti" },
        images: photos(img, STAY_PHOTOS.segno, ["Camera (foto tipo)", "Terrazza sui tetti", "Colazione a buffet", "Piscina", "Bagno"]),
        pros: ["Colazione a buffet inclusa, ed è il più economico", "Bus aeroporto a 4 minuti, stazione a 6", "Cancellazione gratis fino all'11 maggio, paghi in hotel"],
        cons: ["Hotel senza cucina: per il balcone non dice nulla", "Arredo vecchio stile"],
        metrics: walk(6, 6, 6, 4),
        link: { url: "https://hoteldemo.example/hotel/segnaposto.html?checkin=2030-05-13&checkout=2030-05-15&group_adults=2", label: "Apri su HotelDemo" },
      },
    ],
  };
}
