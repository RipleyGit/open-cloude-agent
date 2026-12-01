import { useCallback, useRef } from 'react';

import { PcmJitterBuffer } from '@/modules/doubao-voice/audio/jitter-buffer';

function decodeBase64Pcm(audio: string): Int16Array {
  const binary = atob(audio);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new Int16Array(bytes.buffer);
}

/** Schedules 24kHz PCM responses on Web Audio with a small jitter buffer. */
export function useDoubaoVoicePlayback() {
  const contextRef = useRef<AudioContext | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const jitterBufferRef = useRef(new PcmJitterBuffer(0.1));

  const start = useCallback(async () => {
    if (!contextRef.current) {
      contextRef.current = new AudioContext({ latencyHint: 'interactive' });
    }
    if (contextRef.current.state === 'suspended') {
      await contextRef.current.resume();
    }
  }, []);

  const clear = useCallback(() => {
    for (const source of sourcesRef.current) {
      try {
        source.stop();
      } catch {
        // A source that already finished is safe to discard.
      }
      source.disconnect();
    }
    sourcesRef.current.clear();
    jitterBufferRef.current.reset();
  }, []);

  const enqueue = useCallback((audio: string) => {
    const context = contextRef.current;
    if (!context || !audio) return;

    const samples = decodeBase64Pcm(audio);
    const buffer = context.createBuffer(1, samples.length, 24000);
    const channel = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index += 1) {
      channel[index] = (samples[index] ?? 0) / 0x8000;
    }

    jitterBufferRef.current.schedule(context, buffer, (scheduledBuffer, startTime) => {
      const source = context.createBufferSource();
      source.buffer = scheduledBuffer;
      source.connect(context.destination);
      sourcesRef.current.add(source);
      source.onended = () => {
        sourcesRef.current.delete(source);
        source.disconnect();
      };
      source.start(startTime);
    });
  }, []);

  const stop = useCallback(() => {
    clear();
    void contextRef.current?.close();
    contextRef.current = null;
  }, [clear]);

  return { clear, enqueue, start, stop };
}
