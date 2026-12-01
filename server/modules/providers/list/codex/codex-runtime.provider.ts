/**
 * OpenAI Codex SDK Integration
 * =============================
 *
 * This module provides integration with the OpenAI Codex SDK for non-interactive
 * chat sessions. It mirrors the Claude runtime adapter for consistency.
 *
 * ## Usage
 *
 * - codexRuntime.run(command, options, writer, context) - Execute a streamed prompt
 * - codexRuntime.abort(sessionId) - Cancel an active session
 */

import { open } from 'node:fs/promises';

import { Codex } from '@openai/codex-sdk';
import type { ModelReasoningEffort, Thread, ThreadOptions } from '@openai/codex-sdk';

import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';

import {
  appendFilesInputTag,
  buildCodexInputItems,
  normalizeImageDescriptors,
  stripAnsiSequences,
  isCodexThreadWriterConflict,
  describeCodexThreadWriterOwner,
  describeCodexThreadWriterConflict,
  createCompleteMessage,
  createNormalizedMessage,
} from '@/shared/index.js';
import type { CodexThreadWriterOwner } from '@/shared/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';

// The orchestrator is untyped JS, so TS infers `sessionId?: null | undefined`
// from its default parameter. These wrappers widen the two call shapes this
// runtime uses to the `string | null` ids it actually carries.
const notifyFailure = notifyRunFailed as (input: {
  userId: string | number | null;
  provider: string;
  sessionId?: string | null;
  error: unknown;
  sessionName?: string | null;
}) => void;
const notifyStopped = notifyRunStopped as (input: {
  userId: string | number | null;
  provider: string;
  sessionId?: string | null;
  stopReason?: string;
  sessionName?: string | null;
}) => void;
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/index.js';

type ActiveCodexSession = {
  thread: Thread;
  codex: Codex;
  status: 'running' | 'aborted' | 'completed';
  abortController: AbortController;
  startedAt: string;
};

const activeCodexSessions = new Map<string, ActiveCodexSession>();

// Codex CLI requires non-whitespace stdin even when --image arguments are
// present, so attachment-only turns need a small text instruction.
const CODEX_IMAGE_ONLY_PROMPT = 'Please analyze the attached image(s).';

/**
 * Item types whose in-flight updates are worth showing. These are the ones a
 * user waits on — a shell command's output, an MCP call, and the running plan.
 */
const PROGRESSIVE_CODEX_ITEM_TYPES = new Set(['command_execution', 'mcp_tool_call', 'todo_list']);

function readUsageNumber(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function extractCodexTokenBudget(event: AnyRecord) {
  const info = event?.info || event?.payload?.info || event?.usage?.info;
  const usage = info?.total_token_usage || event?.usage?.total_token_usage || event?.usage;
  if (!usage || typeof usage !== 'object') {
    return null;
  }

  const inputTokens = readUsageNumber(usage.input_tokens);
  const outputTokens = readUsageNumber(usage.output_tokens);
  const used = readUsageNumber(usage.total_tokens) || inputTokens + outputTokens;

  return {
    used,
    total: readUsageNumber(info?.model_context_window || event?.usage?.model_context_window) || 200000,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Transform Codex SDK event to WebSocket message format
 * @param {object} event - SDK event
 * @returns {object} - Transformed event for WebSocket
 */
function transformCodexEvent(event: AnyRecord): AnyRecord {
  // Map SDK event types to a consistent format
  switch (event.type) {
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      const item = event.item;
      if (!item) {
        return { type: event.type, item: null };
      }

      // `itemId` is the SDK's stable per-item id. Carrying it through means an
      // in-progress row and its later completion normalize to the same message
      // id, so the client updates one transcript entry instead of appending a
      // new one for every progress tick.
      switch (item.type) {
        case 'agent_message':
          return {
            type: 'item',
            itemType: 'agent_message',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text
            }
          };

        case 'reasoning':
          return {
            type: 'item',
            itemType: 'reasoning',
            itemId: item.id,
            message: {
              role: 'assistant',
              content: item.text,
              isReasoning: true
            }
          };

        case 'command_execution':
          return {
            type: 'item',
            itemType: 'command_execution',
            itemId: item.id,
            command: item.command,
            output: item.aggregated_output,
            exitCode: item.exit_code,
            status: item.status
          };

        case 'file_change':
          return {
            type: 'item',
            itemType: 'file_change',
            itemId: item.id,
            changes: item.changes,
            status: item.status
          };

        case 'mcp_tool_call':
          return {
            type: 'item',
            itemType: 'mcp_tool_call',
            itemId: item.id,
            server: item.server,
            tool: item.tool,
            arguments: item.arguments,
            result: item.result,
            error: item.error,
            status: item.status
          };

        case 'web_search':
          return {
            type: 'item',
            itemType: 'web_search',
            itemId: item.id,
            query: item.query
          };

        case 'todo_list':
          return {
            type: 'item',
            itemType: 'todo_list',
            itemId: item.id,
            items: item.items
          };

        case 'error':
          return {
            type: 'item',
            itemType: 'error',
            itemId: item.id,
            message: {
              role: 'error',
              content: item.message
            }
          };

        default:
          return {
            type: 'item',
            itemType: item.type,
            itemId: item.id,
            item: item
          };
      }

    case 'turn.started':
      return {
        type: 'turn_started'
      };

    case 'turn.completed':
      return {
        type: 'turn_complete',
        usage: event.usage
      };

    case 'turn.failed':
      return {
        type: 'turn_failed',
        error: event.error
      };

    case 'thread.started':
      return {
        type: 'thread_started',
        threadId: event.thread_id || event.id
      };

    case 'error':
      return {
        type: 'error',
        message: event.message
      };

    default:
      return {
        type: event.type,
        data: event
      };
  }
}

/**
 * Map permission mode to Codex SDK options
 * @param {string} permissionMode - 'default', 'acceptEdits', or 'bypassPermissions'
 * @returns {object} - { sandboxMode, approvalPolicy }
 */
function mapPermissionModeToCodexOptions(permissionMode: string): Pick<ThreadOptions, 'sandboxMode' | 'approvalPolicy'> {
  switch (permissionMode) {
    case 'acceptEdits':
      return {
        sandboxMode: 'workspace-write',
        approvalPolicy: 'never'
      };
    case 'bypassPermissions':
      return {
        sandboxMode: 'danger-full-access',
        approvalPolicy: 'never'
      };
    case 'default':
    default:
      return {
        sandboxMode: 'workspace-write',
        // Current Codex CLI versions reject the retired `untrusted` policy.
        // Keep sandboxing enabled; exec cannot grant interactive approval requests.
        approvalPolicy: 'on-request'
      };
  }
}

/**
 * Turns a Codex SDK run failure into text worth putting in the transcript.
 *
 * The SDK folds the whole child stderr into the thrown message, so the raw
 * value is a CLI log dump with ANSI styling rather than an explanation. A
 * writer conflict only reaches here when the session could not be moved onto a
 * fork of the locked thread (see the fork fallback in `queryCodex`), so the
 * text describes the original conversation. The server log still receives the
 * untouched error for diagnosis.
 */
function describeCodexRunError(error: Error, writerOwner: CodexThreadWriterOwner): string {
  const message = stripAnsiSequences(error.message).trim();
  return isCodexThreadWriterConflict(error)
    ? describeCodexThreadWriterConflict(writerOwner)
    : message;
}

/**
 * Reads the `session_meta` header Codex writes as the first line of a rollout.
 *
 * Returns `null` when the file cannot be read or does not start with a session
 * header, which callers treat as an unknown thread rather than an error: the
 * header only decides how to describe a locked thread, not whether it is one.
 */
async function readCodexRolloutMeta(jsonlPath: string | null | undefined): Promise<AnyRecord | null> {
  if (!jsonlPath) {
    return null;
  }
  try {
    const handle = await open(jsonlPath, 'r');
    try {
      const buffer = Buffer.alloc(16 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0] ?? '';
      const parsed = JSON.parse(firstLine) as AnyRecord;
      return parsed?.type === 'session_meta' && parsed.payload && typeof parsed.payload === 'object'
        ? parsed.payload as AnyRecord
        : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * One Codex turn: builds a thread (resuming `providerSessionId` when set, else
 * starting a fresh one), streams it to `ws`, and reports the terminal state.
 *
 * Split out of `queryCodex` so the writer-conflict fallback can run the same
 * turn a second time against a fork. Everything a single attempt owns lives
 * here: the SDK client, the abort controller, the captured thread id and the
 * active-session registration.
 */
async function runCodexThread(input: {
  command: string;
  ws: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  sessionId: string | null;
  sessionSummary?: string;
  providerSessionId: string | null;
  workingDirectory: string;
  resolvedModel?: string;
  resolvedEffort?: ModelReasoningEffort;
  sandboxMode: ThreadOptions['sandboxMode'];
  approvalPolicy: ThreadOptions['approvalPolicy'];
  images: unknown;
  files: unknown;
}): Promise<void> {
  const {
    command,
    ws,
    context,
    sessionId,
    sessionSummary,
    providerSessionId,
    workingDirectory,
    resolvedModel,
    resolvedEffort,
    sandboxMode,
    approvalPolicy,
    images,
    files,
  } = input;

  let codex: Codex;
  let thread: Thread;
  // Provider-native thread id (starts as the resume id, or is captured from
  // the stream for brand-new sessions).
  let capturedSessionId = providerSessionId;
  let sessionCreatedSent = false;
  let terminalFailure: { message: string } | null = null;
  // Codex surfaces API failures as streamed error items/turn.failed events, and
  // then the SDK also throws "Codex Exec exited with code N: <stderr>" once the
  // process dies. Showing both means the rendered error is followed by a raw
  // stderr dump of unrelated CLI log lines, so the thrown wrapper is dropped
  // when the stream already reported the failure.
  let errorSurfaced = false;
  const abortController = new AbortController();
  // Session-map key: the app session id when the caller supplied one, else
  // the provider-native thread id once captured (legacy/direct API callers).
  const sessionKey = () => sessionId || capturedSessionId || null;

  try {
    codex = new Codex();

    const threadOptions: ThreadOptions = {
      workingDirectory,
      skipGitRepoCheck: true,
      sandboxMode,
      approvalPolicy,
      model: resolvedModel,
      modelReasoningEffort: resolvedEffort,
    };

    if (providerSessionId) {
      thread = codex.resumeThread(providerSessionId, threadOptions);
    } else {
      thread = codex.startThread(threadOptions);
    }

    const registerSession = (id: string | null) => {
      if (!id) {
        return;
      }
      activeCodexSessions.set(id, {
        thread,
        codex,
        status: 'running',
        abortController,
        startedAt: new Date().toISOString()
      });
    };

    if (sessionKey()) {
      registerSession(sessionKey());
    }

    // Execute with streaming. Turns with image attachments send structured
    // input items so Codex reads the images from their local asset paths.
    const promptWithFiles = appendFilesInputTag(command, files);
    const normalizedImages = normalizeImageDescriptors(images);
    const promptWithImageFallback = !promptWithFiles.trim() && normalizedImages.length > 0
      ? CODEX_IMAGE_ONLY_PROMPT
      : promptWithFiles;
    const turnInput = normalizedImages.length > 0
      ? buildCodexInputItems(promptWithImageFallback, normalizedImages, workingDirectory)
      : promptWithFiles;
    const streamedTurn = await thread.runStreamed(turnInput, {
      signal: abortController.signal
    });

    for await (const event of streamedTurn.events) {
      // Capture thread/session id lazily from the stream (Codex emits this asynchronously).
      if (event.type === 'thread.started') {
        const discoveredSessionId = event.thread_id || null;
        if (discoveredSessionId && !capturedSessionId) {
          capturedSessionId = discoveredSessionId;
          registerSession(sessionKey());

          if (ws.setSessionId && typeof ws.setSessionId === 'function') {
            ws.setSessionId(capturedSessionId);
          }

          if (!providerSessionId && !sessionCreatedSent) {
            sessionCreatedSent = true;
            sendMessage(ws, createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'codex' }));
          }
        }
      }

      // Check if session was aborted
      if (abortController.signal.aborted) {
        break;
      }
      if (sessionKey()) {
        const session = activeCodexSessions.get(sessionKey() || '');
        if (session?.status === 'aborted') {
          break;
        }
      }

      // Progress events used to be dropped, so a long shell command or a
      // growing plan showed nothing until it finished. They are forwarded now;
      // every item carries a stable id, so the client replaces the row it
      // already has rather than stacking a new one per tick. Text items are
      // still skipped mid-flight because assistant prose arrives through the
      // separate streaming path.
      if (
        (event.type === 'item.started' || event.type === 'item.updated')
        && !PROGRESSIVE_CODEX_ITEM_TYPES.has(event.item?.type)
      ) {
        continue;
      }

      const transformed = transformCodexEvent(event);
      if (transformed.type === 'error' || transformed.itemType === 'error') {
        errorSurfaced = true;
      }

      // Normalize the transformed event into NormalizedMessage(s) via adapter
      const normalizedMsgs = context.normalizeMessage(transformed, capturedSessionId || sessionId || null);
      for (const msg of normalizedMsgs) {
        sendMessage(ws, msg);
      }

      if (event.type === 'turn.failed' && !terminalFailure) {
        terminalFailure = event.error || new Error('Turn failed');
        errorSurfaced = true;
        // Notifications are app-facing, so they carry the app session id.
        const failure = terminalFailure;
        notifyFailure({
          userId: ws?.userId || null,
          provider: 'codex',
          ...(sessionId || capturedSessionId ? { sessionId: sessionId || capturedSessionId } : {}),
          ...(sessionSummary ? { sessionName: sessionSummary } : {}),
          error: failure
        });
      }

      // Extract and send token usage if available (normalized to match Claude format)
      if (event.type === 'turn.completed') {
        const tokenBudget = extractCodexTokenBudget(event);
        if (tokenBudget) {
          sendMessage(ws, createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget, sessionId: capturedSessionId || sessionId || null, provider: 'codex' }));
        }
      }
    }

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session.
    const runSession = activeCodexSessions.get(sessionKey() || '');
    const runAborted = runSession?.status === 'aborted' || abortController.signal.aborted;
    if (!runAborted) {
      sendMessage(ws, createCompleteMessage({
        provider: 'codex',
        sessionId: capturedSessionId || sessionId || null,
        actualSessionId: capturedSessionId || thread.id || sessionId || null,
        exitCode: terminalFailure ? 1 : 0,
      }));
      if (!terminalFailure) {
        notifyStopped({
          userId: ws?.userId || null,
          provider: 'codex',
          ...(sessionId || capturedSessionId ? { sessionId: sessionId || capturedSessionId } : {}),
          ...(sessionSummary ? { sessionName: sessionSummary } : {}),
          stopReason: 'completed'
        });
      }
    }

  } catch (error) {
    // The active-session entry is cleaned up even on the failure path: a
    // resume that never began (a locked thread) leaves no thread to abort.
    activeCodexSessions.delete(sessionKey() || '');
    throw error;
  }
}

/**
 * Executes one Codex turn, recovering from a thread another client is driving.
 *
 * Codex grants a thread to a single writer. When this app imports a session it
 * did not create — the Codex VS Code extension keeps its thread's write lock
 * for as long as that thread is open in the IDE — resuming it is refused for
 * as long as the other client holds it, and no retry from here can succeed.
 * Rather than fail, the thread is forked into one this app owns and the same
 * turn runs against the copy, so the user gets an answer without leaving the
 * app. The session row follows the copy (`persistThreadFork`), which keeps the
 * earlier conversation and its history intact.
 *
 * The fallback only applies to a thread that other client created. A thread
 * this app created is locked only because someone opened it elsewhere
 * afterwards; silently branching that would hide the situation instead of
 * letting the user close the other window.
 *
 * @param {string} command - The prompt to send
 * @param {object} options - Options including cwd, sessionId, model, permissionMode
 * @param {WebSocket|object} ws - WebSocket connection or response writer
 */
async function queryCodex(
  command: string,
  options: AnyRecord = {},
  ws: ProviderRuntimeWriter,
  context: ProviderRuntimeContext,
) {
  const {
    sessionId,
    sessionSummary,
    cwd,
    projectPath,
    model,
    effort,
    images,
    files,
    permissionMode = 'default'
  } = options;

  // Callers pass the stable app session id; the SDK resumes threads with the
  // provider-native id recorded on the session row.
  const providerSessionId = context.resolveProviderSessionId(sessionId);

  const resolvedModel = await context.resolveResumeModel(sessionId, model);

  const workingDirectory = cwd || projectPath || process.cwd();
  const { sandboxMode, approvalPolicy } = mapPermissionModeToCodexOptions(permissionMode);
  const catalog = await context.getProviderModels();
  const selectedModel = catalog.OPTIONS.find((option) => option.value === resolvedModel) || null;
  const allowedEfforts = selectedModel?.effort?.values?.map((value) => value.value) || [];
  const resolvedEffort = typeof effort === 'string' && effort !== 'default' && allowedEfforts.includes(effort)
    ? effort as ModelReasoningEffort
    : undefined;

  // Both the turn and, when needed, the fork describe themselves with the same
  // per-turn inputs; group them so the two attempts cannot drift apart.
  const turnInput = {
    command,
    ws,
    context,
    sessionId,
    sessionSummary,
    workingDirectory,
    resolvedModel,
    resolvedEffort,
    sandboxMode,
    approvalPolicy,
    images,
    files,
  };

  try {
    await runCodexThread({ ...turnInput, providerSessionId });
  } catch (error) {
    const runError = error instanceof Error ? error : new Error(String(error));
    const aborted =
      runError.name === 'AbortError' ||
      runError.message.toLowerCase().includes('aborted');

    if (aborted || !isCodexThreadWriterConflict(runError)) {
      await reportCodexRunFailure({ error, runError, ws, context, sessionId, sessionSummary });
      return;
    }

    console.error('[Codex] Thread is locked by another writer:', error);

    const forkedThreadId = await forkLockedCodexThread({
      providerSessionId,
      projectPath: workingDirectory,
      persistThreadFork: context.persistThreadFork,
      sessionId,
    });

    if (!forkedThreadId) {
      const sourceMeta = await readCodexRolloutMeta(context.resolveProviderJsonlPath?.(sessionId));
      await reportCodexRunFailure({
        error,
        runError,
        ws,
        context,
        sessionId,
        sessionSummary,
        writerOwner: describeCodexThreadWriterOwner(sourceMeta),
      });
      return;
    }

    await runCodexThread({ ...turnInput, providerSessionId: forkedThreadId });
  } finally {
    // Update session status
    if (sessionId || providerSessionId) {
      const session = activeCodexSessions.get(sessionId || providerSessionId || '');
      if (session) {
        session.status = session.status === 'aborted' ? 'aborted' : 'completed';
      }
    }
  }
}

/**
 * Reports a turn that could not run: one `error` frame describing the cause,
 * the terminal `complete` that ends the client's run, and the run-failure
 * notification.
 *
 * The SDK folds the whole child stderr into the error message, so a CLI log
 * dump with ANSI styling would otherwise land in the transcript. A writer
 * conflict only reaches here when the session could not be moved onto a fork
 * of the locked thread, and its text names the client that holds the lock. The
 * server log still receives the untouched error for diagnosis.
 */
async function reportCodexRunFailure(input: {
  error: unknown;
  runError: Error;
  ws: ProviderRuntimeWriter;
  context: ProviderRuntimeContext;
  sessionId: string | null;
  sessionSummary?: string;
  writerOwner?: CodexThreadWriterOwner;
}): Promise<void> {
  const { error, runError, ws, context, sessionId, sessionSummary, writerOwner } = input;
  console.error('[Codex] Error:', error);

  const message = stripAnsiSequences(runError.message).trim();
  const installed = await context.isProviderInstalled();
  const content = !installed
    ? 'Codex CLI is not configured. Please set up authentication first.'
    : isCodexThreadWriterConflict(runError) && writerOwner
      ? describeCodexThreadWriterConflict(writerOwner)
      : message;

  sendMessage(ws, createNormalizedMessage({ kind: 'error', content, sessionId, provider: 'codex' }));
  sendMessage(ws, createCompleteMessage({
    provider: 'codex',
    sessionId,
    exitCode: 1,
  }));
  notifyFailure({
    userId: ws?.userId || null,
    provider: 'codex',
    ...(sessionId ? { sessionId } : {}),
    ...(sessionSummary ? { sessionName: sessionSummary } : {}),
    error,
  });
}

/**
 * Forks a locked thread into one this app owns and moves the session onto it.
 *
 * Returns the new thread id, or `null` when a fork is not possible — a direct
 * API caller with no app session to re-point, or a fork that failed. The
 * original error is then what the caller reports, since a fork that did not
 * happen is not the user's problem to solve.
 */
async function forkLockedCodexThread(input: {
  providerSessionId: string | null;
  projectPath: string;
  sessionId: string | null;
  persistThreadFork: ProviderRuntimeContext['persistThreadFork'];
}): Promise<string | null> {
  if (!input.providerSessionId || !input.sessionId) {
    return null;
  }

  try {
    const fork = await codexAppServer.forkThread({
      threadId: input.providerSessionId,
      cwd: input.projectPath,
    });
    input.persistThreadFork?.(input.sessionId, {
      fromProviderSessionId: input.providerSessionId,
      providerSessionId: fork.threadId,
      jsonlPath: fork.path,
    });
    return fork.threadId;
  } catch (error) {
    console.error('[Codex] Could not fork the locked thread:', error);
    return null;
  }
}

/**
 * Abort an active Codex session
 * @param {string} sessionId - Session ID to abort
 * @returns {boolean} - Whether abort was successful
 */
function abortCodexSession(sessionId: string) {
  const session = activeCodexSessions.get(sessionId);

  if (!session) {
    return false;
  }

  session.status = 'aborted';
  try {
    session.abortController?.abort();
  } catch (error) {
    console.warn(`[Codex] Failed to abort session ${sessionId}:`, error);
  }

  return true;
}

/** Used by the providers module's CodexProvider to run and abort SDK turns. */
export const codexRuntime = {
  run: queryCodex,
  abort: abortCodexSession,
};

/**
 * Helper to send message via WebSocket or writer
 * @param {WebSocket|object} ws - WebSocket or response writer
 * @param {object} data - Data to send
 */
function sendMessage(ws: ProviderRuntimeWriter, data: unknown) {
  try {
    if (ws.isWebSocketWriter) {
      // The gateway writer handles stringification
      ws.send(data);
    } else if (typeof ws.send === 'function') {
      // Raw WebSocket - stringify here
      ws.send(JSON.stringify(data));
    }
  } catch (error) {
    console.error('[Codex] Error sending message:', error);
  }
}

// Clean up old completed sessions periodically
const completedSessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  const maxAge = 30 * 60 * 1000; // 30 minutes

  for (const [id, session] of activeCodexSessions.entries()) {
    if (session.status !== 'running') {
      const startedAt = new Date(session.startedAt).getTime();
      if (now - startedAt > maxAge) {
        activeCodexSessions.delete(id);
      }
    }
  }
}, 5 * 60 * 1000); // Every 5 minutes

// Runtime cleanup should not keep focused tests or one-off scripts alive after
// their provider work has completed.
completedSessionCleanupTimer.unref?.();
