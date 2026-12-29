/**
 * A cloud session has no `wait_for_condition` tool: it declares a wait with the LAST line of its
 * closing message (KANBAN-CLOUD-WAIT-01). Only the last one, so a summary that quotes the form
 * stays a delivery.
 */
export const WAIT_INSTRUCTIONS =
  "Se per continuare devi aspettare una condizione esterna (un'altra consegna, una build, un orario), non è una consegna: fai push di quello che hai e chiudi il messaggio con un'ultima riga, da sola, `TOPICS-WAIT <minuti>: <motivo>`. La card torna in attesa e riparte dal tuo ramo. Senza quella riga il lavoro va in review."; // allow-italian: prompt text the cloud agent reads

export interface DeclaredWait {
  minutes: number;
  reason: string;
  /** The closing message without the declaring line. */
  rest: string;
}

export function declaredWait(result: string): DeclaredWait | null {
  const lines = result.trimEnd().split("\n");
  let line = (lines.pop() ?? "").trim();
  // The session often formats the line as code or bold.
  const wrapper = line.match(/^[`*]+/)?.[0];
  if (wrapper && line.endsWith(wrapper)) line = line.slice(wrapper.length, -wrapper.length).trim();
  const m = line.match(/^TOPICS-WAIT[ \t]+(\d{1,4})[ \t]*:[ \t]*(\S.*)$/);
  return m ? { minutes: Number(m[1]), reason: m[2]!.trim(), rest: lines.join("\n").trim() } : null;
}
