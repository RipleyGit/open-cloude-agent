import assert from 'node:assert/strict';

import { test } from 'vitest';

import { decodePcm16Base64, downsample, encodePcm16 } from '@/modules/doubao-voice/audio/pcm-codec';

test('a 20ms frame at 48kHz and 44.1kHz becomes 320 samples, 640 bytes, at 16kHz', () => {
  for (const rate of [48000, 44100]) {
    const frame = new Float32Array(Math.round(rate * 0.02));
    const output = downsample(frame, rate);
    assert.equal(output.length, 320, `${rate}Hz`);
    assert.equal(atob(encodePcm16(output)).length, 640, `${rate}Hz`);
  }
});

test('downsampling averages each output bucket', () => {
  const input = Float32Array.from([0, 0.3, 0.6, 0.9, 0.9, 0.9]);
  const output = downsample(input, 48000);
  assert.equal(output.length, 2);
  assert.ok(Math.abs((output[0] ?? 0) - 0.3) < 1e-6);
  assert.ok(Math.abs((output[1] ?? 0) - 0.9) < 1e-6);
});

test('downsampling at the target rate returns the input', () => {
  const input = Float32Array.from([0.1, 0.2]);
  assert.equal(downsample(input, 16000), input);
});

test('encodes boundary samples as clamped little-endian int16', () => {
  const encoded = encodePcm16(Float32Array.from([-1, 1, 0, -2, 2]));
  const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  assert.deepEqual(
    [0, 1, 2, 3, 4].map((index) => view.getInt16(index * 2, true)),
    [-32768, 32767, 0, -32768, 32767],
  );
});

test('decoding round-trips encoded samples', () => {
  const input = [-1, -0.5, 0, 0.5, 1];
  const decoded = decodePcm16Base64(encodePcm16(Float32Array.from(input)));
  assert.ok(decoded);
  // Positive samples scale by 0x7fff on the way in and 0x8000 on the way out,
  // so they come back within one quantization step.
  input.forEach((sample, index) => assert.ok(Math.abs((decoded[index] ?? 0) - sample) < 1 / 0x7fff));
});

test('decoding rejects empty and malformed input and ignores a trailing odd byte', () => {
  assert.equal(decodePcm16Base64(''), null);
  assert.equal(decodePcm16Base64('not base64!!'), null);
  assert.equal(decodePcm16Base64(btoa('\x01')), null);

  const decoded = decodePcm16Base64(btoa('\x00\x40\x7f'));
  assert.deepEqual(decoded ? Array.from(decoded) : null, [0.5]);
});
