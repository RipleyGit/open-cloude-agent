import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  normalizeDoubaoEvent,
  parseRealtimeClientEvent,
} from '@/modules/voice/realtime/doubao-realtime.protocol.js';

test('parses the internal session start event', () => {
  assert.deepEqual(
    parseRealtimeClientEvent({
      type: 'dv.session.start',
      requestId: 'request-1',
      config: { voice: 'voice-1', instructions: 'be concise' },
    }),
    {
      type: 'dv.session.start',
      requestId: 'request-1',
      config: { voice: 'voice-1', instructions: 'be concise' },
    },
  );
});

test('rejects unknown internal realtime events', () => {
  assert.equal(parseRealtimeClientEvent({ type: 'dv.unknown' }), null);
  assert.equal(parseRealtimeClientEvent({}), null);
});

test('normalizes session, transcription, output and completion events', () => {
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'session.created', session: { id: 'doubao-1' } }),
    { type: 'dv.session.ready', sessionId: 'doubao-1' },
  );
  assert.deepEqual(
    normalizeDoubaoEvent({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'item-1',
      delta: '你好',
    }),
    { type: 'dv.input.transcription.delta', itemId: 'item-1', delta: '你好' },
  );
  // Recognized text may arrive in `text` instead of `transcript`, as the official demo handles.
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'conversation.item.input_audio_transcription.completed', text: '看看 git 状态' }),
    { type: 'dv.input.transcription.completed', itemId: undefined, transcript: '看看 git 状态' },
  );
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'response.output_audio.delta', delta: 'AQI=' }),
    { type: 'dv.output.audio.delta', audio: 'AQI=' },
  );
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'response.done', usage: { input: 1 } }),
    { type: 'dv.response.done', usage: { input: 1 } },
  );
});

test('normalizes cancellation and errors without leaking unknown payload fields', () => {
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'response.canceled', secret: 'must-not-forward' }),
    { type: 'dv.response.canceled' },
  );
  assert.deepEqual(
    normalizeDoubaoEvent({ type: 'error', error: { code: 'bad_request', message: 'invalid audio' } }),
    {
      type: 'dv.error',
      code: 'bad_request',
      message: 'invalid audio',
      retryable: false,
    },
  );
});

test('accepts speed and loudness, clamped to the range Doubao allows', () => {
  assert.deepEqual(
    parseRealtimeClientEvent({ type: 'dv.session.start', config: { speed: 30.4, loudness: 500 } })?.config,
    { speed: 30, loudness: 100 },
  );
  assert.deepEqual(
    parseRealtimeClientEvent({ type: 'dv.session.start', config: { speed: '10', loudness: -80 } })?.config,
    { loudness: -50 },
  );
});
