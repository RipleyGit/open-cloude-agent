import { WebSocket } from 'ws';

import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';

import {
  DOUBAO_REALTIME_ENDPOINT,
  classifyUpstreamError,
  isRecord,
  normalizeDoubaoEvent,
  parseRealtimeClientEvent,
  sendRealtimeServerEvent,
  type DoubaoRealtimeClientEvent,
  type DoubaoRealtimeServerEvent,
} from './doubao-realtime.protocol.js';

type RealtimeVoiceDependencies = {
  /**
   * Returns the Doubao API key for the user who owns the browser socket: the
   * key saved in 设置 → 对话, else the server's environment key, else ''.
   * Looked up on every session start so a newly saved key applies at once.
   */
  resolveApiKey: (userId: number | null) => string;
  defaultVoice: string;
  defaultInstructions: string;
  endpoint?: string;
  createWebSocket?: (url: string, options: { headers: Record<string, string> }) => WebSocket;
  /** Receives diagnostic lines (event names and tool names only); defaults to console.log. */
  log?: (line: string) => void;
};

/**
 * Describes an upstream Doubao event for the diagnostic log without any of its
 * content: only the type, plus tool names and call ids for function calls.
 * Streamed deltas return null, since one arrives per audio chunk or token.
 */
function describeUpstreamEvent(parsed: unknown): string | null {
  if (!isRecord(parsed)) return 'non-object frame';
  const type = typeof parsed.type === 'string' ? parsed.type : '(no type)';
  if (type.endsWith('.delta')) return null;
  if (type === 'error') {
    const detail = isRecord(parsed.error) ? parsed.error : parsed;
    return `error code=${String(detail.code ?? '?')} message=${String(detail.message ?? '').slice(0, 200)}`;
  }
  // `response.done` says what Doubao decided this turn (answer, tool call or
  // nothing); the response ids show what a tool result could be tied to.
  if (type === 'response.done') {
    const response = isRecord(parsed.response) ? parsed.response : {};
    const output = Array.isArray(response.output) ? response.output.filter(isRecord) : [];
    const kinds = output.map((item) => String(item.type ?? '?'));
    return `response.done response_id=${String(response.id ?? '?')} previous_response_id=${String(parsed.previous_response_id ?? response.previous_response_id ?? '-')} output=${kinds.join(',') || 'none'}`;
  }
  if (!type.includes('function_call')) return type;
  const items = Array.isArray(parsed.items) ? parsed.items : [parsed.items];
  const calls = items.filter(isRecord).map((item) => {
    const nested = isRecord(item.function) ? item.function : {};
    return `${String(item.name ?? nested.name ?? '?')}#${String(item.call_id ?? '?')}`;
  });
  return `${type} [${calls.join(', ') || 'no items'}] keys=${Object.keys(parsed).join(',')}`;
}

type RealtimeVoiceConnection = {
  /** Authenticated user of the browser socket, used to pick their API key. */
  userId: number | null;
  upstream: WebSocket | null;
  /** Set when the browser asked to close, so the upstream close is not reported as a failure. */
  closed: boolean;
  sessionId: string | null;
  /**
   * True once Doubao confirmed `session.create`. Audio sent before that is
   * dropped rather than forwarded: Doubao has no session to append it to, and
   * buffering it would replay stale speech after a reconnect.
   */
  ready: boolean;
  /** Counter stamped on outbound audio deltas; restarts at 0 for each upstream session. */
  audioSequence: number;
  /** The error or `session.closed` the current upstream reported before closing, used to describe the close. */
  lastError: DoubaoRealtimeServerEvent | null;
  /**
   * `call_id`s Doubao asked the browser to run and that have no result yet.
   * Only these may be answered, and each only once; cleared with the session.
   */
  pendingToolCalls: Set<string>;
};

// The browser runs these against the selected chat session (see
// `useVoiceAgentRelay`); the list is fixed here so a client cannot widen what
// Doubao may call.
const AGENT_TOOLS = [
  {
    type: 'function',
    name: 'ask_agent',
    description: '把用户关于当前项目的请求交给当前聊天会话里的编程 Agent 执行，并返回 Agent 的结果。查看或修改代码、运行命令、查询项目或 Git 状态等请求都必须调用它，不要自己编造结果。',
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '用户的完整请求，尽量保留原话。' },
      },
      required: ['task'],
    },
  },
  {
    type: 'function',
    name: 'confirm_permission',
    description: '在 ask_agent 返回 needs_permission 后，把 operation 原样告诉用户并询问是否同意；用户明确回答后调用本工具提交答复，返回值与 ask_agent 相同。',
    parameters: {
      type: 'object',
      properties: {
        approve: { type: 'boolean', description: '用户明确同意为 true，拒绝或没有明确同意为 false。' },
      },
      required: ['approve'],
    },
  },
];

// Appended after the user's own instructions, so it is the rule they are most
// likely to follow. Says plainly that the tools work: without this Doubao
// answered "I can't access your Git repository" and described manual steps.
const AGENT_TOOL_INSTRUCTIONS = [
  '重要的工具说明：',
  '你可以调用 ask_agent 工具，把用户的请求交给当前聊天会话里的编程 Agent，这个 Agent 就在用户打开的本地项目里运行，能读写这个项目的代码和文件、执行命令、查看 Git 历史和状态。',
  '工具调用可用，不要声称你无法访问项目、文件或 Git 仓库，也不要让用户自己去终端输入命令或自己查看。',
  '只要用户的请求涉及当前项目、代码、文件、Git、命令、测试、构建或部署，就必须调用 ask_agent，由它执行并把真实结果返回给你；不要自己讲操作步骤或教程，也不要编造结果。',
  '只有问候、闲聊和与项目无关的常识问题才自己回答。',
  '调用 ask_agent 后要一直等待结果，期间可以简短说一句正在处理。',
  '工具返回后，用口语把 result 转述给用户，不要念代码和符号。',
  '如果返回 needs_permission，必须把 operation 原样念给用户，问他是否同意，等用户明确回答后再调用 confirm_permission。',
  '如果返回 error，把 error 的内容告诉用户。',
].join('\n');

// Doubao reads the tool output as text; this bounds what one call can send up.
const MAX_TOOL_OUTPUT_LENGTH = 8000;

function buildSessionCreateEvent(event: DoubaoRealtimeClientEvent, dependencies: RealtimeVoiceDependencies) {
  return {
    type: 'session.create',
    event_id: event.requestId || `event_${Date.now()}`,
    session: {
      model: '1.2.6.1',
      instructions: `${event.config?.instructions?.trim() || dependencies.defaultInstructions}\n\n${AGENT_TOOL_INSTRUCTIONS}`,
      audio: {
        // `sample_rate`, as in the official demo: Doubao ignores a `rate`
        // field and then decodes the 16 kHz microphone audio at the wrong rate,
        // which garbles recognition.
        input: { format: { type: 'pcm', sample_rate: 16000 } },
        output: {
          format: { type: 'pcm_s16le', sample_rate: 24000 },
          voice: event.config?.voice?.trim() || dependencies.defaultVoice,
          speed: event.config?.speed ?? 0,
          loudness: event.config?.loudness ?? 0,
        },
      },
      tools: AGENT_TOOLS,
    },
  };
}

function toDoubaoEvent(event: DoubaoRealtimeClientEvent): Record<string, unknown> | null {
  const eventId = event.requestId || `event_${Date.now()}`;
  switch (event.type) {
    case 'dv.audio.chunk':
      return event.audio
        ? { type: 'input_audio_buffer.append', event_id: eventId, audio: event.audio }
        : null;
    case 'dv.audio.mute':
      return { type: 'input_audio_mute.commit', event_id: eventId };
    case 'dv.audio.unmute':
      return { type: 'input_audio_unmute.commit', event_id: eventId };
    case 'dv.response.cancel':
      return { type: 'response.cancel', event_id: eventId };
    case 'dv.session.close':
      return { type: 'session.close', event_id: eventId };
    default:
      return null;
  }
}

function sendEvent(ws: WebSocket | null, event: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(event));
  }
}

function forwardEvent(ws: WebSocket, event: DoubaoRealtimeServerEvent): void {
  sendRealtimeServerEvent(ws, event);
}

/**
 * Creates the project-owned realtime voice gateway. The websocket is owned by
 * the current `/ws` connection; this service owns only the upstream Doubao
 * connection and translates the internal dv/1 protocol.
 */
export function createDoubaoRealtimeVoiceService(dependencies: RealtimeVoiceDependencies) {
  const createWebSocket = dependencies.createWebSocket
    ?? ((url, options) => new WebSocket(url, options));
  const log = dependencies.log ?? ((line: string) => console.log(line));

  return {
    handleClientMessage(clientWs: WebSocket, connection: RealtimeVoiceConnection, raw: unknown): void {
      const event = parseRealtimeClientEvent(raw);
      if (!event) {
        forwardEvent(clientWs, {
          type: 'dv.error',
          code: 'INVALID_REALTIME_EVENT',
          message: 'Invalid realtime voice event.',
          retryable: false,
        });
        return;
      }

      if (event.type === 'dv.session.start') {
        const apiKey = dependencies.resolveApiKey(connection.userId);
        if (!apiKey) {
          forwardEvent(clientWs, {
            type: 'dv.error',
            code: 'DOUBAO_API_KEY_MISSING',
            message: 'Doubao realtime voice API key is not configured. Add it in Settings → Talk.',
            retryable: false,
          });
          return;
        }

        if (connection.upstream) {
          sendEvent(connection.upstream, { type: 'session.close', event_id: `event_close_${Date.now()}` });
          connection.upstream.close();
        }

        const upstream = createWebSocket(dependencies.endpoint ?? DOUBAO_REALTIME_ENDPOINT, {
          headers: { 'X-Api-Key': apiKey },
        });
        connection.upstream = upstream;
        connection.closed = false;
        connection.ready = false;
        connection.audioSequence = 0;
        connection.lastError = null;
        connection.sessionId = null;
        connection.pendingToolCalls.clear();
        forwardEvent(clientWs, { type: 'dv.session.connected' });

        // Every handler checks it still belongs to the current upstream. A
        // restart replaces the socket, and the replaced one keeps emitting
        // `close` (and sometimes `message`) afterwards; without the check that
        // late close would null out the new upstream and tell the browser the
        // fresh session had ended.
        const isCurrent = () => connection.upstream === upstream;

        upstream.on('open', () => {
          if (isCurrent()) sendEvent(upstream, buildSessionCreateEvent(event, dependencies));
        });
        upstream.on('message', (payload) => {
          if (!isCurrent()) return;
          try {
            const parsed = JSON.parse(payload.toString()) as unknown;
            const description = describeUpstreamEvent(parsed);
            if (description) log(`[Voice] upstream ${description}`);
            const normalized = normalizeDoubaoEvent(parsed);
            if (!normalized) return;
            if (normalized.sessionId) connection.sessionId = normalized.sessionId;
            if (normalized.type === 'dv.session.ready') connection.ready = true;
            if (normalized.type === 'dv.tool.call') {
              for (const call of normalized.toolCalls ?? []) connection.pendingToolCalls.add(call.callId);
              // Answering with a tool result requires the upstream to be open.
              if (!connection.upstream) {
                log('[Voice] tool call received after the upstream closed; dropping it');
                return;
              }
            }
            if (normalized.type === 'dv.output.audio.delta') {
              connection.audioSequence += 1;
              normalized.sequence = connection.audioSequence;
            }
            // Both describe why the socket is about to close, so the close that
            // follows reports the same code and retry hint.
            if (normalized.type === 'dv.error' || normalized.type === 'dv.session.closed') {
              connection.lastError = normalized;
            }
            forwardEvent(clientWs, normalized);
          } catch {
            // The raw payload may contain user speech text, so only the fact of
            // the failure is reported, never the frame itself.
            forwardEvent(clientWs, {
              type: 'dv.error',
              code: 'DOUBAO_EVENT_PARSE_FAILED',
              message: 'Could not parse a Doubao realtime event.',
              retryable: true,
            });
          }
        });
        upstream.on('error', (error) => {
          if (!isCurrent()) return;
          const classified = classifyUpstreamError(error);
          connection.lastError = classified;
          forwardEvent(clientWs, classified);
        });
        upstream.on('close', () => {
          if (!isCurrent()) return;
          connection.upstream = null;
          connection.ready = false;
          if (connection.closed) return;
          // An upstream that drops without a reported failure is a network or
          // server-side disconnect, which is worth a retry.
          forwardEvent(clientWs, {
            type: 'dv.session.closed',
            code: connection.lastError?.code ?? 'DOUBAO_UPSTREAM_CLOSED',
            retryable: connection.lastError?.retryable ?? true,
          });
        });
        return;
      }

      if (event.type === 'dv.tool.result') {
        // A result for a call Doubao never made, or one already answered, is dropped.
        if (!event.callId || !connection.pendingToolCalls.delete(event.callId)) {
          log(`[Voice] dropped tool result for unknown call ${event.callId ?? '(none)'}`);
          return;
        }
        log(`[Voice] tool result sent for ${event.callId} (${(event.output ?? '').length} chars)`);
        sendEvent(connection.upstream, {
          type: 'conversation.item.create',
          event_id: event.requestId || `event_${Date.now()}`,
          items: [{
            call_id: event.callId,
            role: 'tool',
            content: [{ type: 'input_text', text: (event.output ?? '').slice(0, MAX_TOOL_OUTPUT_LENGTH) }],
          }],
        });
        return;
      }
      if (event.type === 'dv.session.close') {
        connection.closed = true;
        connection.pendingToolCalls.clear();
      }
      if (event.type === 'dv.audio.chunk' && !connection.ready) {
        return;
      }
      const upstreamEvent = toDoubaoEvent(event);
      if (upstreamEvent) sendEvent(connection.upstream, upstreamEvent);
      if (event.type === 'dv.session.close') {
        connection.upstream?.close();
        connection.upstream = null;
        connection.ready = false;
        forwardEvent(clientWs, { type: 'dv.session.closed', retryable: false });
      }
    },

    close(connection: RealtimeVoiceConnection): void {
      connection.closed = true;
      connection.pendingToolCalls.clear();
      if (connection.upstream) {
        sendEvent(connection.upstream, { type: 'session.close', event_id: `event_close_${Date.now()}` });
        connection.upstream.close();
        connection.upstream = null;
      }
    },

    createConnection(request: AuthenticatedWebSocketRequest): RealtimeVoiceConnection {
      const userId = Number(request.user?.id ?? request.user?.userId);
      return {
        userId: Number.isInteger(userId) && userId > 0 ? userId : null,
        upstream: null,
        closed: false,
        sessionId: null,
        ready: false,
        audioSequence: 0,
        lastError: null,
        pendingToolCalls: new Set(),
      };
    },
  };
}
