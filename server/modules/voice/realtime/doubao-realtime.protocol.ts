import type { WebSocket } from 'ws';

import type { AnyRecord } from '@/shared/types.js';

export const DOUBAO_REALTIME_ENDPOINT =
  'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';

export type DoubaoRealtimeClientEvent = {
  type: 'dv.session.start' | 'dv.audio.chunk' | 'dv.audio.mute' | 'dv.audio.unmute'
    | 'dv.response.cancel' | 'dv.session.close';
  requestId?: string;
  sequence?: number;
  audio?: string;
  config?: {
    voice?: string;
    instructions?: string;
  };
};

export type DoubaoRealtimeServerEvent = {
  type:
    | 'dv.session.connected'
    | 'dv.session.ready'
    | 'dv.input.transcription.started'
    | 'dv.input.transcription.delta'
    | 'dv.input.transcription.completed'
    | 'dv.output.text.delta'
    | 'dv.output.text.done'
    | 'dv.output.audio.delta'
    | 'dv.output.audio.done'
    | 'dv.response.done'
    | 'dv.response.canceled'
    | 'dv.error'
    | 'dv.session.closed';
  sessionId?: string;
  itemId?: string;
  delta?: string;
  transcript?: string;
  audio?: string;
  usage?: unknown;
  code?: string;
  message?: string;
  retryable?: boolean;
};

type DoubaoRealtimeWireEvent = {
  type?: string;
  event_id?: string;
  session?: { id?: string };
  item_id?: string;
  delta?: string;
  transcript?: string;
  audio?: string;
  usage?: unknown;
  error?: { code?: string; message?: string };
};

export function parseRealtimeClientEvent(value: unknown): DoubaoRealtimeClientEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return null;
  }

  const type = value.type;
  const supportedTypes = new Set<DoubaoRealtimeClientEvent['type']>([
    'dv.session.start',
    'dv.audio.chunk',
    'dv.audio.mute',
    'dv.audio.unmute',
    'dv.response.cancel',
    'dv.session.close',
  ]);
  if (!supportedTypes.has(type as DoubaoRealtimeClientEvent['type'])) {
    return null;
  }

  const parsed: DoubaoRealtimeClientEvent = {
    type: type as DoubaoRealtimeClientEvent['type'],
  };
  const requestId = readString(value.requestId);
  const audio = readString(value.audio);
  const sequence = typeof value.sequence === 'number' ? value.sequence : null;
  if (requestId) parsed.requestId = requestId;
  if (audio) parsed.audio = audio;
  if (sequence !== null) parsed.sequence = sequence;
  if (isRecord(value.config)) {
    const config: NonNullable<DoubaoRealtimeClientEvent['config']> = {};
    const voice = readString(value.config.voice);
    const instructions = readString(value.config.instructions);
    if (voice) config.voice = voice;
    if (instructions) config.instructions = instructions;
    parsed.config = config;
  }
  return parsed;
}

export function normalizeDoubaoEvent(value: unknown): DoubaoRealtimeServerEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return null;
  }

  const event = value as DoubaoRealtimeWireEvent;
  const type = event.type;
  switch (type) {
    case 'session.created':
      return { type: 'dv.session.ready', sessionId: readString(event.session?.id) };
    case 'session.updated':
      return { type: 'dv.session.ready', sessionId: readString(event.session?.id) };
    case 'session.closed':
      return { type: 'dv.session.closed' };
    case 'conversation.item.input_audio_transcription.started':
      return { type: 'dv.input.transcription.started', itemId: readString(event.item_id) };
    case 'conversation.item.input_audio_transcription.delta':
      return {
        type: 'dv.input.transcription.delta',
        itemId: readString(event.item_id),
        delta: readString(event.delta),
      };
    case 'conversation.item.input_audio_transcription.completed':
      return {
        type: 'dv.input.transcription.completed',
        itemId: readString(event.item_id),
        transcript: readString(event.transcript),
      };
    case 'response.output_text.delta':
      return { type: 'dv.output.text.delta', delta: readString(event.delta) };
    case 'response.output_text.done':
      return { type: 'dv.output.text.done', delta: readString(event.delta) };
    case 'response.output_audio.delta':
      // Doubao uses the generic `delta` field for Base64 audio chunks too;
      // `audio` is our normalized dv/1 field exposed to the browser.
      return { type: 'dv.output.audio.delta', audio: readString(event.delta) };
    case 'response.output_audio.done':
      return { type: 'dv.output.audio.done' };
    case 'response.done':
      return { type: 'dv.response.done', usage: event.usage };
    case 'response.canceled':
      return { type: 'dv.response.canceled' };
    case 'error':
      return {
        type: 'dv.error',
        code: readString(event.error?.code) || 'DOUBAO_ERROR',
        message: readString(event.error?.message) || 'Doubao realtime voice request failed.',
        retryable: false,
      };
    default:
      return null;
  }
}

export function isRecord(value: unknown): value is AnyRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function sendRealtimeServerEvent(ws: WebSocket, event: DoubaoRealtimeServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ kind: 'realtime_voice', ...event }));
  }
}
