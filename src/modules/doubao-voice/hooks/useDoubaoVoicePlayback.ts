import { useCallback, useRef } from 'react';

import { PcmJitterBuffer } from '@/modules/doubao-voice/audio/jitter-buffer';
import { decodePcm16Base64 } from '@/modules/doubao-voice/audio/pcm-codec';

const OUTPUT_SAMPLE_RATE = 24000;

/**
 * Builds the callback the jitter buffer uses to play a chunk. Each source
 * pumps the queue when it ends, which is what keeps audio beyond the high
 * watermark flowing.
 */
function createSourceScheduler(
  context: AudioContext,
  sources: Set<AudioBufferSourceNode>,
  jitterBuffer: PcmJitterBuffer,
) {
  const scheduleSource = (buffer: AudioBuffer, startTime: number) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      source.disconnect();
      jitterBuffer.pump(context.currentTime, scheduleSource);
    };
    source.start(startTime);
  };
  return scheduleSource;
}

/** Schedules 24kHz PCM responses on Web Audio through the jitter buffer. */
export function useDoubaoVoicePlayback() {
  const contextRef = useRef<AudioContext | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const jitterBufferRef = useRef(new PcmJitterBuffer({ initialBufferSeconds: 0.1, maxScheduleAheadSeconds: 2 }));

  const start = useCallback(async () => {
    if (!contextRef.current) {
      contextRef.current = new AudioContext({ latencyHint: 'interactive' });
    }
    if (contextRef.current.state === 'suspended') {
      await contextRef.current.resume();
    }
  }, []);

  const stopSources = useCallback(() => {
    for (const source of sourcesRef.current) {
      // Detach first so stopping does not pump the queue we are discarding.
      source.onended = null;
      try {
        source.stop();
      } catch {
        // A source that already finished is safe to discard.
      }
      source.disconnect();
    }
    sourcesRef.current.clear();
  }, []);

  /** Stops current audio for an interrupt; late duplicates of it stay dropped. */
  const clear = useCallback(() => {
    stopSources();
    jitterBufferRef.current.clear();
  }, [stopSources]);

  /** Stops audio and forgets sequence state, for a new upstream session. */
  const reset = useCallback(() => {
    stopSources();
    jitterBufferRef.current.reset();
  }, [stopSources]);

  const enqueue = useCallback((audio: string, sequence?: number) => {
    const context = contextRef.current;
    if (!context) return;
    const samples = decodePcm16Base64(audio);
    if (!samples) return;

    const buffer = context.createBuffer(1, samples.length, OUTPUT_SAMPLE_RATE);
    buffer.getChannelData(0).set(samples);
    const jitterBuffer = jitterBufferRef.current;
    jitterBuffer.push(buffer, sequence, context.currentTime, createSourceScheduler(context, sourcesRef.current, jitterBuffer));
  }, []);

  /** Plays whatever is queued when the response's audio is complete. */
  const flush = useCallback(() => {
    const context = contextRef.current;
    if (!context) return;
    const jitterBuffer = jitterBufferRef.current;
    jitterBuffer.flush(context.currentTime, createSourceScheduler(context, sourcesRef.current, jitterBuffer));
  }, []);

  const stop = useCallback(() => {
    reset();
    void contextRef.current?.close();
    contextRef.current = null;
  }, [reset]);

  return { clear, enqueue, flush, reset, start, stop };
}
