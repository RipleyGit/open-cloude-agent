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
  const logs: string[] = [];
  const service = createDoubaoRealtimeVoiceService({
    resolveApiKey: () => 'test-key',
    defaultVoice: 'voice',
    defaultInstructions: 'instructions',
    log: (line) => logs.push(line),
    createWebSocket: () => {
      const socket = new FakeSocket();
      upstreams.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  const client = new FakeSocket();
  const connection = service.createConnection({ user: { id: 7 } } as unknown as AuthenticatedWebSocketRequest);
  const send = (event: Record<string, unknown>) =>
    service.handleClientMessage(client as unknown as WebSocket, connection, event);
  const clientTypes = () => client.sent.map((event) => event.type);
  return { service, client, connection, upstreams, send, clientTypes, logs };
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

test('declares the agent tools on session.create', () => {
  const { send, upstreams } = setup();
  send({ type: 'dv.session.start', config: { instructions: '自定义提示词' } });
  upstreams[0].emit('open');
  const session = upstreams[0].sent[0].session as { tools: Array<{ name: string }>; instructions: string };
  assert.deepEqual(session.tools.map((tool) => tool.name), ['ask_agent', 'confirm_permission']);
  // Doubao reads `sample_rate`; with `rate` it decodes the microphone at the wrong rate.
  assert.deepEqual(upstreams[0].sent[0].session, {
    ...session,
    audio: {
      input: { format: { type: 'pcm', sample_rate: 16000 } },
      output: { format: { type: 'pcm_s16le', sample_rate: 24000 }, voice: 'voice', speed: 0, loudness: 0 },
    },
  });
  assert.ok(session.instructions.startsWith('自定义提示词'));
  assert.ok(session.instructions.includes('ask_agent'));
});

test('relays a Doubao function call to the browser and its result back once', () => {
  const { send, upstreams, client } = setup();
  send({ type: 'dv.session.start' });
  const upstream = upstreams[0];
  upstream.receive({
    type: 'response.function_call_arguments.done',
    items: [{ call_id: 'call-1', name: 'ask_agent', arguments: '{"task":"看看 git 状态"}' }],
  });
  assert.deepEqual(client.sent.at(-1), {
    kind: 'realtime_voice',
    type: 'dv.tool.call',
    toolCalls: [{ callId: 'call-1', name: 'ask_agent', arguments: '{"task":"看看 git 状态"}' }],
  });

  send({ type: 'dv.tool.result', callId: 'call-1', output: '{"ok":true}' });
  send({ type: 'dv.tool.result', callId: 'call-1', output: 'duplicate' });
  send({ type: 'dv.tool.result', callId: 'never-asked', output: 'forged' });

  const items = upstream.sent.filter((event) => event.type === 'conversation.item.create');
  assert.deepEqual(items.map((event) => event.items), [[{
    call_id: 'call-1',
    role: 'tool',
    content: [{ type: 'input_text', text: '{"ok":true}' }],
  }]]);
});

test('the diagnostic log names events and tools but never their content', () => {
  const { send, upstreams, logs } = setup();
  send({ type: 'dv.session.start' });
  const upstream = upstreams[0];
  upstream.receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: '帮我看看 git 状态' });
  upstream.receive({ type: 'response.output_audio.delta', delta: 'AAAA' });
  upstream.receive({
    type: 'response.function_call_arguments.done',
    items: [{ call_id: 'call-1', name: 'ask_agent', arguments: '{"task":"看看 git 状态"}' }],
  });
  send({ type: 'dv.tool.result', callId: 'call-1', output: '{"ok":true,"result":"工作区很干净"}' });
  upstream.receive({ type: 'response.done', response: { id: 'resp-1', output: [{ type: 'function_call', call_id: 'call-1' }] } });
  upstream.receive({ type: 'error', error: { code: 'InvalidTools', message: 'tools is invalid' } });

  assert.deepEqual(logs, [
    '[Voice] upstream conversation.item.input_audio_transcription.completed',
    '[Voice] upstream response.function_call_arguments.done [ask_agent#call-1] keys=type,items',
    '[Voice] tool result sent for call-1 (29 chars)',
    '[Voice] upstream response.done response_id=resp-1 previous_response_id=- output=function_call',
    '[Voice] upstream error code=InvalidTools message=tools is invalid',
  ]);
  assert.ok(logs.every((line) => !line.includes('git 状态') && !line.includes('工作区')));
});

test('a restarted session forgets the previous session tool calls', () => {
  const { send, upstreams } = setup();
  send({ type: 'dv.session.start' });
  upstreams[0].receive({
    type: 'response.function_call_arguments.done',
    items: { call_id: 'call-1', function: { name: 'ask_agent', arguments: { task: 'x' } } },
  });
  send({ type: 'dv.session.start' });
  send({ type: 'dv.tool.result', callId: 'call-1', output: 'late' });
  assert.equal(upstreams[1].sent.some((event) => event.type === 'conversation.item.create'), false);
});
