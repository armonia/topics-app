/**
 * THE FIRST ROUND ONLY SAYS WHAT IT WOULD DO. Once per installation, before the cleanup removes anything by itself,
 * a row in the app's notices: how many folders, how much space, how to switch it off. From the next round it acts.
 * The order matters: the row first, the mark that opens the way after, so a notice that fails keeps everything.
 */
import { markAnnounced } from "./worktree-gc-mode";
import { weighFolders } from "./worktree-gc-dryrun";

export interface AnnounceDeps {
  dir: string;
  language: string | null;
  notify: (n: { key: string; cycle: string; title: string; body: string }) => void;
  weigh?: (paths: readonly string[]) => Promise<Map<string, number | null>>;
}

export function announcementText(folders: number, bytes: number, dir: string, english: boolean): { title: string; body: string } {
  const gb = (bytes / 1e9).toFixed(1);
  if (english) {
    const what = folders === 0 ? "Right now there is nothing to move."
      : `At the next round, in about half an hour, ${folders === 1 ? "1 folder goes" : `${folders} folders go`} to the Trash (up to ${gb} GB; Topics never empties the Trash).`;
    return {
      title: "Finished work folders are now cleaned up by themselves",
      body: `Only folders whose work is already saved in full, and that nobody is using. ${what} To switch it off, ask an agent to set worktreeGcMode to list, or create the file ${dir}/disabled`,
    };
  }
  const what = folders === 0 ? "Adesso non c'è niente da spostare."
    : `Al prossimo giro, fra circa mezz'ora, ${folders === 1 ? "1 cartella va" : `${folders} cartelle vanno`} nel Cestino (fino a ${gb.replace(".", ",")} GB; Topics non svuota mai il Cestino).`;
  return {
    title: "Le cartelle dei lavori finiti ora si puliscono da sole",
    body: `Solo quelle con il lavoro già salvato per intero e che nessuno sta usando. ${what} Per spegnerla chiedi a un agente di impostare worktreeGcMode su list, oppure crea il file ${dir}/disabled`,
  };
}

/** True when the person has been told and the way is marked open. */
export async function announceCleanup(paths: readonly string[], d: AnnounceDeps): Promise<boolean> {
  try {
    const sizes = await (d.weigh ?? weighFolders)(paths);
    const bytes = [...sizes.values()].reduce<number>((n, b) => n + (b ?? 0), 0);
    // One cycle for ever: a second call rewrites the same row, it never adds one.
    d.notify({ key: "worktree-cleanup", cycle: "first-round", ...announcementText(paths.length, bytes, d.dir, /^en/i.test(d.language ?? "")) });
    markAnnounced(d.dir, { folders: paths.length, bytes });
    return true;
  } catch (err) {
    console.warn("[worktree-gc] the first round could not be announced, nothing will be removed", err);
    return false;
  }
}
