import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import type { VoiceAgentBridge } from '@/shared/types';

const socket = vi.hoisted(() => ({ listeners: new Set<(event: unknown) => void>() }));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (event: unknown) => void) => {
      socket.listeners.add(listener);
      return () => socket.listeners.delete(listener);
    },
  }),
}));

const { toSpokenText, useVoiceAgentRelay } = await import('@/modules/doubao-voice/hooks/useVoiceAgentRelay');

type Harness = ReturnType<typeof setup>;

function setup({ sessionId = 's1', replyCharLimit = 100 }: { sessionId?: string | null; replyCharLimit?: number } = {}) {
  const submitted: string[] = [];
  const permissions: Array<[string, boolean]> = [];
  const results: Array<{ callId: string; value: Record<string, unknown> }> = [];
  let busy = false;
  const bridge: VoiceAgentBridge = {
    getSessionId: () => sessionId,
    isSessionBusy: () => busy,
    submit: async (text) => {
      submitted.push(text);
      return true;
    },
    respondPermission: (requestId, allow) => permissions.push([requestId, allow]),
  };
  const agentBridgeRef = { current: bridge };
  const hook = renderHook(() => useVoiceAgentRelay({
    agentBridgeRef,
    sendToolResult: (callId, output) => results.push({ callId, value: JSON.parse(output) as Record<string, unknown> }),
    replyCharLimit,
  }));
  return {
    hook,
    submitted,
    permissions,
    results,
    setBusy: (value: boolean) => { busy = value; },
  };
}

async function call(harness: Harness, callId: string, name: string, args: Record<string, unknown>) {
  await act(async () => {
    harness.hook.result.current.handleToolCalls([{ callId, name, arguments: JSON.stringify(args) }]);
  });
}

async function emit(event: Record<string, unknown>) {
  await act(async () => {
    for (const listener of socket.listeners) listener({ sessionId: 's1', ...event });
  });
}

function say(harness: Harness, text: string) {
  act(() => harness.hook.result.current.handleUserUtterance(text));
}

beforeEach(() => {
  socket.listeners.clear();
  vi.useRealTimers();
});

test('asks the user to pick a session when none is selected', async () => {
  const harness = setup({ sessionId: null });
  await call(harness, 'c1', 'ask_agent', { task: '看看 git 状态' });
  assert.deepEqual(harness.results, [{ callId: 'c1', value: { ok: false, error: '当前没有选中的聊天会话，请先在聊天里选择一个会话。' } }]);
  assert.deepEqual(harness.submitted, []);
});

test('refuses while the selected session is already running', async () => {
  const harness = setup();
  harness.setBusy(true);
  await call(harness, 'c1', 'ask_agent', { task: 'x' });
  assert.equal(harness.results[0].value.ok, false);
  assert.deepEqual(harness.submitted, []);
});

test('sends the task and answers with the final reply when the turn completes', async () => {
  const harness = setup();
  await call(harness, 'c1', 'ask_agent', { task: '看看 git 状态' });
  assert.deepEqual(harness.submitted, ['看看 git 状态']);
  assert.equal(harness.hook.result.current.activity.phase, 'running');

  await emit({ kind: 'text', role: 'assistant', content: '我先查一下。' });
  await emit({ kind: 'text', role: 'assistant', content: '子任务输出', parentToolUseId: 'tool-1' });
  await emit({ kind: 'text', role: 'assistant', content: '工作区很干净，**没有**改动。' });
  await emit({ kind: 'text', role: 'assistant', content: '别的会话', sessionId: 's2' });
  await emit({ kind: 'complete' });

  assert.deepEqual(harness.results, [{ callId: 'c1', value: { ok: true, result: '工作区很干净，没有改动。' } }]);
  assert.equal(harness.hook.result.current.activity.phase, 'idle');
});

test('a reply over the limit is summarized by the Agent before it is read', async () => {
  const harness = setup({ replyCharLimit: 20 });
  await call(harness, 'c1', 'ask_agent', { task: '解释一下' });
  await emit({ kind: 'text', role: 'assistant', content: '这是一段很长很长的回复，'.repeat(5) });
  await emit({ kind: 'complete' });

  assert.equal(harness.results.length, 0);
  assert.equal(harness.submitted.length, 2);
  assert.match(harness.submitted[1], /总结成 20 字左右/);

  await emit({ kind: 'stream_delta', content: '一共改了三个文件，' });
  await emit({ kind: 'stream_delta', content: '测试通过。' });
  await emit({ kind: 'stream_end' });
  await emit({ kind: 'complete' });
  assert.deepEqual(harness.results, [{ callId: 'c1', value: { ok: true, result: '一共改了三个文件，测试通过。' } }]);
});

test('a permission prompt is approved only after the user says yes', async () => {
  const harness = setup();
  await call(harness, 'c1', 'ask_agent', { task: '推送代码' });
  await emit({ kind: 'permission_request', requestId: 'p1', toolName: 'Bash', input: { command: 'git push' } });

  assert.deepEqual(harness.results.at(-1), { callId: 'c1', value: {
    status: 'needs_permission',
    operation: 'Bash：git push',
    instruction: '请把 operation 念给用户并询问是否同意，用户明确回答后调用 confirm_permission。',
  } });
  assert.deepEqual(harness.hook.result.current.activity, { phase: 'awaiting_permission', operation: 'Bash：git push' });

  // Doubao claims approval before the user answered.
  await call(harness, 'c2', 'confirm_permission', { approve: true });
  assert.equal(harness.results.at(-1)?.value.ok, false);
  assert.deepEqual(harness.permissions, []);

  say(harness, '不同意');
  await call(harness, 'c3', 'confirm_permission', { approve: true });
  assert.deepEqual(harness.permissions, [], 'a refusal never approves');

  await new Promise((resolve) => setTimeout(resolve, 2));
  say(harness, '同意，推吧');
  await call(harness, 'c4', 'confirm_permission', { approve: true });
  assert.deepEqual(harness.permissions, [['p1', true]]);

  await emit({ kind: 'text', role: 'assistant', content: '已推送。' });
  await emit({ kind: 'complete' });
  assert.deepEqual(harness.results.at(-1), { callId: 'c4', value: { ok: true, result: '已推送。' } });
});

test('a denial is passed on without needing a spoken yes', async () => {
  const harness = setup();
  await call(harness, 'c1', 'ask_agent', { task: '删除文件' });
  await emit({ kind: 'permission_request', requestId: 'p1', toolName: 'Bash', input: { command: 'rm a.txt' } });
  await call(harness, 'c2', 'confirm_permission', { approve: false });
  assert.deepEqual(harness.permissions, [['p1', false]]);
});

test('hanging up stops waiting for the Agent', async () => {
  const harness = setup();
  await call(harness, 'c1', 'ask_agent', { task: 'x' });
  act(() => harness.hook.result.current.reset());
  await emit({ kind: 'complete' });
  assert.deepEqual(harness.results, []);
});

test('spoken text drops code blocks and Markdown markup', () => {
  assert.equal(
    toSpokenText('## 结果\n- 修改了 `login.ts`\n```ts\nconst a = 1;\n```\n详见 [文档](http://x)'),
    '结果 修改了 login.ts （代码略） 详见 文档',
  );
});
