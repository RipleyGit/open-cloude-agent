import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { ServerEvent } from '@/shared/types';

type SentMessage = { type: string; payload: Record<string, unknown> };

const socket = vi.hoisted(() => ({
  listeners: new Set<(event: unknown) => void>(),
  sent: [] as Array<{ type: string; payload: Record<string, unknown> }>,
  isConnected: true,
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    isConnected: socket.isConnected,
    sendMessage: (message: SentMessage) => socket.sent.push(message),
    subscribe: (listener: (event: unknown) => void) => {
      socket.listeners.add(listener);
      return () => socket.listeners.delete(listener);
    },
  }),
}));

const { useDoubaoVoiceSession } = await import('@/modules/doubao-voice/hooks/useDoubaoVoiceSession');

function emit(event: Record<string, unknown>) {
  act(() => {
    for (const listener of socket.listeners) listener(event as ServerEvent);
  });
}

const voice = (event: Record<string, unknown>) => emit({ kind: 'realtime_voice', ...event });
const starts = () => socket.sent.filter((message) => message.type === 'realtime.voice.start');
const protocolTypes = () => socket.sent
  .filter((message) => message.type === 'realtime.voice.message')
  .map((message) => message.payload.type);

function renderSession() {
  const audio = {
    played: [] as Array<[string, number | undefined]>,
    clears: 0,
    resets: 0,
    flushes: 0,
  };
  const callbacks = {
    onAudio: (chunk: string, sequence?: number) => audio.played.push([chunk, sequence]),
    onAudioClear: () => { audio.clears += 1; },
    onAudioReset: () => { audio.resets += 1; },
    onAudioDone: () => { audio.flushes += 1; },
  };
  const hook = renderHook(() => useDoubaoVoiceSession(callbacks));
  return { hook, audio };
}

function startReadySession() {
  const rendered = renderSession();
  act(() => {
    rendered.hook.result.current.start();
  });
  voice({ type: 'dv.session.connected' });
  voice({ type: 'dv.session.ready' });
  return rendered;
}

beforeEach(() => {
  vi.useFakeTimers();
  socket.listeners.clear();
  socket.sent.length = 0;
  socket.isConnected = true;
});

afterEach(() => {
  vi.useRealTimers();
});

test('does not send audio before the session is ready', () => {
  const { hook } = renderSession();
  act(() => {
    hook.result.current.start();
    hook.result.current.sendAudio('early');
  });
  assert.deepEqual(protocolTypes(), []);

  voice({ type: 'dv.session.ready' });
  act(() => hook.result.current.sendAudio('live'));
  assert.deepEqual(protocolTypes(), ['dv.audio.chunk']);
});

test('reconnects with backoff after a retryable upstream close', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.session.closed', retryable: true });
  assert.equal(hook.result.current.status, 'reconnecting');

  act(() => hook.result.current.sendAudio('during-outage'));
  assert.deepEqual(protocolTypes(), [], 'audio captured while reconnecting is discarded');

  act(() => vi.advanceTimersByTime(499));
  assert.equal(starts().length, 1);
  act(() => vi.advanceTimersByTime(1));
  assert.equal(starts().length, 2);
  assert.equal(hook.result.current.status, 'connecting');

  // A second failure before ready waits the next, longer delay.
  voice({ type: 'dv.session.closed', retryable: true });
  act(() => vi.advanceTimersByTime(999));
  assert.equal(starts().length, 2);
  act(() => vi.advanceTimersByTime(1));
  assert.equal(starts().length, 3);
});

test('gives up after five consecutive failed reconnects', () => {
  const { hook } = startReadySession();
  for (const delay of [500, 1000, 2000, 5000, 10000]) {
    voice({ type: 'dv.session.closed', retryable: true });
    act(() => vi.advanceTimersByTime(delay));
  }
  assert.equal(starts().length, 6);

  voice({ type: 'dv.session.closed', retryable: true });
  assert.equal(hook.result.current.status, 'error');
  act(() => vi.advanceTimersByTime(60000));
  assert.equal(starts().length, 6);
});

test('a ready session resets the attempt count', () => {
  startReadySession();
  voice({ type: 'dv.session.closed', retryable: true });
  act(() => vi.advanceTimersByTime(500));
  voice({ type: 'dv.session.ready' });

  voice({ type: 'dv.session.closed', retryable: true });
  act(() => vi.advanceTimersByTime(500));
  assert.equal(starts().length, 3, 'the delay is back to 500ms');
});

test('does not retry a non-retryable failure', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.error', code: 'DOUBAO_AUTH_FAILED', message: 'bad key', retryable: false });
  voice({ type: 'dv.session.closed', code: 'DOUBAO_AUTH_FAILED', retryable: false });

  assert.equal(hook.result.current.status, 'error');
  assert.equal(hook.result.current.error, 'bad key');
  act(() => vi.advanceTimersByTime(60000));
  assert.equal(starts().length, 1);
});

test('a Doubao-initiated close ends the session without retrying', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.session.closed', code: 'DOUBAO_SESSION_CLOSED', retryable: false });
  assert.equal(hook.result.current.status, 'closed');
  act(() => vi.advanceTimersByTime(60000));
  assert.equal(starts().length, 1);
});

test('restarts the session when the project websocket reconnects', () => {
  const { hook } = startReadySession();
  socket.isConnected = false;
  hook.rerender();
  assert.equal(hook.result.current.status, 'reconnecting');

  socket.isConnected = true;
  hook.rerender();
  emit({ kind: 'websocket_reconnected' });
  assert.equal(starts().length, 2);
});

test('a user close is final even if an upstream close arrives later', () => {
  const { hook } = startReadySession();
  act(() => hook.result.current.close());
  voice({ type: 'dv.session.closed', retryable: true });
  act(() => vi.advanceTimersByTime(60000));
  assert.equal(hook.result.current.status, 'closed');
  assert.equal(starts().length, 1);
});

test('drops audio of a canceled reply until the cancel is confirmed', () => {
  const { hook, audio } = startReadySession();
  voice({ type: 'dv.output.audio.delta', audio: 'a1', sequence: 1 });
  act(() => hook.result.current.cancel());
  voice({ type: 'dv.output.audio.delta', audio: 'a2', sequence: 2 });
  voice({ type: 'dv.output.audio.done' });
  voice({ type: 'dv.response.canceled' });
  voice({ type: 'dv.output.audio.delta', audio: 'b1', sequence: 3 });

  assert.deepEqual(audio.played, [['a1', 1], ['b1', 3]]);
  assert.equal(audio.flushes, 0);
});

test('recognition deltas carry the utterance so far, so the bubble shows it once', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.input.transcription.started' });
  voice({ type: 'dv.input.transcription.delta', delta: '让' });
  voice({ type: 'dv.input.transcription.delta', delta: '让 Agent 帮我' });
  voice({ type: 'dv.input.transcription.delta', delta: '让 Agent 帮我看一下' });
  assert.deepEqual(hook.result.current.messages.map((message) => message.text), ['让 Agent 帮我看一下']);
});

test('each utterance and each response gets its own bubble, and empty text never blanks one', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.input.transcription.started' });
  voice({ type: 'dv.input.transcription.delta', delta: '帮我' });
  voice({ type: 'dv.input.transcription.completed' });
  // The user speaks again before Doubao answers.
  voice({ type: 'dv.input.transcription.started' });
  voice({ type: 'dv.input.transcription.completed', transcript: '看看 git 状态' });
  voice({ type: 'dv.output.text.delta', delta: '好的。' });
  voice({ type: 'dv.response.done' });
  voice({ type: 'dv.output.text.delta', delta: '查好了。' });

  assert.deepEqual(
    hook.result.current.messages.map((message) => [message.role, message.text]),
    [['user', '帮我'], ['user', '看看 git 状态'], ['assistant', '好的。'], ['assistant', '查好了。']],
  );
});

test('re-sends a mute to the replacement session', () => {
  const { hook } = startReadySession();
  act(() => hook.result.current.mute());
  voice({ type: 'dv.session.closed', retryable: true });
  act(() => vi.advanceTimersByTime(500));
  voice({ type: 'dv.session.ready' });
  assert.deepEqual(protocolTypes(), ['dv.audio.mute', 'dv.audio.mute']);
});

test('builds subtitles as alternating user and assistant bubbles', () => {
  const { hook } = startReadySession();
  voice({ type: 'dv.input.transcription.started' });
  voice({ type: 'dv.input.transcription.delta', delta: '你' });
  voice({ type: 'dv.input.transcription.delta', delta: '你好' });
  voice({ type: 'dv.input.transcription.completed', transcript: '你好。' });
  voice({ type: 'dv.output.text.delta', delta: '你好，' });
  voice({ type: 'dv.output.text.delta', delta: '有什么可以帮你？' });
  voice({ type: 'dv.input.transcription.started' });
  voice({ type: 'dv.input.transcription.delta', delta: '谢谢' });

  assert.deepEqual(
    hook.result.current.messages.map((message) => [message.role, message.text]),
    [['user', '你好。'], ['assistant', '你好，有什么可以帮你？'], ['user', '谢谢']],
  );
});
