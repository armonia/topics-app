/** The file of a project changed last, as `GET /api/files/flat?latest=1` answers it. */
export interface LatestFile {
  /** Relative to the project's folder. */
  path: string;
  /** Modification time, epoch ms. */
  at: number;
}
