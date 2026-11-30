/**
 * The judgement of a replica's health, on the five conditions measured against
 * the real binary on 2026-11-29 (see the module's own header). The point of
 * these cases: a replica that encrypts is NOT broken for encrypting, and a
 * service that is still writing snapshots is NOT alive for writing them.
 *
 * @covers MACHINE-08
 */
import { describe, expect, test } from "bun:test";
import {
  classifyPositionError,
  ENCRYPTED_HEAD,
  FRAME_MAGIC,
  judgeReplica,
  storedFormat,
  type ReplicaFile,
  type ReplicaReading,
} from "./replica-health";

const NOW = 1_700_000_000_000;

function bytes(text: string): number[] {
  return [...text].map((character) => character.charCodeAt(0));
}

function file(head: number[], over: Partial<ReplicaFile> = {}): ReplicaFile {
  return { path: over.path ?? "wal/00000000_00000000.wal.lz4", bytes: over.bytes ?? 8240, modifiedMs: over.modifiedMs ?? NOW - 2_000, head };
}

const compressed = (over: Partial<ReplicaFile> = {}) => file([...FRAME_MAGIC], over);
const encrypted = (over: Partial<ReplicaFile> = {}) => file(bytes(`${ENCRYPTED_HEAD}/v1`), over);

function reading(over: Partial<ReplicaReading> = {}): ReplicaReading {
  return {
    generations: over.generations ?? [{ id: "g1", wal: [compressed()], snapshots: [compressed({ path: "snapshots/00000000.snapshot.lz4" })] }],
    databaseModifiedMs: over.databaseModifiedMs ?? NOW - 1_000,
    serviceErrorLines: over.serviceErrorLines ?? [],
    nowMs: over.nowMs ?? NOW,
  };
}

describe("the format of a stored file", () => {
  test("a compressed frame, an encrypted file and an emptied one are told apart", () => {
    expect(storedFormat(compressed())).toBe("compressed");
    expect(storedFormat(encrypted())).toBe("encrypted");
    expect(storedFormat(file([...FRAME_MAGIC], { bytes: 0 }))).toBe("empty");
    expect(storedFormat(file(bytes("not a thing")))).toBe("foreign");
  });
});

describe("what the service log says", () => {
  test("the bad magic number means the service is not decrypting an encrypted generation", () => {
    const line = 'level=ERROR msg="monitor error" error="cannot determine replica position: lz4: bad magic number"';
    expect(classifyPositionError(line)?.failure).toBe("not-decrypting");
  });

  test("an unmatched identity means the key was rotated under an open generation", () => {
    const line = 'level=ERROR msg="monitor error" error="cannot determine replica position: no identity matched any of the recipients"';
    expect(classifyPositionError(line)?.failure).toBe("wrong-key");
  });

  test("EOF means a segment is empty or cut short", () => {
    expect(classifyPositionError('error="cannot determine replica position: EOF"')?.failure).toBe("damaged-segment");
  });

  test("a line about anything else is not a position failure", () => {
    expect(classifyPositionError('level=INFO msg="wal segment written"')).toBeNull();
  });
});

describe("the verdict", () => {
  test("a replica that encrypts every file of its generation is healthy", () => {
    const verdict = judgeReplica(reading({ generations: [{ id: "g1", wal: [encrypted()], snapshots: [encrypted({ path: "snapshots/00000000.snapshot.lz4" })] }] }));
    expect(verdict.healthy).toBe(true);
    expect(verdict.formats).toEqual(["encrypted"]);
  });

  test("the card's failure: encrypted segments, snapshots written in the clear afterwards, no new segment", () => {
    const verdict = judgeReplica(
      reading({
        generations: [{ id: "g1", wal: [encrypted({ modifiedMs: NOW - 6 * 3_600_000 })], snapshots: [compressed({ path: "snapshots/00000001.snapshot.lz4", modifiedMs: NOW - 60_000 })] }],
        serviceErrorLines: ['error="cannot determine replica position: lz4: bad magic number"'],
      }),
    );
    expect(verdict.healthy).toBe(false);
    expect(verdict.diagnosis?.failure).toBe("not-decrypting");
    expect(verdict.reasons.some((line) => line.includes("mixes"))).toBe(true);
    expect(verdict.reasons.some((line) => line.includes("copy every few seconds is dead"))).toBe(true);
  });

  test("snapshots still arriving do not make a dead copy look alive", () => {
    const verdict = judgeReplica(
      reading({
        generations: [{ id: "g1", wal: [compressed({ modifiedMs: NOW - 4 * 3_600_000 })], snapshots: [compressed({ path: "snapshots/00000001.snapshot.lz4", modifiedMs: NOW - 10_000 })] }],
      }),
    );
    expect(verdict.healthy).toBe(false);
    expect(verdict.snapshotAgeMs).toBe(10_000);
    expect(verdict.reasons.some((line) => line.includes("copy every few seconds is dead"))).toBe(true);
  });

  test("an emptied segment is named as the file to remove", () => {
    const verdict = judgeReplica(reading({ generations: [{ id: "g1", wal: [compressed(), compressed({ path: "wal/00000000_00004080.wal.lz4", bytes: 0 })], snapshots: [compressed({ path: "snapshots/00000000.snapshot.lz4" })] }] }));
    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons.some((line) => line.includes("00000000_00004080.wal.lz4"))).toBe(true);
  });

  test("a generation with nothing but snapshots is a restore that loses everything since the last one", () => {
    const verdict = judgeReplica(reading({ generations: [{ id: "g1", wal: [], snapshots: [compressed({ path: "snapshots/00000000.snapshot.lz4" })] }] }));
    expect(verdict.healthy).toBe(false);
    expect(verdict.walAgeMs).toBeNull();
  });

  test("an empty replica is not silently fine", () => {
    const verdict = judgeReplica(reading({ generations: [] }));
    expect(verdict.healthy).toBe(false);
    expect(verdict.generation).toBeNull();
  });

  test("the generation in use is the one holding the newest file, not the first listed", () => {
    const old = { id: "old", wal: [compressed({ modifiedMs: NOW - 7 * 86_400_000 })], snapshots: [] };
    const current = { id: "current", wal: [compressed({ modifiedMs: NOW - 2_000 })], snapshots: [] };
    expect(judgeReplica(reading({ generations: [old, current] })).generation).toBe("current");
  });
});
