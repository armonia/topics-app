/**
 * A FILE OF THE PERSON'S OWN AS A NOTICE SOUND: whatever audio the browser can
 * read becomes the one shape the server keeps (16-bit mono WAV, 5 seconds at
 * most), as loud as the generated ones. Reading it never plays it.
 */
import { NOTICE_SAMPLE_RATE, OWN_SOUND_MAX_S, OWN_SOUND_NAME_MAX, WAV_HEADER_BYTES } from '../../../../shared/notice-routing';
import { level } from './noticeSoundSynth';

/** Room for five seconds of uncompressed audio; a song decoded whole would fill the memory. */
export const OWN_FILE_MAX_BYTES = 4 * 1024 * 1024;
/** Encoders pad the end of a file: five seconds exported as MP3 last a little more. */
const PADDING_S = 0.1;

export type OwnSoundProblem = 'heavy' | 'long' | 'unreadable' | 'silent';
interface Decoded { duration: number; channels: readonly Float32Array[] }

async function decodeFile(bytes: ArrayBuffer): Promise<Decoded> {
  const audio = await new OfflineAudioContext(1, 1, NOTICE_SAMPLE_RATE).decodeAudioData(bytes);
  return { duration: audio.duration, channels: Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i)) };
}

export async function readOwnSound(file: File, decode = decodeFile): Promise<{ name: string; samples: Float32Array } | { problem: OwnSoundProblem }> {
  if (file.size > OWN_FILE_MAX_BYTES) return { problem: 'heavy' };
  let decoded: Decoded;
  try { decoded = await decode(await file.arrayBuffer()); } catch { return { problem: 'unreadable' }; }
  const { duration, channels } = decoded;
  if (duration > OWN_SOUND_MAX_S + PADDING_S) return { problem: 'long' };
  const samples = new Float32Array(Math.min(channels[0]?.length ?? 0, OWN_SOUND_MAX_S * NOTICE_SAMPLE_RATE));
  for (const channel of channels) for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / channels.length;
  if (!samples.some((v) => Math.abs(v) > 0.001)) return { problem: 'silent' };
  const name = file.name.replace(/\.[^.]+$/, '').trim().slice(0, OWN_SOUND_NAME_MAX).trim();
  return { name: name || file.type || 'audio', samples: level(samples) };
}

const text = (view: DataView, at: number, value: string) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));

export function encodeWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(WAV_HEADER_BYTES + samples.length * 2);
  const view = new DataView(bytes.buffer);
  text(view, 0, 'RIFF');
  view.setUint32(4, bytes.length - 8, true);
  text(view, 8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, NOTICE_SAMPLE_RATE, true);
  view.setUint32(28, NOTICE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(view, 36, 'data');
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((v, i) => view.setInt16(WAV_HEADER_BYTES + i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true));
  return bytes;
}

/** What `encodeWav` wrote; null when there is no sound in it. */
export function decodeWav(bytes: ArrayBuffer): Float32Array | null {
  const count = Math.floor((bytes.byteLength - WAV_HEADER_BYTES) / 2);
  if (count <= 0) return null;
  const view = new DataView(bytes);
  return Float32Array.from({ length: count }, (_, i) => view.getInt16(WAV_HEADER_BYTES + i * 2, true) / 32767);
}
