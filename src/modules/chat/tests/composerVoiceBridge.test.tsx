import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { resetChatDrafts } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * The 对话 overlay sends spoken tasks through the composer's voice bridge.
 * They must reach the selected session like a typed message, without wiping
 * what the user had typed, and never go to a running or missing session.
 */

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

const SESSION: ProjectSession = { id: 'session-voice' };

vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      commands: { list: () => okJson({ success: true, commands: [] }) },
      providers: { skills: () => okJson({ success: true, skills: [] }) },
      files: { search: () => okJson({ success: true, files: [] }) },
      getFiles: () => okJson({ success: true, data: [] }),
    },
  };
});

const renderComposer = (
  sendMessage: ReturnType<typeof vi.fn>,
  { session = SESSION, isLoading = false }: { session?: ProjectSession | null; isLoading?: boolean } = {},
) => renderHook(
  () => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: session?.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage,
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
  }),
);

beforeEach(() => {
  localStorage.clear();
  resetChatDrafts();
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('a spoken task is sent to the selected session and keeps the typed draft', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage);
  await act(async () => {
    view.result.current.setInput('half-typed note');
  });

  let sent = false;
  await act(async () => {
    sent = await view.result.current.voiceAgentBridge.submit('/help 看看 git 状态');
  });

  assert.equal(sent, true);
  assert.equal(sendMessage.mock.calls.length, 1);
  const frame = sendMessage.mock.calls[0][0];
  assert.equal(frame.type, 'chat.send');
  assert.equal(frame.sessionId, 'session-voice');
  assert.equal(frame.content, '/help 看看 git 状态', 'spoken text is never run as a slash command');
  assert.equal(view.result.current.input, 'half-typed note');
  assert.equal(view.result.current.voiceAgentBridge.getSessionId(), 'session-voice');
});

test('nothing is sent without a selected session or while it runs', async () => {
  const sendMessage = vi.fn();
  const noSession = renderComposer(sendMessage, { session: null });
  const running = renderComposer(sendMessage, { isLoading: true });

  await act(async () => {
    assert.equal(await noSession.result.current.voiceAgentBridge.submit('x'), false);
    assert.equal(await running.result.current.voiceAgentBridge.submit('x'), false);
  });
  assert.equal(running.result.current.voiceAgentBridge.isSessionBusy(), true);
  assert.equal(sendMessage.mock.calls.length, 0);
});

test('a voice permission answer is never remembered', async () => {
  const sendMessage = vi.fn();
  const view = renderComposer(sendMessage);
  act(() => view.result.current.voiceAgentBridge.respondPermission('req-1', true));
  assert.deepEqual(sendMessage.mock.calls[0][0], {
    type: 'chat.permission-response',
    requestId: 'req-1',
    allow: true,
    updatedInput: undefined,
    message: undefined,
    rememberEntry: undefined,
  });
});
