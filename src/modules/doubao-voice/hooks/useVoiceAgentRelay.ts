import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

import type { DoubaoToolCall } from '@/modules/doubao-voice/hooks/useDoubaoVoiceSession';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent, VoiceAgentBridge } from '@/shared/types';

/** What the call overlay shows about the Agent task it is waiting for. */
export type VoiceAgentActivity =
  | { phase: 'idle' }
  | { phase: 'running' }
  | { phase: 'awaiting_permission'; operation: string };

type RelayOptions = {
  agentBridgeRef: RefObject<VoiceAgentBridge | null>;
  sendToolResult: (callId: string, output: string) => void;
  /** Replies longer than this (after stripping Markdown) are summarized by the Agent first. */
  replyCharLimit: number;
};

type PendingPermission = { requestId: string; operation: string; askedAt: number };

type AgentRun = {
  sessionId: string;
  /** 'summary' once the reply was too long and the Agent was asked to shorten it. */
  phase: 'task' | 'summary';
  /** The tool call Doubao is waiting on; null while it asks the user about a permission. */
  waitingCallId: string | null;
  lastText: string;
  streamText: string;
  permission: PendingPermission | null;
};

type AgentEvent = ServerEvent & {
  sessionId?: string;
  role?: string;
  content?: unknown;
  parentToolUseId?: string;
  requestId?: string;
  toolName?: string;
  input?: unknown;
};

const NO_SESSION_ERROR = '当前没有选中的聊天会话，请先在聊天里选择一个会话。';
const BUSY_ERROR = '当前会话正在执行其他任务，请等它完成后再试。';
// Checked before the affirmative list, so "不同意" is never read as "同意".
const NEGATIVE_REPLY = /不同意|不行|不要|不可以|不允许|不好|别|拒绝|取消|算了|不用/;
const AFFIRMATIVE_REPLY = /同意|确认|可以|允许|批准|没问题|好的|是的|执行|行/;
const BUSY_POLL_MS = 200;
const BUSY_WAIT_LIMIT_MS = 10_000;

/** Turns a Markdown reply into text worth reading aloud. */
export function toSpokenText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, '（代码略）')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Describes a permission prompt in a sentence Doubao can read to the user. */
function describeOperation(toolName: string, input: unknown): string {
  const fields = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const detail = [fields.command, fields.file_path, fields.path, fields.url]
    .find((value): value is string => typeof value === 'string' && value.length > 0)
    ?? (input === undefined ? '' : JSON.stringify(input));
  return `${toolName}${detail ? `：${detail.slice(0, 200)}` : ''}`;
}

function readArguments(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

const result = (value: Record<string, unknown>) => JSON.stringify(value);

/**
 * Runs the tools Doubao calls during a 对话 call against the selected chat
 * session: `ask_agent` sends the task through the composer and waits for the
 * turn to complete; `confirm_permission` answers the Agent's permission
 * prompt, but only approves after a fresh, explicit "同意/确认" from the user.
 * Used by DoubaoVoicePanel.
 */
export function useVoiceAgentRelay({ agentBridgeRef, sendToolResult, replyCharLimit }: RelayOptions) {
  const { subscribe } = useWebSocket();
  // Essential UI state: the overlay shows that the Agent is working or waiting for a permission answer.
  const [activity, setActivity] = useState<VoiceAgentActivity>({ phase: 'idle' });
  const runRef = useRef<AgentRun | null>(null);
  const lastUtteranceRef = useRef<{ text: string; at: number } | null>(null);
  const replyLimitRef = useRef(replyCharLimit);
  useEffect(() => {
    replyLimitRef.current = replyCharLimit;
  }, [replyCharLimit]);

  const answer = useCallback((callId: string | null, value: Record<string, unknown>) => {
    if (callId) sendToolResult(callId, result(value));
  }, [sendToolResult]);

  const finishRun = useCallback((value: Record<string, unknown>) => {
    const run = runRef.current;
    runRef.current = null;
    setActivity({ phase: 'idle' });
    answer(run?.waitingCallId ?? null, value);
  }, [answer]);

  // The composer only sends to an idle session, and it learns of the finished
  // turn from the same event this relay reacts to, so wait for it to settle.
  const submitWhenIdle = useCallback(async (text: string) => {
    const bridge = agentBridgeRef.current;
    if (!bridge) return false;
    const deadline = Date.now() + BUSY_WAIT_LIMIT_MS;
    while (bridge.isSessionBusy() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, BUSY_POLL_MS));
    }
    return bridge.submit(text);
  }, [agentBridgeRef]);

  const handleTurnComplete = useCallback(async (run: AgentRun) => {
    const reply = toSpokenText(run.lastText || run.streamText);
    const limit = replyLimitRef.current;
    if (run.phase === 'task' && reply.length > limit) {
      run.phase = 'summary';
      run.lastText = '';
      run.streamText = '';
      const sent = await submitWhenIdle(
        `请把你上一条回复总结成 ${limit} 字左右的口语化结论。只做总结，不要修改文件或执行命令，不要使用代码、列表和 Markdown。`,
      );
      // Without a summary, read the start of the reply rather than nothing.
      if (!sent && runRef.current === run) finishRun({ ok: true, result: reply.slice(0, limit * 2) });
      return;
    }
    finishRun({ ok: true, result: reply.slice(0, limit * 2) || 'Agent 已完成，但没有返回文字。' });
  }, [finishRun, submitWhenIdle]);

  useEffect(() => subscribe((event: ServerEvent) => {
    const run = runRef.current;
    const message = event as AgentEvent;
    if (!run || message.sessionId !== run.sessionId) return;
    switch (message.kind) {
      case 'text':
        // The final answer is the last top-level assistant text of the turn.
        if (message.role !== 'user' && !message.parentToolUseId && typeof message.content === 'string') {
          run.lastText = message.content;
        }
        break;
      case 'stream_delta':
        if (typeof message.content === 'string') run.streamText += message.content;
        break;
      case 'stream_end':
        if (run.streamText) run.lastText = run.streamText;
        run.streamText = '';
        break;
      case 'permission_request': {
        if (!message.requestId) break;
        const operation = describeOperation(message.toolName ?? '操作', message.input);
        run.permission = { requestId: message.requestId, operation, askedAt: Date.now() };
        setActivity({ phase: 'awaiting_permission', operation });
        const callId = run.waitingCallId;
        run.waitingCallId = null;
        answer(callId, {
          status: 'needs_permission',
          operation,
          instruction: '请把 operation 念给用户并询问是否同意，用户明确回答后调用 confirm_permission。',
        });
        break;
      }
      case 'permission_resolved':
      case 'permission_cancelled':
        // Answered on screen (or withdrawn); the voice prompt is moot.
        if (run.permission?.requestId === message.requestId) {
          run.permission = null;
          setActivity({ phase: 'running' });
        }
        break;
      case 'complete':
        void handleTurnComplete(run);
        break;
      default:
        break;
    }
  }), [answer, handleTurnComplete, subscribe]);

  const askAgent = useCallback(async (call: DoubaoToolCall) => {
    if (runRef.current) {
      answer(call.callId, { ok: false, error: 'Agent 还在处理上一个任务，请稍等。' });
      return;
    }
    const task = readArguments(call.arguments).task;
    const bridge = agentBridgeRef.current;
    const sessionId = bridge?.getSessionId() ?? null;
    if (!bridge || !sessionId) {
      answer(call.callId, { ok: false, error: NO_SESSION_ERROR });
      return;
    }
    if (typeof task !== 'string' || !task.trim()) {
      answer(call.callId, { ok: false, error: '没有听清要交给 Agent 的任务，请让用户再说一遍。' });
      return;
    }
    if (bridge.isSessionBusy()) {
      answer(call.callId, { ok: false, error: BUSY_ERROR });
      return;
    }
    const run: AgentRun = {
      sessionId,
      phase: 'task',
      waitingCallId: call.callId,
      lastText: '',
      streamText: '',
      permission: null,
    };
    runRef.current = run;
    setActivity({ phase: 'running' });
    const sent = await bridge.submit(task.trim());
    if (!sent && runRef.current === run) finishRun({ ok: false, error: BUSY_ERROR });
  }, [agentBridgeRef, answer, finishRun]);

  const confirmPermission = useCallback((call: DoubaoToolCall) => {
    const run = runRef.current;
    const permission = run?.permission;
    if (!run || !permission) {
      answer(call.callId, { ok: false, error: '当前没有等待确认的操作。' });
      return;
    }
    const approve = readArguments(call.arguments).approve === true;
    if (approve) {
      // Only the user's own words count, said after the question was asked:
      // Doubao's guess, or text the Agent wrote, can never approve.
      const utterance = lastUtteranceRef.current;
      const heardYes = utterance !== null
        && utterance.at > permission.askedAt
        && !NEGATIVE_REPLY.test(utterance.text)
        && AFFIRMATIVE_REPLY.test(utterance.text);
      if (!heardYes) {
        answer(call.callId, {
          ok: false,
          error: '没有听到用户明确同意。请再问一次，用户需要说“同意”或“确认”。',
          operation: permission.operation,
        });
        return;
      }
    }
    agentBridgeRef.current?.respondPermission(permission.requestId, approve);
    run.permission = null;
    run.waitingCallId = call.callId;
    setActivity({ phase: 'running' });
  }, [agentBridgeRef, answer]);

  const handleToolCalls = useCallback((calls: DoubaoToolCall[]) => {
    for (const call of calls) {
      if (call.name === 'ask_agent') void askAgent(call);
      else if (call.name === 'confirm_permission') confirmPermission(call);
      else answer(call.callId, { ok: false, error: `不支持的工具：${call.name}` });
    }
  }, [answer, askAgent, confirmPermission]);

  const handleUserUtterance = useCallback((text: string) => {
    lastUtteranceRef.current = { text, at: Date.now() };
  }, []);

  /** Stops waiting (hang-up); the Agent turn itself keeps running in the chat. */
  const reset = useCallback(() => {
    runRef.current = null;
    lastUtteranceRef.current = null;
    setActivity({ phase: 'idle' });
  }, []);

  return { activity, handleToolCalls, handleUserUtterance, reset };
}
