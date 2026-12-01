import assert from 'node:assert/strict';

import { test } from 'vitest';

import { PcmJitterBuffer } from '@/modules/doubao-voice/audio/jitter-buffer';

const buffer = (duration: number) => ({ duration } as AudioBuffer);

function recorder() {
  const starts: number[] = [];
  return { starts, schedule: (_buffer: AudioBuffer, startTime: number) => starts.push(startTime) };
}

const close = (actual: number | undefined, expected: number) =>
  assert.ok(Math.abs((actual ?? Number.NaN) - expected) < 1e-9, `${actual} != ${expected}`);

test('waits for the low watermark before scheduling audio', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0.1 });
  const { starts, schedule } = recorder();

  jitter.push(buffer(0.04), 1, 10, schedule);
  jitter.push(buffer(0.04), 2, 10, schedule);
  assert.deepEqual(starts, []);
  close(jitter.bufferedDuration, 0.08);

  jitter.push(buffer(0.04), 3, 10, schedule);
  assert.equal(starts.length, 3);
});

test('schedules contiguous chunks once started', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0.1 });
  const { starts, schedule } = recorder();

  jitter.push(buffer(0.06), 1, 10, schedule);
  jitter.push(buffer(0.06), 2, 10, schedule);
  jitter.push(buffer(0.04), 3, 10.01, schedule);

  close(starts[0], 10.02);
  close(starts[1], 10.08);
  close(starts[2], 10.14);
});

test('drops chunks whose sequence does not increase', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0 });
  const { starts, schedule } = recorder();

  assert.equal(jitter.push(buffer(0.02), 1, 10, schedule), true);
  assert.equal(jitter.push(buffer(0.02), 1, 10, schedule), false);
  assert.equal(jitter.push(buffer(0.02), 3, 10, schedule), true);
  assert.equal(jitter.push(buffer(0.02), 2, 10, schedule), false);
  assert.equal(starts.length, 2);
  assert.equal(jitter.droppedCount, 2);
});

test('clear keeps the sequence so late duplicates of an interrupted reply stay dropped', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0 });
  const { schedule } = recorder();
  jitter.push(buffer(0.02), 5, 10, schedule);

  jitter.clear();
  assert.equal(jitter.push(buffer(0.02), 5, 10, schedule), false);

  jitter.reset();
  assert.equal(jitter.push(buffer(0.02), 1, 10, schedule), true);
});

test('re-buffers to the low watermark after an underrun', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0.1 });
  const { starts, schedule } = recorder();
  jitter.push(buffer(0.1), 1, 10, schedule);
  assert.equal(starts.length, 1);

  // The 100ms chunk ended at 10.12; at 10.5 the schedule has run dry.
  jitter.push(buffer(0.04), 2, 10.5, schedule);
  assert.equal(starts.length, 1, 'a lone chunk after a stall waits for the runway');
  jitter.push(buffer(0.06), 3, 10.51, schedule);
  assert.equal(starts.length, 3);
  close(starts[1], 10.53);
});

test('keeps audio beyond the high watermark queued until pumped', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0, maxScheduleAheadSeconds: 1 });
  const { starts, schedule } = recorder();
  for (let sequence = 1; sequence <= 10; sequence += 1) {
    jitter.push(buffer(0.5), sequence, 10, schedule);
  }
  // 10.02, 10.52 start within 1s of now; the rest stay queued.
  assert.equal(starts.length, 2);
  close(jitter.bufferedDuration, 4);

  // At 10.6 the window reaches 11.6, so the chunks at 11.02 and 11.52 go out.
  jitter.pump(10.6, schedule);
  assert.equal(starts.length, 4);
  close(starts[2], 11.02);
  close(starts[3], 11.52);
  close(jitter.bufferedDuration, 3);
});

test('flush starts a reply shorter than the low watermark', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0.1 });
  const { starts, schedule } = recorder();
  jitter.push(buffer(0.04), 1, 10, schedule);
  assert.equal(starts.length, 0);

  jitter.flush(10, schedule);
  assert.equal(starts.length, 1);
});

test('accepts chunks without a sequence and ignores empty chunks', () => {
  const jitter = new PcmJitterBuffer({ initialBufferSeconds: 0 });
  const { starts, schedule } = recorder();
  assert.equal(jitter.push(buffer(0.02), undefined, 10, schedule), true);
  assert.equal(jitter.push(buffer(0.02), undefined, 10, schedule), true);
  assert.equal(jitter.push(buffer(0), undefined, 10, schedule), true);
  assert.equal(starts.length, 2);
});
