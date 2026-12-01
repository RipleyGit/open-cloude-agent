import { WebSocket } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

import {
  DOUBAO_REALTIME_ENDPOINT,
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
  closed: boolean;
  sessionId: string | null;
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
        forwardEvent(clientWs, { type: 'dv.session.connected' });

        upstream.on('open', () => {
          sendEvent(upstream, buildSessionCreateEvent(event, dependencies));
        });
        upstream.on('message', (payload) => {
          try {
            const parsed = JSON.parse(payload.toString()) as unknown;
            const normalized = normalizeDoubaoEvent(parsed);
            if (!normalized) return;
            if (normalized.sessionId) connection.sessionId = normalized.sessionId;
            forwardEvent(clientWs, normalized);
          } catch (error) {
            forwardEvent(clientWs, {
              type: 'dv.error',
              code: 'DOUBAO_EVENT_PARSE_FAILED',
              message: error instanceof Error ? error.message : 'Could not parse Doubao event.',
              retryable: true,
            });
          }
        });
        upstream.on('error', (error) => {
          forwardEvent(clientWs, {
            type: 'dv.error',
            code: 'DOUBAO_CONNECTION_FAILED',
            message: error.message,
            retryable: true,
          });
        });
        upstream.on('close', () => {
          connection.upstream = null;
          if (!connection.closed) forwardEvent(clientWs, { type: 'dv.session.closed' });
        });
        return;
      }

      if (event.type === 'dv.session.close') {
        connection.closed = true;
      }
      const upstreamEvent = toDoubaoEvent(event);
      if (upstreamEvent) sendEvent(connection.upstream, upstreamEvent);
      if (event.type === 'dv.session.close') {
        connection.upstream?.close();
        connection.upstream = null;
        forwardEvent(clientWs, { type: 'dv.session.closed' });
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
      return { upstream: null, closed: false, sessionId: null };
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
