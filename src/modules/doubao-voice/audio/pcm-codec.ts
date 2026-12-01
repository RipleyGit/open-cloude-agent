/**
 * PCM conversions between Web Audio Float32 samples and Doubao's Base64
 * 16-bit little-endian mono PCM. Used by the capture hook (downsample,
 * encode) and the playback hook (decode).
 */

/** Averages input samples into `outputRate` buckets; returns the input unchanged when the rates match. */
export function downsample(input: Float32Array, inputRate: number, outputRate = 16000): Float32Array {
  if (inputRate === outputRate) return input;
  const outputLength = Math.max(1, Math.round(input.length * outputRate / inputRate));
  const output = new Float32Array(outputLength);
  const ratio = inputRate / outputRate;
  for (let outputIndex = 0; outputIndex < outputLength; outputIndex += 1) {
    const start = Math.floor(outputIndex * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((outputIndex + 1) * ratio)));
    let sum = 0;
    for (let inputIndex = start; inputIndex < end; inputIndex += 1) {
      sum += input[inputIndex] ?? 0;
    }
    output[outputIndex] = sum / (end - start);
  }
  return output;
}

/** Clamps samples to [-1, 1] and encodes them as Base64 s16le PCM. */
export function encodePcm16(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < samples.length; index += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[index] ?? 0));
    view.setInt16(index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }

  let binary = '';
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, Math.min(index + step, bytes.length)));
  }
  return btoa(binary);
}

/**
 * Decodes Base64 s16le PCM to Float32 samples. Returns null for empty or
 * malformed input so one bad chunk is skipped instead of breaking playback.
 * A trailing odd byte (half a sample) is ignored.
 */
export function decodePcm16Base64(audio: string): Float32Array | null {
  if (!audio) return null;
  let binary: string;
  try {
    binary = atob(audio);
  } catch {
    return null;
  }
  const sampleCount = Math.floor(binary.length / 2);
  if (sampleCount === 0) return null;

  const samples = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    const low = binary.charCodeAt(index * 2);
    const high = binary.charCodeAt(index * 2 + 1);
    const value = (high << 8) | low;
    // Sign-extend the 16-bit value.
    samples[index] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return samples;
}
