/**
 * An invented trip as `table` and `timeline` views (GENUI-06/07).
 *
 * Every place, carrier, code and date here is made up. A value nobody read is
 * left empty (`null`) and said so in the footnote: a view that fills gaps with
 * guesses is the slop this feature exists to remove.
 */
export function trainsTable(): Record<string, unknown> {
  return {
    view: 'table',
    title: 'Borgofinto → Portoprova Centrale, lunedì 13 maggio',
    subtitle: 'Prima di prendere la linea S0 per Lidofinto',
    verdict: "Il Rapido delle 08:05: è l'unico treno con un orario letto, a Centrale alle 11:24 e a Lidofinto prima di pranzo.",
    columns: [
      { label: 'Mezzo' },
      { label: 'Partenza' },
      { label: 'Arrivo' },
      { label: 'Durata', format: 'duration', better: 'lower' },
      { label: 'Prezzo', format: 'price', unit: 'EUR', better: 'lower' },
    ],
    rows: [
      { cells: ['Rapido Ferroprova', '08:05', '11:24', 199, null], recommended: true, link: { url: 'https://tickets.ferroprova.example/', label: 'Biglietti Ferroprova' } },
      { cells: ['Treno via Montefinto', null, null, 180, 22.3], note: 'Orari del 13 non letti' },
      { cells: ['Bus Lineaprova', '16:30', '20:20', 230, 12.7], note: "L'ultimo dei 4 del giorno" },
    ],
    footnote: "Prezzo del Rapido da leggere su tickets.ferroprova.example. Da Centrale a Lidofinto: linea S0, circa 40 minuti.",
  };
}

export function doorToDoorTimeline(): Record<string, unknown> {
  return {
    view: 'timeline',
    title: 'Porta a porta, 13-15 maggio',
    subtitle: 'Aeroporto di Portoprova ↔ Lidofinto',
    verdict: 'Bus 999 andata e ritorno: 18,50 € in tutto. Il taxi conviene solo con molte valigie.',
    steps: [
      { day: 'Lunedì 13', time: '16:00', mode: 'plane', title: 'Atterraggio a XXA, Terminal 1', detail: 'AriaProva XX 1234' },
      {
        day: 'Lunedì 13', time: '16:50', mode: 'bus', title: 'Bus 999 dal T1 a Lidofinto, fermata Piazza Prova',
        duration: '32 min', price: { amount: 9.25, currency: 'EUR', note: 'a bordo' },
        detail: "Poi 5-15 minuti a piedi, secondo l'alloggio. Corse anche alle 17:20 e 17:50.",
        alternatives: [{ title: 'Taxi dal T1 alla porta', mode: 'taxi', detail: '47-53 €' }],
      },
      {
        day: 'Mercoledì 15', time: '11:30', mode: 'bus', title: 'Bus 999 da Piazza Prova al T1',
        detail: 'Arriva al T1 alle 12:00. Quello delle 12:00 è l\'ultimo con margine.',
        price: { amount: 9.25, currency: 'EUR' },
      },
      { day: 'Mercoledì 15', time: '12:00', mode: 'bus', title: 'Navetta gratuita dal T1 al T2', duration: '15 min' },
      { day: 'Mercoledì 15', time: '12:40', title: 'Al Terminal 2', deadline: true, detail: 'Ultimo orario comodo per il volo' },
      { day: 'Mercoledì 15', time: '14:10', mode: 'plane', title: 'Volo VoloFinto XX 5678 dal T2' },
    ],
  };
}
