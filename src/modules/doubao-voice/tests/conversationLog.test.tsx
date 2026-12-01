import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

const voiceApi = vi.hoisted(() => ({
  saved: [] as Array<{ body: Record<string, unknown>; options: Record<string, unknown> }>,
  history: [] as unknown[],
  requested: [] as string[],
}));

vi.mock('@/shared/api', () => ({
  api: {
    voice: {
      recentConversations: (projectId: string) => {
        voiceApi.requested.push(projectId);
        return Promise.resolve(new Response(JSON.stringify({ conversations: voiceApi.history })));
      },
      saveConversation: (body: Record<string, unknown>, options: Record<string, unknown> = {}) => {
        voiceApi.saved.push({ body, options });
        return Promise.resolve(new Response('{}'));
      },
    },
  },
}));

const { useConversationLog } = await import('@/modules/doubao-voice/hooks/useConversationLog');

const bubble = (id: string, role: 'user' | 'assistant', text: string) => ({ id, role, text, at: 1 });

beforeEach(() => {
  voiceApi.saved.length = 0;
  voiceApi.requested.length = 0;
  voiceApi.history = [];
});

test('loads the project history when opened', async () => {
  voiceApi.history = [{ fileName: '2026-12-01_15-1.log', startedAt: '', endedAt: '', endReason: 'manual', messages: [] }];
  const { result } = renderHook(() => useConversationLog('p1'));
  await waitFor(() => assert.equal(result.current.history.length, 1));
  assert.deepEqual(voiceApi.requested, ['p1']);
});

test('saves the whole call once, keeping streamed updates and dropped bubbles', () => {
  const { result } = renderHook(() => useConversationLog('p1'));
  act(() => {
    result.current.begin();
    result.current.record([bubble('a', 'user', '你')]);
    result.current.record([bubble('a', 'user', '你好'), bubble('b', 'assistant', '在的')]);
    // The panel only keeps the newest bubbles; the log still has `a`.
    result.current.record([bubble('b', 'assistant', '在的，请说')]);
    result.current.finish('manual');
    result.current.finish('closed');
  });

  assert.equal(voiceApi.saved.length, 1);
  const { body } = voiceApi.saved[0];
  assert.equal(body.projectId, 'p1');
  assert.equal(body.endReason, 'manual');
  assert.deepEqual(body.messages, [
    { role: 'user', text: '你好', at: 1 },
    { role: 'assistant', text: '在的，请说', at: 1 },
  ]);
});

test('skips calls with no subtitles and calls that never began', () => {
  const { result } = renderHook(() => useConversationLog('p1'));
  act(() => {
    result.current.finish('error');
    result.current.begin();
    result.current.finish('error');
  });
  assert.equal(voiceApi.saved.length, 0);
});

test('an interrupted call is sent with keepalive', () => {
  const { result } = renderHook(() => useConversationLog('p1'));
  act(() => {
    result.current.begin();
    result.current.record([bubble('a', 'user', '你好')]);
    result.current.finish('interrupted', { keepalive: true });
  });
  assert.deepEqual(voiceApi.saved[0].options, { keepalive: true });
});
