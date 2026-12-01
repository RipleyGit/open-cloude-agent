import { useCallback, useRef, useState } from 'react';

type AudioChunkHandler = (audio: string) => void;
type AudioLevelHandler = (level: number, durationMs: number) => void;

function explainMicrophoneError(error: unknown): string {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    const hostname = window.location.hostname;
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]') {
      return '麦克风需要安全连接。电脑请使用 http://localhost:3001，手机或局域网地址请改用 HTTPS。';
    }
  }

  if (error instanceof DOMException) {
    switch (error.name) {
      case 'NotAllowedError':
      case 'SecurityError':
        return '麦克风权限被浏览器或系统拒绝。请在浏览器网站权限和系统“隐私与安全性 → 麦克风”中允许当前浏览器，然后刷新页面。';
      case 'NotFoundError':
        return '没有检测到可用麦克风，请连接麦克风并检查系统输入设备。';
      case 'NotReadableError':
        return '麦克风被其他程序占用或系统无法读取，请关闭其他录音/会议应用后重试。';
      case 'OverconstrainedError':
        return '当前麦克风不支持请求的音频参数，请检查输入设备或重新插拔麦克风。';
      case 'NotSupportedError':
        return '当前浏览器不支持实时麦克风采集，请使用最新版 Chrome、Safari 或 Edge。';
      default:
        break;
    }
  }

  return error instanceof Error ? error.message : '麦克风访问失败，请检查浏览器和系统权限。';
}

function encodePcm16(samples: Float32Array): string {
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

function downsample(input: Float32Array, inputRate: number, outputRate = 16000): Float32Array {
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

/** Captures microphone audio in an AudioWorklet and emits realtime 16kHz PCM chunks. */
export function useDoubaoVoiceCapture() {
  // Essential lifecycle state: the panel disables controls while the browser audio graph is active.
  const [isCapturing, setIsCapturing] = useState(false);
  // Essential user-facing state: permission and device failures need to be shown in the voice panel.
  const [error, setError] = useState<string | null>(null);
  const contextRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const nodeRef = useRef<AudioWorkletNode | null>(null);
  const pendingSamplesRef = useRef<number[]>([]);
  const handlerRef = useRef<AudioChunkHandler | null>(null);

  const stop = useCallback(() => {
    nodeRef.current?.disconnect();
    sourceRef.current?.disconnect();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    void contextRef.current?.close();
    nodeRef.current = null;
    sourceRef.current = null;
    streamRef.current = null;
    contextRef.current = null;
    pendingSamplesRef.current = [];
    handlerRef.current = null;
    setIsCapturing(false);
  }, []);

  const start = useCallback(async (onChunk: AudioChunkHandler, onLevel?: AudioLevelHandler) => {
    stop();
    setError(null);
    handlerRef.current = onChunk;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const context = new AudioContext({ latencyHint: 'interactive' });
      // Mobile browsers reject Vite's data: URL transformation for module
      // workers. Load the tiny processor as a same-origin public asset so
      // AudioWorklet receives a normal JavaScript module URL in dev and prod.
      // The app is rendered under routes such as `/session/:sessionId`, so a
      // document-relative URL would incorrectly become
      // `/session/doubao-capture-worklet.js`. Public assets are served from
      // the site root by both Vite and the production server.
      const workletUrl = new URL('/doubao-capture-worklet.js', window.location.origin).href;
      await context.audioWorklet.addModule(workletUrl);
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, 'doubao-capture-processor');
      const silentOutput = context.createGain();
      silentOutput.gain.value = 0;
      const inputRate = context.sampleRate;
      const inputChunkLength = Math.max(1, Math.round(inputRate * 0.02));

      node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        const input = new Float32Array(event.data);
        let sumSquares = 0;
        for (const sample of input) {
          sumSquares += sample * sample;
        }
        if (input.length > 0) {
          onLevel?.(Math.sqrt(sumSquares / input.length), input.length / inputRate * 1000);
        }
        pendingSamplesRef.current.push(...input);
        while (pendingSamplesRef.current.length >= inputChunkLength) {
          const chunk = new Float32Array(pendingSamplesRef.current.splice(0, inputChunkLength));
          handlerRef.current?.(encodePcm16(downsample(chunk, inputRate)));
        }
      };

      source.connect(node);
      // Keep the AudioWorklet graph alive without monitoring the microphone
      // through the speakers, which would increase echo and false barge-ins.
      node.connect(silentOutput);
      silentOutput.connect(context.destination);
      streamRef.current = stream;
      contextRef.current = context;
      sourceRef.current = source;
      nodeRef.current = node;
      setIsCapturing(true);
    } catch (caughtError) {
      stop();
      setError(explainMicrophoneError(caughtError));
      throw caughtError;
    }
  }, [stop]);

  return { error, isCapturing, start, stop };
}
