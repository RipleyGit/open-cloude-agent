import assert from 'node:assert/strict';

import { test } from 'vitest';

import { PcmJitterBuffer } from '@/modules/doubao-voice/audio/jitter-buffer';

const context = {
  currentTime: 10,
} as AudioContext;

const buffer = (duration: number) => ({ duration } as AudioBuffer);

test('waits for the initial runway before scheduling audio', () => {
  const jitter = new PcmJitterBuffer(0.1);
  const scheduled: number[] = [];

  jitter.schedule(context, buffer(0.04), (_buffer, startTime) => scheduled.push(startTime));
  jitter.schedule(context, buffer(0.04), (_buffer, startTime) => scheduled.push(startTime));

  assert.deepEqual(scheduled, []);
  assert.equal(jitter.bufferedDuration, 0.08);
});

test('schedules contiguous chunks after the initial runway', () => {
  const jitter = new PcmJitterBuffer(0.1);
  const scheduled: Array<{ start: number; duration: number }> = [];

  jitter.schedule(context, buffer(0.06), (_buffer, startTime) => scheduled.push({ start: startTime, duration: 0.06 }));
  jitter.schedule(context, buffer(0.06), (_buffer, startTime) => scheduled.push({ start: startTime, duration: 0.06 }));
  jitter.schedule(context, buffer(0.04), (_buffer, startTime) => scheduled.push({ start: startTime, duration: 0.04 }));

  assert.equal(scheduled.length, 3);
  assert.equal(scheduled[1]?.start, (scheduled[0]?.start ?? 0) + 0.06);
  assert.equal(scheduled[2]?.start, (scheduled[1]?.start ?? 0) + 0.06);
});

test('reset discards buffered timing state', () => {
  const jitter = new PcmJitterBuffer(0.1);
  jitter.schedule(context, buffer(0.12), () => {});
  jitter.reset();

  assert.equal(jitter.bufferedDuration, 0);
  assert.equal(jitter.shouldStart(), false);
});
