import assert from 'node:assert/strict';

import { test } from 'vitest';

import { createBargeInDetector } from '@/modules/doubao-voice/audio/barge-in-detector';

test('interrupts after the level stays above the threshold for the minimum duration', () => {
  const detector = createBargeInDetector({ threshold: 0.035, minDurationMs: 120 });
  const results = Array.from({ length: 6 }, () => detector.update(0.05, 20, true));
  assert.deepEqual(results, [false, false, false, false, false, true]);
});

test('a quiet frame resets the streak', () => {
  const detector = createBargeInDetector({ threshold: 0.035, minDurationMs: 60 });
  assert.equal(detector.update(0.05, 40, true), false);
  assert.equal(detector.update(0.01, 20, true), false);
  assert.equal(detector.update(0.05, 40, true), false);
  assert.equal(detector.update(0.05, 20, true), true);
});

test('never interrupts while the assistant is not speaking', () => {
  const detector = createBargeInDetector({ minDurationMs: 20 });
  assert.equal(detector.update(0.9, 1000, false), false);
  // The streak built while silent does not carry over.
  assert.equal(detector.update(0.9, 10, true), false);
});

test('one utterance interrupts once, then needs a new full streak', () => {
  const detector = createBargeInDetector({ minDurationMs: 40 });
  assert.equal(detector.update(0.5, 40, true), true);
  assert.equal(detector.update(0.5, 20, true), false);
  assert.equal(detector.update(0.5, 20, true), true);
});
