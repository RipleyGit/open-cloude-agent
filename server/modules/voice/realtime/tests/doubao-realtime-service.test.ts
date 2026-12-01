import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { WebSocket } from 'ws';

import { classifyUpstreamError } from '@/modules/voice/realtime/doubao-realtime.protocol.js';
import { createDoubaoRealtimeVoiceService } from '@/modules/voice/realtime/doubao-realtime.service.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

const OPEN = 1;

/** Minimal stand-in for a `ws` socket: records sends and lets tests emit events. */
class FakeSocket extends EventEmitter {
  public readonly OPEN = OPEN;
  public readyState = OPEN;
  public readonly sent: Record<string, unknown>[] = [];

  public send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  public close(): void {
    this.readyState = 3;
  }

  public receive(event: Record<string, unknown>): void {
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }
}

function setup() {
  const upstreams: FakeSocket[] = [];
  const service = createDoubaoRealtimeVoiceService({
    apiKey: 'test-key',
    defaultVoice: 'voice',
    defaultInstructions: 'instructions',
    createWebSocket: () => {
      const socket = new FakeSocket();
      upstreams.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const client = new FakeSocket();
  const connection = service.createConnection({} as AuthenticatedWebSocketRequest);
  const send = (event: Record<string, unknown>) =>
    service.handleClientMessage(client as unknown as WebSocket, connection, event);
  const clientTypes = () => client.sent.map((event) => event.type);
  return { service, client, connection, upstreams, send, clientTypes };
}

test('classifies upstream handshake failures for the retry policy', () => {
  assert.deepEqual(
    [401, 403, 429, 400, 500].map((status) =>
      classifyUpstreamError(new Error(`Unexpected server response: ${status}`))),
    [
      { type: 'dv.error', code: 'DOUBAO_AUTH_FAILED', message: 'Doubao rejected the server API key or its permissions.', retryable: false },
      { type: 'dv.error', code: 'DOUBAO_AUTH_FAILED', message: 'Doubao rejected the server API key or its permissions.', retryable: false },
      { type: 'dv.error', code: 'DOUBAO_RATE_LIMITED', message: 'Doubao is rate limiting realtime voice sessions.', retryable: true },
      { type: 'dv.error', code: 'DOUBAO_HANDSHAKE_REJECTED', message: 'Doubao rejected the realtime voice connection (HTTP 400).', retryable: false },
      { type: 'dv.error', code: 'DOUBAO_CONNECTION_FAILED', message: 'Unexpected server response: 500', retryable: true },
    ],
  );
  assert.equal(classifyUpstreamError(new Error('getaddrinfo ENOTFOUND')).retryable, true);
});

test('drops audio until Doubao confirms the session', () => {
  const { send, upstreams } = setup();
  send({ type: 'dv.session.start' });
  const upstream = upstreams[0];
  upstream.emit('open');

  send({ type: 'dv.audio.chunk', audio: 'AAAA' });
  assert.deepEqual(upstream.sent.map((event) => event.type), ['session.create']);

  upstream.receive({ type: 'session.created', session: { id: 'session-1' } });
  send({ type: 'dv.audio.chunk', audio: 'BBBB' });
  assert.deepEqual(upstream.sent.map((event) => event.type), ['session.create', 'input_audio_buffer.append']);
  assert.equal(upstream.sent[1].audio, 'BBBB');
});

test('stamps an increasing sequence on audio deltas that restarts per session', () => {
  const { send, upstreams, client } = setup();
  send({ type: 'dv.session.start' });
  upstreams[0].receive({ type: 'response.output_audio.delta', delta: 'AAAA' });
  upstreams[0].receive({ type: 'response.output_audio.delta', delta: 'BBBB' });

  send({ type: 'dv.session.start' });
  upstreams[1].receive({ type: 'response.output_audio.delta', delta: 'CCCC' });

  const sequences = client.sent
    .filter((event) => event.type === 'dv.output.audio.delta')
    .map((event) => event.sequence);
  assert.deepEqual(sequences, [1, 2, 1]);
});

test('ignores events from an upstream replaced by a restart', () => {
  const { send, upstreams, connection, clientTypes } = setup();
  send({ type: 'dv.session.start' });
  send({ type: 'dv.session.start' });
  const [stale, current] = upstreams;

  stale.receive({ type: 'response.output_audio.delta', delta: 'AAAA' });
  stale.emit('error', new Error('Unexpected server response: 401'));
  stale.emit('close');

  assert.equal(connection.upstream, current as unknown as WebSocket);
  assert.deepEqual(clientTypes(), ['dv.session.connected', 'dv.session.connected']);
});

test('reports an unexpected upstream close with the last failure retry hint', () => {
  const auth = setup();
  auth.send({ type: 'dv.session.start' });
  auth.upstreams[0].emit('error', new Error('Unexpected server response: 401'));
  auth.upstreams[0].emit('close');
  assert.deepEqual(auth.client.sent.at(-1), {
    kind: 'realtime_voice',
    type: 'dv.session.closed',
    code: 'DOUBAO_AUTH_FAILED',
    retryable: false,
  });
  assert.equal(auth.connection.upstream, null);

  const network = setup();
  network.send({ type: 'dv.session.start' });
  network.upstreams[0].emit('close');
  assert.deepEqual(network.client.sent.at(-1), {
    kind: 'realtime_voice',
    type: 'dv.session.closed',
    code: 'DOUBAO_UPSTREAM_CLOSED',
    retryable: true,
  });
});

test('a session Doubao closed on purpose is not retried', () => {
  const { send, upstreams, client } = setup();
  send({ type: 'dv.session.start' });
  upstreams[0].receive({ type: 'session.closed' });
  upstreams[0].emit('close');

  const closes = client.sent.filter((event) => event.type === 'dv.session.closed');
  assert.deepEqual(closes.map((event) => [event.code, event.retryable]), [
    ['DOUBAO_SESSION_CLOSED', false],
    ['DOUBAO_SESSION_CLOSED', false],
  ]);
});

test('a browser close is reported once and is not retryable', () => {
  const { send, upstreams, clientTypes, client } = setup();
  send({ type: 'dv.session.start' });
  send({ type: 'dv.session.close' });
  upstreams[0].emit('close');

  assert.deepEqual(clientTypes(), ['dv.session.connected', 'dv.session.closed']);
  assert.equal(client.sent.at(-1)?.retryable, false);
});

test('a client disconnect closes the upstream session and reports nothing afterwards', () => {
  const { service, send, upstreams, connection, clientTypes } = setup();
  send({ type: 'dv.session.start' });
  const upstream = upstreams[0];
  upstream.emit('open');

  service.close(connection);
  assert.deepEqual(upstream.sent.map((event) => event.type), ['session.create', 'session.close']);
  assert.equal(upstream.readyState, 3);
  assert.equal(connection.upstream, null);

  upstream.emit('close');
  service.close(connection);
  assert.deepEqual(clientTypes(), ['dv.session.connected']);
});

test('parse failures do not echo the upstream frame', () => {
  const { send, upstreams, client } = setup();
  send({ type: 'dv.session.start' });
  upstreams[0].emit('message', Buffer.from('{not json 用户的话'));
  const error = client.sent.at(-1);
  assert.equal(error?.code, 'DOUBAO_EVENT_PARSE_FAILED');
  assert.ok(!String(error?.message).includes('用户的话'));
});
