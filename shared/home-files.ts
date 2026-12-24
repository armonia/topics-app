/** One entry of a folder of the home, as the server reads it and the page draws it (HOME-FILE-03, HOME-FILE-06). */
export interface HomeEntry {
  name: string;
  /** `link` is a link that opens nothing here: out of the home folder, or broken. */
  kind: "folder" | "file" | "link" | "other";
  /** -1 while it has not been read yet: the first, rough answer for a large folder. */
  size: number;
  mtime: number;
  /** It was reached through a link. */
  linked?: true;
  /** It may hold keys or passwords: listed, never shown on its own. */
  secret?: true;
  outside?: true;
  /** Only in search results: where it was found. */
  folder?: string;
}

/** A save that was cut in half and could not be finished with certainty: its texts wait for the person. */
export interface HomeAside { id: string; at: number }
