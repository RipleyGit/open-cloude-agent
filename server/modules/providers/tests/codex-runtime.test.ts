import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Codex } from '@openai/codex-sdk';
import type { Thread, ThreadOptions } from '@openai/codex-sdk';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import type { ProviderRuntimeContext } from '@/shared/index.js';

for (const resumed of [false, true]) {
  for (const permissionMode of [undefined, 'default', 'unknown', 'acceptEdits', 'bypassPermissions']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with supported permissions (${permissionMode ?? 'omitted'})`, async (t) => {
      let capturedOptions: ThreadOptions | undefined;
      let capturedPrompt: unknown;
      const messages: unknown[] = [];
      const thread = {
        id: 'native-thread',
        async runStreamed(prompt: unknown) {
          capturedPrompt = prompt;
          return { events: (async function* () {
            yield { type: 'thread.started', thread_id: 'native-thread' };
          })() };
        },
      } as unknown as Thread;

      const start = t.mock.method(Codex.prototype, 'startThread', (options?: ThreadOptions) => {
        capturedOptions = options;
        return thread;
      });
      const resume = t.mock.method(Codex.prototype, 'resumeThread', (id: string, options?: ThreadOptions) => {
        assert.equal(id, 'native-thread');
        capturedOptions = options;
        return thread;
      });
      const context: ProviderRuntimeContext = {
        resolveProviderSessionId: () => resumed ? 'native-thread' : null,
        resolveResumeModel: async () => 'test-model',
        getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
        normalizeMessage: () => [],
        isProviderInstalled: async () => true,
      };

      await codexRuntime.run('hey there', {
        sessionId: resumed ? 'app-session' : undefined,
        permissionMode,
        cwd: process.cwd(),
      }, { isWebSocketWriter: true, send: (message) => messages.push(message) }, context);

      assert.equal(start.mock.callCount(), resumed ? 0 : 1);
      assert.equal(resume.mock.callCount(), resumed ? 1 : 0);
      assert.equal(capturedPrompt, 'hey there');
      assert.equal(capturedOptions?.sandboxMode, permissionMode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write');
      assert.equal(capturedOptions?.approvalPolicy, permissionMode === 'acceptEdits' || permissionMode === 'bypassPermissions' ? 'never' : 'on-request');
      assert.ok(messages.some((message: any) => message.kind === 'complete' && message.exitCode === 0));
      assert.ok(!messages.some((message: any) => message.kind === 'error'));
    });
  }
}

for (const command of ['', '  \n\t']) {
  test(`Codex supplies a prompt for an image-only turn (${JSON.stringify(command)})`, async (t) => {
    let capturedPrompt: unknown;
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    const thread = {
      id: 'native-thread',
      async runStreamed(prompt: unknown) {
        capturedPrompt = prompt;
        return { events: (async function* () {
          yield { type: 'thread.started', thread_id: 'native-thread' };
        })() };
      },
    } as unknown as Thread;

    t.mock.method(Codex.prototype, 'startThread', () => thread);
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => 'test-model',
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
    };

    await codexRuntime.run(command, {
      cwd: process.cwd(),
      images: [{ path: imagePath, mimeType: 'image/png' }],
    }, { isWebSocketWriter: true, send: () => {} }, context);

    assert.deepEqual(capturedPrompt, [
      { type: 'text', text: 'Please analyze the attached image(s).' },
      { type: 'local_image', path: imagePath },
    ]);
  });
}

const LOCKED_THREAD_ERROR = [
  'Codex Exec exited with code 1: Reading prompt from stdin...',
  '\u001b[2m2026-11-30T10:24:10.675425Z\u001b[0m \u001b[31mERROR\u001b[0m \u001b[2mcodex_core::session::session\u001b[0m: failed to initialize thread persistence: thread-store conflict: thread native-thread already has an active writer',
  'Error: thread/resume: thread/resume failed: thread native-thread already has an active writer (code -32600)',
].join('\n');

/** Writes a Codex rollout whose session_meta says which client created it. */
async function writeRollout(dir: string, source: string | null): Promise<string> {
  const file = path.join(dir, 'rollout-test.jsonl');
  const payload = { id: 'native-thread', cwd: dir, ...(source ? { source } : {}) };
  await writeFile(file, `${JSON.stringify({ type: 'session_meta', payload })}\n`);
  return file;
}

test('Codex forks a thread another client owns and answers in the copy', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-locked-vscode-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jsonlPath = await writeRollout(dir, 'vscode');

  const lockedThread = {
    id: 'native-thread',
    async runStreamed() {
      throw new Error(LOCKED_THREAD_ERROR);
    },
  } as unknown as Thread;
  let forkedPrompt: unknown;
  const forkedThread = {
    id: 'forked-thread',
    async runStreamed(prompt: unknown) {
      forkedPrompt = prompt;
      return { events: (async function* () {
        yield { type: 'thread.started', thread_id: 'forked-thread' };
        yield { type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'pong from fork' } };
      })() };
    },
  } as unknown as Thread;

  // First attempt opens the locked thread; the retry must resume the fork
  // instead of reopening the thread another client owns.
  const resume = t.mock.method(Codex.prototype, 'resumeThread', (id: string) => (
    id === 'native-thread' ? lockedThread : forkedThread
  ));
  const fork = t.mock.method(codexAppServer, 'forkThread', async (input: { threadId: string }) => {
    assert.equal(input.threadId, 'native-thread');
    return { threadId: 'forked-thread', path: path.join(dir, 'rollout-forked.jsonl') };
  });

  const persisted: unknown[] = [];
  const messages: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => 'native-thread',
    resolveProviderJsonlPath: () => jsonlPath,
    persistThreadFork: (sessionId, record) => persisted.push({ sessionId, ...record }),
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw: any, normalizedSessionId: string | null) => raw.itemType === 'agent_message'
      ? [{
        kind: 'text',
        role: 'assistant',
        content: raw.message.content,
        id: 'msg-1',
        sessionId: normalizedSessionId ?? '',
        timestamp: new Date().toISOString(),
        provider: 'codex',
      } as any]
      : [],
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey there', { sessionId: 'app-session' }, {
    isWebSocketWriter: true,
    send: (message) => messages.push(message),
  }, context);

  assert.equal(fork.mock.callCount(), 1);
  assert.equal(resume.mock.callCount(), 2);
  assert.equal(resume.mock.calls[0].arguments[0], 'native-thread');
  assert.equal(resume.mock.calls[1].arguments[0], 'forked-thread');
  assert.equal(forkedPrompt, 'hey there');
  assert.deepEqual(persisted, [{
    sessionId: 'app-session',
    fromProviderSessionId: 'native-thread',
    providerSessionId: 'forked-thread',
    jsonlPath: path.join(dir, 'rollout-forked.jsonl'),
  }]);
  assert.ok(messages.some((message) => message.kind === 'text' && message.content === 'pong from fork'));
  assert.ok(messages.some((message) => message.kind === 'complete' && message.exitCode === 0));
  assert.ok(!messages.some((message) => message.kind === 'error'));
});

test('Codex does not fork a thread it created that a later client locked', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-locked-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jsonlPath = await writeRollout(dir, null);

  const thread = {
    id: 'native-thread',
    async runStreamed() {
      throw new Error(LOCKED_THREAD_ERROR);
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'resumeThread', () => thread);
  const fork = t.mock.method(codexAppServer, 'forkThread', async () => {
    throw new Error('must not fork');
  });

  const persisted: unknown[] = [];
  const messages: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => 'native-thread',
    resolveProviderJsonlPath: () => jsonlPath,
    persistThreadFork: (sessionId, record) => persisted.push({ sessionId, ...record }),
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey there', { sessionId: 'app-session' }, {
    isWebSocketWriter: true,
    send: (message) => messages.push(message),
  }, context);

  assert.equal(fork.mock.callCount(), 0);
  assert.deepEqual(persisted, []);
  const error = messages.find((message) => message.kind === 'error');
  assert.ok(error);
  assert.match(error.content, /another Codex CLI session/);
  assert.ok(!error.content.includes('\u001b'));
  assert.ok(!error.content.includes('Codex Exec exited'));
  assert.ok(messages.some((message) => message.kind === 'complete' && message.exitCode === 1));
});

test('Codex reports the lock when the thread cannot be forked', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-locked-nofork-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const jsonlPath = await writeRollout(dir, 'vscode');

  const thread = {
    id: 'native-thread',
    async runStreamed() {
      throw new Error(LOCKED_THREAD_ERROR);
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'resumeThread', () => thread);
  t.mock.method(codexAppServer, 'forkThread', async () => {
    throw new Error('fork failed');
  });

  const messages: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => 'native-thread',
    resolveProviderJsonlPath: () => jsonlPath,
    persistThreadFork: () => {},
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey there', { sessionId: 'app-session' }, {
    isWebSocketWriter: true,
    send: (message) => messages.push(message),
  }, context);

  const error = messages.find((message) => message.kind === 'error');
  assert.ok(error);
  assert.match(error.content, /VS Code extension/);
  assert.ok(messages.some((message) => message.kind === 'complete' && message.exitCode === 1));
});

test('Codex strips terminal styling from other startup failures', async (t) => {
  const thread = {
    id: 'native-thread',
    async runStreamed() {
      throw new Error('Codex Exec exited with code 1: \u001b[31mERROR\u001b[0m model provider rejected the request');
    },
  } as unknown as Thread;

  t.mock.method(Codex.prototype, 'startThread', () => thread);
  const messages: any[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  };

  await codexRuntime.run('hey there', {}, {
    isWebSocketWriter: true,
    send: (message) => messages.push(message),
  }, context);

  const error = messages.find((message) => message.kind === 'error');
  assert.ok(error);
  assert.equal(error.content, 'Codex Exec exited with code 1: ERROR model provider rejected the request');
});
