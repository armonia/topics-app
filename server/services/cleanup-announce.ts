/**
 * THE FIRST ROUND ONLY SAYS WHAT IT WOULD DO. Once per installation, before the cleanup removes anything by itself,
 * a row in the app's notices: how many folders, how much space, how to switch it off. 24 hours later it acts.
 * The order matters: the row first, the mark that starts the 24 hours after, and only for a row that was written.
 * Where there is no Trash nothing is ever removed, and the row says that instead.
 */
import { markAnnounced, markNoTrash, toldNoTrash } from "./worktree-gc-mode";
import { weighFolders } from "./worktree-gc-dryrun";

export interface AnnounceDeps {
  dir: string;
  language: string | null;
  /** This system has a Trash (`hasTrash`): the same answer the gate got. */
  trash: boolean;
  /** False when the row was not written. */
  notify: (n: { key: string; cycle: string; title: string; body: string }) => boolean;
  weigh?: (paths: readonly string[]) => Promise<Map<string, number | null>>;
  now?: () => number;
}

function announcementText(folders: number, bytes: number, dir: string, english: boolean): { title: string; body: string } {
  const gb = (bytes / 1e9).toFixed(1);
  if (english) {
    const what = folders === 0 ? "Right now there is nothing to move."
      : `At least 24 hours from now, ${folders === 1 ? "1 folder goes" : `${folders} folders go`} to the Trash (up to ${gb} GB; Topics never empties the Trash).`;
    return {
      title: "Finished work folders are now cleaned up by themselves",
      body: `Only folders whose work is already saved in full, and that nobody is using. ${what} To switch it off, ask an agent to set worktreeGcMode to list, or create the file ${dir}/disabled`,
    };
  }
  const what = folders === 0 ? "Adesso non c'è niente da spostare."
    : `Fra almeno 24 ore ${folders === 1 ? "1 cartella va" : `${folders} cartelle vanno`} nel Cestino (fino a ${gb.replace(".", ",")} GB; Topics non svuota mai il Cestino).`;
  return {
    title: "Le cartelle dei lavori finiti ora si puliscono da sole",
    body: `Solo quelle con il lavoro già salvato per intero e che nessuno sta usando. ${what} Per spegnerla chiedi a un agente di impostare worktreeGcMode su list, oppure crea il file ${dir}/disabled`,
  };
}

const noTrashText = (english: boolean) => english
  ? { title: "Finished work folders stay where they are", body: "The automatic cleanup removes nothing here: this system has no Trash to take a folder back from, and Topics does not delete them for good." }
  : { title: "Le cartelle dei lavori finiti restano dove sono", body: "Qui la pulizia automatica è ferma e non viene tolto niente: su questo sistema non c'è un Cestino da cui riprendere una cartella, e Topics non le cancella per sempre." };

/** True when the person has been told and the 24 hours have started. */
export async function announceCleanup(paths: readonly string[], d: AnnounceDeps): Promise<boolean> {
  const english = /^en/i.test(d.language ?? "");
  try {
    if (!d.trash) {
      if (!toldNoTrash(d.dir) && d.notify({ key: "worktree-cleanup", cycle: "no-trash", ...noTrashText(english) })) markNoTrash(d.dir);
      return false;
    }
    const sizes = await (d.weigh ?? weighFolders)(paths);
    const bytes = [...sizes.values()].reduce<number>((n, b) => n + (b ?? 0), 0);
    // One cycle for ever: a second call rewrites the same row, it never adds one.
    if (!d.notify({ key: "worktree-cleanup", cycle: "first-round", ...announcementText(paths.length, bytes, d.dir, english) })) throw new Error("the notice was not written");
    markAnnounced(d.dir, { folders: paths.length, bytes }, (d.now ?? Date.now)());
    return true;
  } catch (err) {
    console.warn("[worktree-gc] the first round could not be announced, nothing will be removed", err);
    return false;
  }
}
