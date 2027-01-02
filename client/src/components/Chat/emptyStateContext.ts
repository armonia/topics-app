import { getProjectLabel } from '../../lib/projectLabel';
import type { Topic } from '../../types';
import { projectRootOf } from '../../state/projectRoots';

/**
 * COSA C'E' A SISTEMA, detto prima di scrivere e non dopo.
 *
 * Un topic porta addosso scelte che decidono come rispondera': quale modello,
 * quanto effort, se puo' agire da solo, quali file si porta dentro, se vede gli
 * strumenti globali o solo quelli di Topics. Fino al 16/08 nel vuoto non se ne
 * vedeva NESSUNA — si leggeva il nome e si scriveva al buio, e la differenza
 * fra una chat che chiede prima di toccare i file e una che non chiede si
 * scopriva dopo averle scritto.
 *
 * Si mostra solo cio' che e' stato SCELTO: un campo assente vuol dire «il
 * default», e stampare «modello: auto, effort: auto, autonomia: ask» sarebbe
 * rumore che si impara a non leggere, invece di informazione. Per lo stesso
 * motivo `mcpPolicy` compare solo quando RESTRINGE: e' una limitazione, e le
 * limitazioni vanno dette; la larghezza normale no.
 */
export function contextBits(
  topic: Topic,
  t: (k: string, v?: Record<string, string | number>) => string,
  /** Il modello che la chat userebbe ADESSO, quando il topic non ne impone uno.
   *  Facoltativo: senza, la riga si comporta come prima. */
  modelEffettivo?: string | null,
  /** The names the model selector writes for an id and an engine («Opus 5.5»,
   *  «Claude Code»): without them the line prints the raw ids. */
  names?: { model: (id: string) => string; provider: (name: string) => string },
): string[] {
  const bits: string[] = [];
  if (topic.projectPath) {
    // The project, not the worktree folder the chat happens to work in.
    const nome = getProjectLabel(projectRootOf(topic.projectPath));
    if (nome) bits.push(t('chat.empty.project', { name: nome }));
  }
  // IL MODELLO VERO, non solo quello scritto sul topic.
  //
  // `topic.model` e' l'OVERRIDE: se non lo tocchi resta vuoto e la riga taceva,
  // mentre la barra sotto al composer mostrava benissimo `claude-opus-5`. Due
  // superfici a un centimetro di distanza che dicevano due cose diverse sulla
  // stessa chat, e quella muta era proprio quella che si legge PRIMA di
  // scrivere. `modelEffettivo` e' il ripiego, risolto dal chiamante con la
  // stessa `resolveEffectiveProvider` della barra: una fonte sola, o un giorno
  // divergono di nuovo.
  const modello = topic.model || modelEffettivo;
  if (modello) bits.push(t('chat.empty.model', { model: names ? names.model(modello) : modello }));
  if (topic.effort) bits.push(t('chat.empty.effort', { effort: topic.effort }));
  if (topic.provider) bits.push(t('chat.empty.provider', { provider: names ? names.provider(topic.provider) : topic.provider }));
  if (topic.autonomyLevel === 'ask') bits.push(t('chat.empty.autonomyAsk'));
  else if (topic.autonomyLevel === 'auto-apply') bits.push(t('chat.empty.autonomyAutoApply'));
  else if (topic.autonomyLevel === 'yolo') bits.push(t('chat.empty.autonomyYolo'));
  const n = topic.contextFiles?.length ?? 0;
  if (n > 0) bits.push(t('chat.empty.contextFiles', { n }));
  if (topic.mcpPolicy === 'bridge-only') bits.push(t('chat.empty.mcpBridge'));
  return bits;
}

