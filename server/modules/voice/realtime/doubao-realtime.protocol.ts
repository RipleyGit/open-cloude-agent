import type { WebSocket } from 'ws';

import type { AnyRecord } from '@/shared/types.js';

export const DOUBAO_REALTIME_ENDPOINT =
  'wss://openspeech.bytedance.com/api/v3/duplex/realtime/dialogue';

export type DoubaoRealtimeClientEvent = {
  type: 'dv.session.start' | 'dv.audio.chunk' | 'dv.audio.mute' | 'dv.audio.unmute'
    | 'dv.response.cancel' | 'dv.session.close' | 'dv.tool.result';
  requestId?: string;
  /** `dv.tool.result`: the `callId` of the `dv.tool.call` being answered. */
  callId?: string;
  /** `dv.tool.result`: the tool's output, handed to Doubao as the tool message text. */
  output?: string;
  sequence?: number;
  audio?: string;
  config?: {
    voice?: string;
    instructions?: string;
    /** Speech rate, -50..100 as Doubao defines it; 0 is normal. */
    speed?: number;
    /** Output volume, -50..100 as Doubao defines it; 0 is normal. */
    loudness?: number;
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
    | 'dv.session.closed'
    | 'dv.tool.call';
  sessionId?: string;
  itemId?: string;
  delta?: string;
  transcript?: string;
  audio?: string;
  /**
   * Per-upstream-session counter stamped on `dv.output.audio.delta`, starting
   * at 1 for each `dv.session.start`. The browser jitter buffer drops a chunk
   * whose sequence does not increase, so a duplicated delivery never plays twice.
   */
  sequence?: number;
  usage?: unknown;
  /**
   * `dv.tool.call`: functions Doubao asked to run. The browser executes them
   * (it owns the chat session and its permission prompts) and answers each
   * with `dv.tool.result`. `arguments` is Doubao's raw JSON string.
   */
  toolCalls?: Array<{ callId: string; name: string; arguments: string }>;
  code?: string;
  message?: string;
  /**
   * Whether the browser may start a new upstream session after this failure.
   * Authentication, permission, quota and parameter failures are `false`
   * because a retry would fail the same way; network and server failures are
   * `true`. On `dv.session.closed` it describes why the upstream went away.
   */
  retryable?: boolean;
};

/**
 * Classifies a failure of the upstream Doubao socket for the browser's retry
 * policy. `ws` reports a rejected handshake as `Unexpected server response:
 * <status>`, which is the only place the HTTP status survives:
 * 401/403 mean the API key or its permissions are wrong, 429 is a rate limit
 * worth waiting out, any other 4xx is a request this server built wrongly, and
 * everything else (5xx, DNS, reset, timeout) is treated as transient.
 *
 * Used by the realtime voice service when the upstream socket emits `error`.
 */
export function classifyUpstreamError(error: Error): DoubaoRealtimeServerEvent {
  const status = Number(/Unexpected server response: (\d{3})/.exec(error.message)?.[1]);
  if (status === 401 || status === 403) {
    return {
      type: 'dv.error',
      code: 'DOUBAO_AUTH_FAILED',
      message: 'Doubao rejected the server API key or its permissions.',
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      type: 'dv.error',
      code: 'DOUBAO_RATE_LIMITED',
      message: 'Doubao is rate limiting realtime voice sessions.',
      retryable: true,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      type: 'dv.error',
      code: 'DOUBAO_HANDSHAKE_REJECTED',
      message: `Doubao rejected the realtime voice connection (HTTP ${status}).`,
      retryable: false,
    };
  }
  return {
    type: 'dv.error',
    code: 'DOUBAO_CONNECTION_FAILED',
    message: error.message || 'Could not reach Doubao realtime voice.',
    retryable: true,
  };
}

type DoubaoRealtimeWireEvent = {
  type?: string;
  event_id?: string;
  session?: { id?: string };
  item_id?: string;
  text?: unknown;
  delta?: string;
  transcript?: string;
  content?: unknown;
  audio?: string;
  usage?: unknown;
  error?: { code?: string; message?: string };
  items?: unknown;
};

type DoubaoFunctionCallItem = {
  call_id?: unknown;
  name?: unknown;
  arguments?: unknown;
  function?: { name?: unknown; arguments?: unknown };
};

function readEventText(event: DoubaoRealtimeWireEvent): string | undefined {
  return readString(event.text) || readString(event.delta) || readString(event.transcript) || readString(event.content);
}

// Doubao sends one item or a list; the name and arguments may sit at the top
// level or under `function` (the official demo accepts both).
function readToolCalls(items: unknown): NonNullable<DoubaoRealtimeServerEvent['toolCalls']> {
  const list = Array.isArray(items) ? items : isRecord(items) ? [items] : [];
  const calls: NonNullable<DoubaoRealtimeServerEvent['toolCalls']> = [];
  for (const item of list as DoubaoFunctionCallItem[]) {
    if (!isRecord(item)) continue;
    const callId = readString(item.call_id);
    const name = readString(item.name) ?? readString(item.function?.name);
    const rawArguments = item.arguments ?? item.function?.arguments;
    if (!callId || !name) continue;
    calls.push({
      callId,
      name,
      arguments: typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? {}),
    });
  }
  return calls;
}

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
    'dv.tool.result',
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
  const callId = readString(value.callId);
  if (callId) parsed.callId = callId;
  if (typeof value.output === 'string') parsed.output = value.output;
  if (isRecord(value.config)) {
    const config: NonNullable<DoubaoRealtimeClientEvent['config']> = {};
    const voice = readString(value.config.voice);
    const instructions = readString(value.config.instructions);
    const speed = readAudioAdjustment(value.config.speed);
    const loudness = readAudioAdjustment(value.config.loudness);
    if (voice) config.voice = voice;
    if (instructions) config.instructions = instructions;
    if (speed !== undefined) config.speed = speed;
    if (loudness !== undefined) config.loudness = loudness;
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
      // Doubao ended the session on purpose (idle timeout, duration limit).
      // Reconnecting automatically would keep an idle session alive forever.
      return { type: 'dv.session.closed', code: 'DOUBAO_SESSION_CLOSED', retryable: false };
    case 'conversation.item.input_audio_transcription.started':
      return { type: 'dv.input.transcription.started', itemId: readString(event.item_id) };
    // The official demo reads recognized text from whichever of these fields
    // is set; reading only one left user bubbles empty.
    case 'conversation.item.input_audio_transcription.delta':
      return {
        type: 'dv.input.transcription.delta',
        itemId: readString(event.item_id),
        delta: readEventText(event),
      };
    case 'conversation.item.input_audio_transcription.completed':
      return {
        type: 'dv.input.transcription.completed',
        itemId: readString(event.item_id),
        transcript: readEventText(event),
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
    case 'response.function_call_arguments.done': {
      const toolCalls = readToolCalls(event.items);
      return toolCalls.length > 0 ? { type: 'dv.tool.call', toolCalls } : null;
    }
    case 'error':
      // An error event on an open session is Doubao refusing what was sent
      // (parameters, quota, permissions). Retrying sends the same thing again,
      // so these never trigger an automatic reconnect.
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

// Doubao accepts integer speed and loudness adjustments from -50 to 100.
// Out-of-range values are clamped rather than forwarded for Doubao to reject.
function readAudioAdjustment(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(-50, Math.min(100, Math.round(value)));
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function sendRealtimeServerEvent(ws: WebSocket, event: DoubaoRealtimeServerEvent): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify({ kind: 'realtime_voice', ...event }));
  }
}
