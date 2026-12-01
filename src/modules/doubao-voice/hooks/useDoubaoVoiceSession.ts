import { useCallback, useEffect, useRef, useState } from 'react';

import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

export type DoubaoVoiceStatus =
  | 'idle'
  | 'connecting'
  | 'ready'
  | 'listening'
  | 'speaking'
  | 'reconnecting'
  | 'closed'
  | 'error';

type VoiceEvent = {
  type?: string;
  sessionId?: string;
  itemId?: string;
  delta?: string;
  transcript?: string;
  audio?: string;
  sequence?: number;
  code?: string;
  message?: string;
  retryable?: boolean;
  toolCalls?: DoubaoToolCall[];
};

/** A function Doubao asked the browser to run; answer it with `sendToolResult`. */
export type DoubaoToolCall = { callId: string; name: string; arguments: string };

/** One subtitle bubble: what the user said or what Doubao answered. */
export type DoubaoVoiceMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** When the bubble started, in epoch ms; written to the conversation log. */
  at: number;
};

// Oldest bubbles are dropped beyond this, so a long call does not grow the DOM forever.
const MAX_MESSAGES = 60;

let messageCounter = 0;
const nextMessageId = () => {
  messageCounter += 1;
  return `voice-message-${messageCounter}`;
};

/**
 * Adds text to the last bubble of `role`, or starts a new bubble when the
 * other side spoke last or `fresh` marks the start of a new utterance or
 * response. `replace` swaps the text instead of appending (ASR completion).
 * Empty text never clears a bubble.
 */
function appendMessage(
  messages: DoubaoVoiceMessage[],
  role: DoubaoVoiceMessage['role'],
  text: string,
  { replace = false, fresh = false }: { replace?: boolean; fresh?: boolean } = {},
) {
  const last = messages.at(-1);
  if (last?.role === role && !fresh) {
    if (!text) return messages;
    return [...messages.slice(0, -1), { ...last, text: replace ? text : `${last.text}${text}` }];
  }
  if (!text) return messages;
  return [...messages, { id: nextMessageId(), role, text, at: Date.now() }].slice(-MAX_MESSAGES);
}

type VoiceConfig = { voice?: string; instructions?: string; speed?: number; loudness?: number };

type SessionOptions = {
  /** Plays a response audio chunk; `sequence` lets playback drop duplicates. */
  onAudio: (audio: string, sequence?: number) => void;
  /** Stops current response audio for an interrupt. */
  onAudioClear: () => void;
  /** Stops audio and forgets per-session playback state, for a new upstream session. */
  onAudioReset: () => void;
  /** The response's audio is complete; play anything still waiting for the runway. */
  onAudioDone: () => void;
  /** Doubao called tools (`ask_agent`, `confirm_permission`). */
  onToolCalls?: (calls: DoubaoToolCall[]) => void;
  /** The user finished an utterance; `text` is the final transcript. */
  onUserUtterance?: (text: string) => void;
};

// Delay before each automatic restart after a retryable upstream drop. The
// attempt count resets when a session becomes ready, so this caps consecutive
// failures, not the number of drops over a long conversation.
const RECONNECT_DELAYS_MS = [500, 1000, 2000, 5000, 10000];

// Statuses in which Doubao has a ready session to append audio to. Audio
// captured in any other status is discarded, so nothing recorded before or
// during a reconnect is replayed into the new session.
const AUDIO_SEND_STATUSES = new Set<DoubaoVoiceStatus>(['ready', 'listening', 'speaking']);

const isSessionActive = (status: DoubaoVoiceStatus) =>
  status !== 'idle' && status !== 'closed' && status !== 'error';

/** Owns the project WebSocket's realtime voice protocol, reconnects and transcript state. */
export function useDoubaoVoiceSession({
  onAudio,
  onAudioClear,
  onAudioReset,
  onAudioDone,
  onToolCalls,
  onUserUtterance,
}: SessionOptions) {
  const { isConnected, sendMessage, subscribe } = useWebSocket();
  // Essential UI state: the panel renders the current lifecycle phase and disables invalid actions.
  const [status, setStatusState] = useState<DoubaoVoiceStatus>('idle');
  // Essential UI state: the call's subtitles, rendered as chat bubbles.
  const [messages, setMessages] = useState<DoubaoVoiceMessage[]>([]);
  // Essential UI state: the most recent safe-to-display protocol error is shown in the panel.
  const [error, setError] = useState<string | null>(null);

  // Mirrors `status` for event handlers and audio callbacks, which must see
  // the latest value without resubscribing on every status change.
  const statusRef = useRef<DoubaoVoiceStatus>('idle');
  const isConnectedRef = useRef(isConnected);
  const sequenceRef = useRef(0);
  const activeConfigRef = useRef<VoiceConfig>({});
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The user (or a fatal error) ended the session; late closes must not reconnect it.
  const endedRef = useRef(false);
  // The mic is muted; a replacement session starts unmuted, so this is re-sent on ready.
  const mutedRef = useRef(false);
  // After a local cancel, Doubao may still deliver audio and text of the
  // canceled response. Drop it until the response is confirmed finished.
  const discardResponseRef = useRef(false);
  // Set when an utterance or response begins, so its text opens a new bubble
  // instead of joining the previous one of the same role.
  const freshBubbleRef = useRef({ user: false, assistant: false });

  const setStatus = useCallback((next: DoubaoVoiceStatus) => {
    statusRef.current = next;
    setStatusState(next);
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
  }, []);

  const sendProtocolEvent = useCallback((payload: Record<string, unknown>) => {
    sendMessage({ type: 'realtime.voice.message', payload });
  }, [sendMessage]);

  const sendSessionStart = useCallback((requestPrefix: string) => {
    sequenceRef.current = 0;
    discardResponseRef.current = false;
    setStatus('connecting');
    sendMessage({ type: 'realtime.voice.start', payload: {
      type: 'dv.session.start',
      requestId: `${requestPrefix}_${Date.now()}`,
      config: activeConfigRef.current,
    } });
  }, [sendMessage, setStatus]);

  /** Ends the session for a failure a retry would repeat. */
  const fail = useCallback((message: string) => {
    clearReconnectTimer();
    endedRef.current = true;
    onAudioReset();
    // Release the upstream in case the failure left it open.
    sendProtocolEvent({ type: 'dv.session.close', requestId: `voice_fail_${Date.now()}` });
    setError(message);
    setStatus('error');
  }, [clearReconnectTimer, onAudioReset, sendProtocolEvent, setStatus]);

  const scheduleReconnect = useCallback(() => {
    if (reconnectTimerRef.current) return;
    const attempt = reconnectAttemptRef.current;
    const delay = RECONNECT_DELAYS_MS[attempt];
    if (delay === undefined) {
      fail('语音连接多次重连失败，请重新开始会话。');
      return;
    }
    reconnectAttemptRef.current = attempt + 1;
    onAudioReset();
    setStatus('reconnecting');
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      if (endedRef.current) return;
      // While the project WebSocket is down, its own reconnect drives the
      // restart through `websocket_reconnected`.
      if (!isConnectedRef.current) return;
      sendSessionStart('voice_retry');
    }, delay);
  }, [fail, onAudioReset, sendSessionStart, setStatus]);

  // The server destroys the Doubao session together with the project
  // WebSocket, so a dropped socket means the session is gone.
  useEffect(() => {
    isConnectedRef.current = isConnected;
    if (!isConnected && isSessionActive(statusRef.current) && !endedRef.current) {
      clearReconnectTimer();
      onAudioReset();
      setStatus('reconnecting');
    }
  }, [clearReconnectTimer, isConnected, onAudioReset, setStatus]);

  useEffect(() => subscribe((event: ServerEvent) => {
    if (event.kind === 'websocket_reconnected') {
      if (isSessionActive(statusRef.current) && !endedRef.current) {
        clearReconnectTimer();
        onAudioReset();
        sendSessionStart('voice_reconnect');
      }
      return;
    }
    if (event.kind !== 'realtime_voice') return;
    const voiceEvent = event as VoiceEvent;
    switch (voiceEvent.type) {
      case 'dv.session.connected':
        onAudioReset();
        setStatus('connecting');
        break;
      case 'dv.session.ready':
        reconnectAttemptRef.current = 0;
        setError(null);
        setStatus('ready');
        if (mutedRef.current) {
          sendProtocolEvent({ type: 'dv.audio.mute', requestId: `voice_mute_${Date.now()}` });
        }
        break;
      case 'dv.input.transcription.started':
        discardResponseRef.current = false;
        freshBubbleRef.current = { user: true, assistant: true };
        setStatus('listening');
        break;
      case 'dv.input.transcription.delta':
      case 'dv.input.transcription.completed': {
        const text = (voiceEvent.type === 'dv.input.transcription.delta' ? voiceEvent.delta : voiceEvent.transcript) ?? '';
        if (text) {
          const fresh = freshBubbleRef.current.user;
          freshBubbleRef.current.user = false;
          // Each ASR delta carries the whole utterance so far, not an increment
          // (the official demo replaces too); appending repeated the sentence.
          setMessages((previous) => appendMessage(previous, 'user', text, { replace: true, fresh }));
        }
        if (voiceEvent.type === 'dv.input.transcription.completed') {
          if (text) onUserUtterance?.(text);
          setStatus('speaking');
        } else {
          setStatus('listening');
        }
        break;
      }
      case 'dv.tool.call':
        if (voiceEvent.toolCalls?.length) onToolCalls?.(voiceEvent.toolCalls);
        break;
      case 'dv.output.text.delta':
        if (discardResponseRef.current || !voiceEvent.delta) break;
        {
          const fresh = freshBubbleRef.current.assistant;
          freshBubbleRef.current.assistant = false;
          const delta = voiceEvent.delta;
          setMessages((previous) => appendMessage(previous, 'assistant', delta, { fresh }));
        }
        setStatus('speaking');
        break;
      case 'dv.output.audio.delta':
        if (discardResponseRef.current) break;
        if (voiceEvent.audio) onAudio(voiceEvent.audio, voiceEvent.sequence);
        setStatus('speaking');
        break;
      case 'dv.output.audio.done':
        if (!discardResponseRef.current) onAudioDone();
        break;
      case 'dv.response.done':
        discardResponseRef.current = false;
        freshBubbleRef.current.assistant = true;
        if (statusRef.current === 'speaking') setStatus('listening');
        break;
      case 'dv.response.canceled':
        discardResponseRef.current = false;
        freshBubbleRef.current.assistant = true;
        onAudioClear();
        setStatus('listening');
        break;
      case 'dv.session.closed':
        if (endedRef.current) break;
        if (voiceEvent.retryable === false) {
          clearReconnectTimer();
          endedRef.current = true;
          onAudioReset();
          if (statusRef.current !== 'error') setStatus('closed');
          break;
        }
        scheduleReconnect();
        break;
      case 'dv.error':
        if (voiceEvent.retryable === false) {
          fail(voiceEvent.message ?? voiceEvent.code ?? 'Realtime voice failed.');
          break;
        }
        // A retryable failure is followed by `dv.session.closed`, which
        // schedules the reconnect; show the reason meanwhile.
        setError(voiceEvent.message ?? voiceEvent.code ?? 'Realtime voice failed.');
        break;
      default:
        break;
    }
  }), [
    clearReconnectTimer,
    fail,
    onAudio,
    onAudioClear,
    onAudioDone,
    onAudioReset,
    onToolCalls,
    onUserUtterance,
    scheduleReconnect,
    sendProtocolEvent,
    sendSessionStart,
    setStatus,
    subscribe,
  ]);

  useEffect(() => clearReconnectTimer, [clearReconnectTimer]);

  const start = useCallback((config: VoiceConfig = {}) => {
    if (!isConnected) {
      setError('WebSocket is not connected.');
      return false;
    }
    clearReconnectTimer();
    endedRef.current = false;
    mutedRef.current = false;
    reconnectAttemptRef.current = 0;
    activeConfigRef.current = config;
    setError(null);
    setMessages([]);
    sendSessionStart('voice_start');
    return true;
  }, [clearReconnectTimer, isConnected, sendSessionStart]);

  const sendAudio = useCallback((audio: string) => {
    if (!AUDIO_SEND_STATUSES.has(statusRef.current) || !isConnectedRef.current) return;
    sequenceRef.current += 1;
    sendProtocolEvent({
      type: 'dv.audio.chunk',
      sequence: sequenceRef.current,
      audio,
    });
  }, [sendProtocolEvent]);

  const mute = useCallback(() => {
    mutedRef.current = true;
    if (AUDIO_SEND_STATUSES.has(statusRef.current)) {
      sendProtocolEvent({ type: 'dv.audio.mute', requestId: `voice_mute_${Date.now()}` });
    }
  }, [sendProtocolEvent]);

  const unmute = useCallback(() => {
    const wasMuted = mutedRef.current;
    mutedRef.current = false;
    // A new session starts unmuted, so only undo a mute Doubao has seen.
    if (wasMuted && AUDIO_SEND_STATUSES.has(statusRef.current)) {
      sendProtocolEvent({ type: 'dv.audio.unmute', requestId: `voice_unmute_${Date.now()}` });
    }
  }, [sendProtocolEvent]);

  const cancel = useCallback(() => {
    discardResponseRef.current = true;
    onAudioClear();
    sendProtocolEvent({ type: 'dv.response.cancel', requestId: `voice_cancel_${Date.now()}` });
    setStatus('listening');
  }, [onAudioClear, sendProtocolEvent, setStatus]);

  /** Answers a `dv.tool.call`; the server drops answers to calls it did not issue. */
  const sendToolResult = useCallback((callId: string, output: string) => {
    sendProtocolEvent({ type: 'dv.tool.result', callId, output, requestId: `voice_tool_${Date.now()}` });
  }, [sendProtocolEvent]);

  const close = useCallback(() => {
    clearReconnectTimer();
    onAudioReset();
    const wasActive = isSessionActive(statusRef.current) && !endedRef.current;
    endedRef.current = true;
    if (!wasActive) return;
    sendProtocolEvent({ type: 'dv.session.close', requestId: `voice_close_${Date.now()}` });
    setStatus('closed');
  }, [clearReconnectTimer, onAudioReset, sendProtocolEvent, setStatus]);

  return {
    cancel,
    close,
    error,
    isConnected,
    messages,
    mute,
    sendAudio,
    sendToolResult,
    start,
    status,
    unmute,
  };
}
