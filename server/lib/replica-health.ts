/**
 * Health of a Litestream file replica, judged from the files it leaves on disk
 * and from its service log.
 *
 * The failure this exists for: a replica can look alive for days while its
 * continuous copy is dead. Litestream keeps the replica position in memory, so
 * a generation it can no longer read goes unnoticed until the service
 * restarts. From the first restart on, every sync cycle recomputes that
 * position by reading the generation's own WAL segments, fails, and writes
 * nothing. Snapshots keep being written on their own interval, so the folder
 * still grows and the service still looks up: what is lost is the copy every
 * few seconds, and a restore then loses hours instead of seconds.
 *
 * Measured on 2026-11-29 with the real binary (v0.3.14), on throwaway
 * databases, one condition per run. Each cause leaves its OWN message, which
 * is why `classifyPositionError` is worth more than any guess:
 *  - the generation holds encrypted segments while the service decrypts
 *    nothing (its encryption block lost, or it loads another config):
 *    `cannot determine replica position: lz4: bad magic number`, zero new
 *    segments, snapshots still written;
 *  - the service decrypts with a key the generation was not written to (a
 *    rotated identity): `... position: no identity matched any of the
 *    recipients`, same shape;
 *  - a segment emptied or cut short: `... position: EOF`;
 *  - identities that expand to nothing: the service does not start at all
 *    (`failed to run: no secret keys found`), so nothing loops;
 *  - a damaged SNAPSHOT: no error at all, the position is read from the WAL
 *    folder only.
 * So nothing but the service's own writer may write inside a generation, and
 * the key and the encryption settings have to stay the ones the generation in
 * progress was opened with.
 *
 * This module is pure: the caller reads the directory and passes what it found.
 */

/** Frame magic of the compression Litestream wraps every segment and snapshot in. */
export const FRAME_MAGIC = [0x04, 0x22, 0x4d, 0x18] as const;
/** The older frame magic of the same format, accepted too. */
export const LEGACY_FRAME_MAGIC = [0x02, 0x21, 0x4c, 0x18] as const;
/** Head of an encrypted file, when the replica is configured to encrypt: the format writes its name in the clear. */
export const ENCRYPTED_HEAD = "age-encryption.org";

/** How a stored file presents itself. A healthy generation holds exactly ONE of these. */
export type StoredFormat = "compressed" | "encrypted" | "empty" | "foreign";

/** One file found under a generation, with the head needed to recognise its format. */
export interface ReplicaFile {
  /** Path as the caller wants it reported. */
  path: string;
  bytes: number;
  modifiedMs: number;
  /** First bytes of the file; about thirty are enough to tell the formats apart. */
  head: readonly number[];
}

export interface ReplicaGeneration {
  id: string;
  /** Files under the generation's `wal/` folder. */
  wal: ReplicaFile[];
  /** Files under the generation's `snapshots/` folder. */
  snapshots: ReplicaFile[];
}

export interface ReplicaReading {
  generations: ReplicaGeneration[];
  /** When the live database last changed, or null when it was not looked at. */
  databaseModifiedMs: number | null;
  /** Error lines read from the service log inside the window asked for. */
  serviceErrorLines: readonly string[];
  nowMs: number;
}

export interface ReplicaLimits {
  /** How far the newest segment may trail a database write before the copy counts as dead. */
  maxWalLagMs: number;
}

export const DEFAULT_REPLICA_LIMITS: ReplicaLimits = { maxWalLagMs: 60_000 };

/** What a position failure in the service log actually means, and what to go and look at. */
export type PositionFailure = "not-decrypting" | "wrong-key" | "damaged-segment" | "unknown";

export interface PositionDiagnosis {
  failure: PositionFailure;
  /** What is wrong, in the words of what has to be fixed. */
  cause: string;
}

export interface ReplicaVerdict {
  healthy: boolean;
  /** The generation in use: the one holding the newest file. Null when the replica is empty. */
  generation: string | null;
  /** Age of the newest WAL segment of that generation, null when it has none. */
  walAgeMs: number | null;
  /** Age of its newest snapshot, null when it has none. */
  snapshotAgeMs: number | null;
  /** Formats found inside the generation in use. More than one means something wrote in with other settings. */
  formats: StoredFormat[];
  /** What the service log says the cause is, when it says anything. */
  diagnosis: PositionDiagnosis | null;
  /** One line per finding, in the words of what is lost. */
  reasons: string[];
}

const POSITION_SIGNATURES: ReadonlyArray<{ marker: string; failure: PositionFailure; cause: string }> = [
  {
    marker: "bad magic number",
    failure: "not-decrypting",
    cause: "the generation in progress holds encrypted segments and the service is not decrypting them: the encryption block is missing from the config it actually loads, or it loads a different config than the one that opened that generation",
  },
  {
    marker: "no identity matched any of the recipients",
    failure: "wrong-key",
    cause: "the service decrypts with a key the generation in progress was not written to: the identity was rotated or regenerated while that generation was open",
  },
  {
    marker: "EOF",
    failure: "damaged-segment",
    cause: "a segment of the generation in progress is empty or cut short, so the position cannot be read past it",
  },
];

/**
 * Reads one position failure out of a service log line and says what caused it.
 * The message is the only thing that tells these apart: the visible symptom is
 * the same in every case (no new segment, snapshots still arriving).
 */
export function classifyPositionError(line: string): PositionDiagnosis | null {
  if (!line.includes("cannot determine replica position")) return null;
  const hit = POSITION_SIGNATURES.find((signature) => line.includes(signature.marker));
  return hit ? { failure: hit.failure, cause: hit.cause } : { failure: "unknown", cause: "the position of the replica cannot be read, for a reason this message does not cover" };
}

function hasMagic(head: readonly number[], magic: readonly number[]): boolean {
  return magic.every((byte, index) => head[index] === byte);
}

/** How a stored file presents itself, from its head alone. */
export function storedFormat(file: ReplicaFile): StoredFormat {
  if (file.bytes === 0) return "empty";
  if (hasMagic(file.head, FRAME_MAGIC) || hasMagic(file.head, LEGACY_FRAME_MAGIC)) return "compressed";
  const text = String.fromCharCode(...file.head.slice(0, ENCRYPTED_HEAD.length));
  if (text === ENCRYPTED_HEAD) return "encrypted";
  return "foreign";
}

function newest(files: readonly ReplicaFile[]): ReplicaFile | null {
  return files.reduce<ReplicaFile | null>((best, file) => (best === null || file.modifiedMs > best.modifiedMs ? file : best), null);
}

/** The generation in use: the one holding the newest file of all. Litestream writes into one at a time. */
export function generationInUse(generations: readonly ReplicaGeneration[]): ReplicaGeneration | null {
  let best: { generation: ReplicaGeneration; modifiedMs: number } | null = null;
  for (const generation of generations) {
    const latest = newest([...generation.wal, ...generation.snapshots]);
    if (latest === null) continue;
    if (best === null || latest.modifiedMs > best.modifiedMs) best = { generation, modifiedMs: latest.modifiedMs };
  }
  return best?.generation ?? null;
}

/**
 * What the replica is worth right now. Healthy means all of these hold: one
 * single format inside the generation in use (whether the replica encrypts or
 * not, it does so for every file of a generation), a segment no older than the
 * last database write by more than the limit, and no position failure in the
 * service log.
 */
export function judgeReplica(reading: ReplicaReading, limits: ReplicaLimits = DEFAULT_REPLICA_LIMITS): ReplicaVerdict {
  const diagnosis = reading.serviceErrorLines.map(classifyPositionError).find((found): found is PositionDiagnosis => found !== null) ?? null;
  const generation = generationInUse(reading.generations);
  if (generation === null) {
    return { healthy: false, generation: null, walAgeMs: null, snapshotAgeMs: null, formats: [], diagnosis, reasons: ["the replica holds no generation: nothing has ever been copied"] };
  }

  const reasons: string[] = [];
  const stored = [...generation.wal, ...generation.snapshots];
  const formats = [...new Set(stored.map(storedFormat))].sort();

  const broken = generation.wal.filter((file) => { const format = storedFormat(file); return format === "empty" || format === "foreign"; });
  if (broken.length > 0) {
    reasons.push(`${broken.length} file(s) in the generation in progress are empty or of no known format, which stops the copy at the next restart of the service: ${broken.map((file) => file.path).join(", ")}`);
  }
  if (formats.length > 1) {
    reasons.push(`the generation in progress mixes ${formats.join(" and ")} files: something wrote into it with other settings than the ones that opened it, and whatever cannot be read back stops the copy`);
  }

  const latestWal = newest(generation.wal);
  const latestSnapshot = newest(generation.snapshots);
  if (latestWal === null) {
    reasons.push("the generation in progress holds no WAL segment: only snapshots, so a restore loses everything written since the last one");
  } else if (reading.databaseModifiedMs !== null && reading.databaseModifiedMs - latestWal.modifiedMs > limits.maxWalLagMs) {
    const lag = Math.round((reading.databaseModifiedMs - latestWal.modifiedMs) / 1000);
    reasons.push(`the database changed ${lag}s after the newest segment: the copy every few seconds is dead and only the snapshots are left`);
  }

  if (diagnosis !== null) reasons.push(`the service log says the position cannot be read: ${diagnosis.cause}`);
  else if (reading.serviceErrorLines.length > 0) reasons.push(`${reading.serviceErrorLines.length} error line(s) in the service log inside the window looked at`);

  return {
    healthy: reasons.length === 0,
    generation: generation.id,
    walAgeMs: latestWal === null ? null : reading.nowMs - latestWal.modifiedMs,
    snapshotAgeMs: latestSnapshot === null ? null : reading.nowMs - latestSnapshot.modifiedMs,
    formats,
    diagnosis,
    reasons,
  };
}
