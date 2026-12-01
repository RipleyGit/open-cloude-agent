import { WebSocket } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

import {
  DOUBAO_REALTIME_ENDPOINT,
  classifyUpstreamError,
  normalizeDoubaoEvent,
  parseRealtimeClientEvent,
  sendRealtimeServerEvent,
  type DoubaoRealtimeClientEvent,
  type DoubaoRealtimeServerEvent,
} from './doubao-realtime.protocol.js';

type RealtimeVoiceDependencies = {
  apiKey: string;
  defaultVoice: string;
  defaultInstructions: string;
  endpoint?: string;
  createWebSocket?: (url: string, options: { headers: Record<string, string> }) => WebSocket;
};

type RealtimeVoiceConnection = {
  upstream: WebSocket | null;
  /** Set when the browser asked to close, so the upstream close is not reported as a failure. */
  closed: boolean;
  sessionId: string | null;
  /**
   * True once Doubao confirmed `session.create`. Audio sent before that is
   * dropped rather than forwarded: Doubao has no session to append it to, and
   * buffering it would replay stale speech after a reconnect.
   */
  ready: boolean;
  /** Counter stamped on outbound audio deltas; restarts at 0 for each upstream session. */
  audioSequence: number;
  /** The error or `session.closed` the current upstream reported before closing, used to describe the close. */
  lastError: DoubaoRealtimeServerEvent | null;
};

function buildSessionCreateEvent(event: DoubaoRealtimeClientEvent, dependencies: RealtimeVoiceDependencies) {
  return {
    type: 'session.create',
    event_id: event.requestId || `event_${Date.now()}`,
    session: {
      model: '1.2.6.1',
      instructions: event.config?.instructions?.trim() || dependencies.defaultInstructions,
      audio: {
        input: { format: { type: 'pcm', rate: 16000 } },
        output: {
          format: { type: 'pcm_s16le', rate: 24000 },
          voice: event.config?.voice?.trim() || dependencies.defaultVoice,
          speed: 0,
          loudness: 0,
        },
      },
    },
  };
}

function toDoubaoEvent(event: DoubaoRealtimeClientEvent): Record<string, unknown> | null {
  const eventId = event.requestId || `event_${Date.now()}`;
  switch (event.type) {
    case 'dv.audio.chunk':
      return event.audio
        ? { type: 'input_audio_buffer.append', event_id: eventId, audio: event.audio }
        : null;
    case 'dv.audio.mute':
      return { type: 'input_audio_mute.commit', event_id: eventId };
    case 'dv.audio.unmute':
      return { type: 'input_audio_unmute.commit', event_id: eventId };
    case 'dv.response.cancel':
      return { type: 'response.cancel', event_id: eventId };
    case 'dv.session.close':
      return { type: 'session.close', event_id: eventId };
    default:
      return null;
  }
}

function sendEvent(ws: WebSocket | null, event: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

function forwardEvent(ws: WebSocket, event: DoubaoRealtimeServerEvent): void {
  sendRealtimeServerEvent(ws, event);
}

/**
 * Creates the project-owned realtime voice gateway. The websocket is owned by
 * the current `/ws` connection; this service owns only the upstream Doubao
 * connection and translates the internal dv/1 protocol.
 */
export function createDoubaoRealtimeVoiceService(dependencies: RealtimeVoiceDependencies) {
  const createWebSocket = dependencies.createWebSocket
    ?? ((url, options) => new WebSocket(url, options));

  return {
    handleClientMessage(clientWs: WebSocket, connection: RealtimeVoiceConnection, raw: unknown): void {
      const event = parseRealtimeClientEvent(raw);
      if (!event) {
        forwardEvent(clientWs, {
          type: 'dv.error',
          code: 'INVALID_REALTIME_EVENT',
          message: 'Invalid realtime voice event.',
          retryable: false,
        });
        return;
      }

      if (event.type === 'dv.session.start') {
        if (!dependencies.apiKey) {
          forwardEvent(clientWs, {
            type: 'dv.error',
            code: 'DOUBAO_API_KEY_MISSING',
            message: 'Doubao realtime voice API key is not configured on the server.',
            retryable: false,
          });
          return;
        }

        if (connection.upstream) {
          sendEvent(connection.upstream, { type: 'session.close', event_id: `event_close_${Date.now()}` });
          connection.upstream.close();
        }

        const upstream = createWebSocket(dependencies.endpoint ?? DOUBAO_REALTIME_ENDPOINT, {
          headers: { 'X-Api-Key': dependencies.apiKey },
        });
        connection.upstream = upstream;
        connection.closed = false;
        connection.ready = false;
        connection.audioSequence = 0;
        connection.lastError = null;
        connection.sessionId = null;
        forwardEvent(clientWs, { type: 'dv.session.connected' });

        // Every handler checks it still belongs to the current upstream. A
        // restart replaces the socket, and the replaced one keeps emitting
        // `close` (and sometimes `message`) afterwards; without the check that
        // late close would null out the new upstream and tell the browser the
        // fresh session had ended.
        const isCurrent = () => connection.upstream === upstream;

        upstream.on('open', () => {
          if (isCurrent()) sendEvent(upstream, buildSessionCreateEvent(event, dependencies));
        });
        upstream.on('message', (payload) => {
          if (!isCurrent()) return;
          try {
            const parsed = JSON.parse(payload.toString()) as unknown;
            const normalized = normalizeDoubaoEvent(parsed);
            if (!normalized) return;
            if (normalized.sessionId) connection.sessionId = normalized.sessionId;
            if (normalized.type === 'dv.session.ready') connection.ready = true;
            if (normalized.type === 'dv.output.audio.delta') {
              connection.audioSequence += 1;
              normalized.sequence = connection.audioSequence;
            }
            // Both describe why the socket is about to close, so the close that
            // follows reports the same code and retry hint.
            if (normalized.type === 'dv.error' || normalized.type === 'dv.session.closed') {
              connection.lastError = normalized;
            }
            forwardEvent(clientWs, normalized);
          } catch {
            // The raw payload may contain user speech text, so only the fact of
            // the failure is reported, never the frame itself.
            forwardEvent(clientWs, {
              type: 'dv.error',
              code: 'DOUBAO_EVENT_PARSE_FAILED',
              message: 'Could not parse a Doubao realtime event.',
              retryable: true,
            });
          }
        });
        upstream.on('error', (error) => {
          if (!isCurrent()) return;
          const classified = classifyUpstreamError(error);
          connection.lastError = classified;
          forwardEvent(clientWs, classified);
        });
        upstream.on('close', () => {
          if (!isCurrent()) return;
          connection.upstream = null;
          connection.ready = false;
          if (connection.closed) return;
          // An upstream that drops without a reported failure is a network or
          // server-side disconnect, which is worth a retry.
          forwardEvent(clientWs, {
            type: 'dv.session.closed',
            code: connection.lastError?.code ?? 'DOUBAO_UPSTREAM_CLOSED',
            retryable: connection.lastError?.retryable ?? true,
          });
        });
        return;
      }

      if (event.type === 'dv.session.close') {
        connection.closed = true;
      }
      if (event.type === 'dv.audio.chunk' && !connection.ready) {
        return;
      }
      const upstreamEvent = toDoubaoEvent(event);
      if (upstreamEvent) sendEvent(connection.upstream, upstreamEvent);
      if (event.type === 'dv.session.close') {
        connection.upstream?.close();
        connection.upstream = null;
        connection.ready = false;
        forwardEvent(clientWs, { type: 'dv.session.closed', retryable: false });
      }
    },

    close(connection: RealtimeVoiceConnection): void {
      connection.closed = true;
      if (connection.upstream) {
        sendEvent(connection.upstream, { type: 'session.close', event_id: `event_close_${Date.now()}` });
        connection.upstream.close();
        connection.upstream = null;
      }
    },

    createConnection(_request: AuthenticatedWebSocketRequest): RealtimeVoiceConnection {
      return { upstream: null, closed: false, sessionId: null, ready: false, audioSequence: 0, lastError: null };
    },
  };
}

const realtimeVoiceService = createDoubaoRealtimeVoiceService({
  apiKey: process.env.DOUBAO_REALTIME_API_KEY || '',
  defaultVoice: process.env.DOUBAO_REALTIME_VOICE || 'zh_female_vv_jupiter_bigtts',
  defaultInstructions: process.env.DOUBAO_REALTIME_INSTRUCTIONS
    || '你是一个帮助开发者分析代码和解决问题的中文语音助手。',
});

export { realtimeVoiceService };
