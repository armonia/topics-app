/**
 * The microphone's gesture, transition by transition.
 *
 * @covers CHAT-VOICE-HOLD-01
 */
import { describe, expect, test } from 'bun:test';
import {
  CANCEL_DISTANCE, HOLD_MS, IDLE_GESTURE, MIN_SPOKEN_MS, slidAway, voiceGestureReducer,
  type VoiceGesture, type VoiceGestureEffect, type VoiceGestureEvent,
} from './voiceGesture';

function run(...events: VoiceGestureEvent[]) {
  let gesture: VoiceGesture = IDLE_GESTURE;
  const effects: VoiceGestureEffect[] = [];
  for (const event of events) {
    const next = voiceGestureReducer(gesture, event);
    gesture = next.gesture;
    if (next.effect) effects.push(next.effect);
  }
  return { gesture, effects };
}

const down: VoiceGestureEvent = { type: 'down', pointerId: 1, x: 300, y: 700, at: 0 };
const ready = (at = 100): VoiceGestureEvent => ({ type: 'ready', at });
const up = (at: number): VoiceGestureEvent => ({ type: 'up', pointerId: 1, at });
const move = (x: number, y = 700): VoiceGestureEvent => ({ type: 'move', pointerId: 1, x, y });
const click = (keyboard = false): VoiceGestureEvent => ({ type: 'click', keyboard });
const LONG = HOLD_MS + MIN_SPOKEN_MS + 500;

describe('hold', () => {
  test('holding and letting go sends', () => {
    expect(run(down, ready(), up(LONG))).toEqual({ gesture: IDLE_GESTURE, effects: ['start', 'send'] });
  });
  test('the finger up before the microphone is open sends nothing', () => {
    expect(run(down, up(LONG)).effects).toEqual(['start', 'notReady']);
  });
  test('held but with barely any sound asks to hold while speaking', () => {
    expect(run(down, ready(HOLD_MS), up(HOLD_MS + MIN_SPOKEN_MS - 1)).effects).toEqual(['start', 'tooShort']);
  });
  test('another finger neither restarts nor releases it', () => {
    const { gesture, effects } = run(down, { ...down, pointerId: 2 }, { type: 'up', pointerId: 2, at: LONG }, { type: 'abort', pointerId: 2 });
    expect(gesture.phase).toBe('pressed');
    expect(effects).toEqual(['start']);
  });
});

describe('sliding away', () => {
  test('past the distance it shows, and letting go throws the note away', () => {
    const away = move(300 - CANCEL_DISTANCE - 1);
    expect(slidAway(run(down, ready(), away).gesture)).toBe(true);
    expect(run(down, ready(), away, up(LONG)).effects).toEqual(['start', 'discard']);
  });
  test('any direction counts, and a quick flick does not latch', () => {
    expect(run(down, move(300, 700 - CANCEL_DISTANCE - 1), up(50)).effects).toEqual(['start', 'discard']);
  });
  test('coming back before letting go still sends', () => {
    expect(run(down, ready(), move(100), move(290), up(LONG)).effects).toEqual(['start', 'send']);
  });
});

describe('taken by the system', () => {
  test('pointercancel or the background while held sends nothing', () => {
    expect(run(down, ready(), { type: 'abort', pointerId: 1 }).effects).toEqual(['start', 'interrupted']);
    expect(run(down, ready(), { type: 'abort' }).effects).toEqual(['start', 'interrupted']);
  });
  test('cancelled by the permission prompt: nothing recorded, try again', () => {
    expect(run(down, { type: 'abort', pointerId: 1 })).toEqual({ gesture: IDLE_GESTURE, effects: ['start', 'notReady'] });
  });
  test('hands free, leaving the screen interrupts but a pointercancel does not', () => {
    expect(run(down, ready(), up(80), { type: 'abort', pointerId: 1 }).gesture.phase).toBe('latched');
    expect(run(down, ready(), up(80), { type: 'abort' }).effects).toEqual(['start', 'interrupted']);
  });
});

describe('tap, hands free', () => {
  test('a short press keeps recording', () => {
    expect(run(down, up(80))).toEqual({ gesture: { phase: 'latched', ready: false, stopArmed: false }, effects: ['start'] });
  });
  test('the click that trails the tap does not stop it', () => {
    expect(run(down, ready(), up(80), click()).effects).toEqual(['start']);
  });
  test('a press on Stop and its click send', () => {
    expect(run(down, ready(), up(80), down, click()).effects).toEqual(['start', 'send']);
  });
  test('Stop before the microphone is open closes it and sends nothing', () => {
    expect(run(down, up(80), down, click()).effects).toEqual(['start', 'discard']);
  });
  test('the microphone opening after the tap makes Stop send', () => {
    expect(run(down, up(80), ready(), down, click()).effects).toEqual(['start', 'send']);
  });
  test('Cancel discards', () => {
    expect(run(down, ready(), up(80), { type: 'cancel' }).effects).toEqual(['start', 'discard']);
  });
  test('a recording ended elsewhere, or a microphone that never opened, resets', () => {
    expect(run(down, up(80), { type: 'ended' })).toEqual({ gesture: IDLE_GESTURE, effects: ['start'] });
  });
});

describe('keyboard', () => {
  test('Enter or Space act like the tap: once to start, once to send', () => {
    expect(run(click(true), ready(), click(true)).effects).toEqual(['start', 'send']);
  });
  test('a stray pointer click starts nothing', () => {
    expect(run(click()).effects).toEqual([]);
  });
});
