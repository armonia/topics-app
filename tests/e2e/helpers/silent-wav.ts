/** A wav of silence: something to play that makes no sound. */
export function silentWav(seconds: number): Buffer {
  const rate = 8_000;
  const size = rate * seconds;
  const head = Buffer.alloc(44);
  head.write("RIFF", 0); head.writeUInt32LE(36 + size, 4); head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate, 28); head.writeUInt16LE(1, 32); head.writeUInt16LE(8, 34);
  head.write("data", 36); head.writeUInt32LE(size, 40);
  // 8-bit samples are unsigned: their silence is the middle.
  return Buffer.concat([head, Buffer.alloc(size, 128)]);
}
