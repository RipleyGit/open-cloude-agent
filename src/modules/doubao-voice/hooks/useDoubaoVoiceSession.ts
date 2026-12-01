import { useCallback, useEffect, useRef, useState } from 'react';

import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

export type DoubaoVoiceStatus = 'idle' | 'connecting' | 'ready' | 'listening' | 'speaking' | 'closed' | 'error';

type VoiceEvent = {
  type?: string;
  sessionId?: string;
  itemId?: string;
  delta?: string;
  transcript?: string;
  audio?: string;
  code?: string;
  message?: string;
};

type SessionOptions = {
  onAudio: (audio: string) => void;
  onAudioClear: () => void;
};

/** Owns the project WebSocket's realtime voice protocol and transcript state. */
export function useDoubaoVoiceSession({ onAudio, onAudioClear }: SessionOptions) {
  const { isConnected, sendMessage, subscribe } = useWebSocket();
  // Essential UI state: the panel renders the current lifecycle phase and disables invalid actions.
  const [status, setStatus] = useState<DoubaoVoiceStatus>('idle');
  // Essential UI state: these values render the live user and assistant transcript.
  const [userTranscript, setUserTranscript] = useState('');
  const [assistantTranscript, setAssistantTranscript] = useState('');
  // Essential UI state: the most recent safe-to-display protocol error is shown in the panel.
  const [error, setError] = useState<string | null>(null);
  const sequenceRef = useRef(0);
  const activeConfigRef = useRef<{ voice?: string; instructions?: string }>({});

  useEffect(() => subscribe((event: ServerEvent) => {
    if (event.kind === 'websocket_reconnected') {
      if (status !== 'idle' && status !== 'closed' && status !== 'error') {
        onAudioClear();
        setStatus('connecting');
        sendMessage({ type: 'realtime.voice.start', payload: {
          type: 'dv.session.start',
          requestId: `voice_reconnect_${Date.now()}`,
          config: activeConfigRef.current,
        } });
      }
      return;
    }
    if (event.kind !== 'realtime_voice') return;
    const voiceEvent = event as VoiceEvent;
    switch (voiceEvent.type) {
      case 'dv.session.connected':
        setStatus('connecting');
        break;
      case 'dv.session.ready':
        setStatus('ready');
        break;
      case 'dv.input.transcription.started':
        setUserTranscript('');
        setAssistantTranscript('');
        setStatus('listening');
        break;
      case 'dv.input.transcription.delta':
        setUserTranscript((previous) => `${previous}${voiceEvent.delta ?? ''}`);
        setStatus('listening');
        break;
      case 'dv.input.transcription.completed':
        setUserTranscript(voiceEvent.transcript ?? '');
        setStatus('speaking');
        break;
      case 'dv.output.text.delta':
        setAssistantTranscript((previous) => `${previous}${voiceEvent.delta ?? ''}`);
        setStatus('speaking');
        break;
      case 'dv.output.audio.delta':
        if (voiceEvent.audio) onAudio(voiceEvent.audio);
        setStatus('speaking');
        break;
      case 'dv.response.canceled':
        onAudioClear();
        setStatus('listening');
        break;
      case 'dv.session.closed':
        onAudioClear();
        setStatus('closed');
        break;
      case 'dv.error':
        setError(voiceEvent.message ?? voiceEvent.code ?? 'Realtime voice failed.');
        setStatus('error');
        break;
      default:
        break;
    }
  }), [onAudio, onAudioClear, sendMessage, status, subscribe]);

  const sendProtocolEvent = useCallback((payload: Record<string, unknown>) => {
    sendMessage({ type: 'realtime.voice.message', payload });
  }, [sendMessage]);

  const start = useCallback((config: { voice?: string; instructions?: string } = {}) => {
    if (!isConnected) {
      setError('WebSocket is not connected.');
      return false;
    }
    setError(null);
    setUserTranscript('');
    setAssistantTranscript('');
    setStatus('connecting');
    activeConfigRef.current = config;
    sendMessage({ type: 'realtime.voice.start', payload: {
      type: 'dv.session.start',
      requestId: `voice_start_${Date.now()}`,
      config,
    } });
    return true;
  }, [isConnected, sendMessage]);

  const sendAudio = useCallback((audio: string) => {
    sequenceRef.current += 1;
    sendProtocolEvent({
      type: 'dv.audio.chunk',
      sequence: sequenceRef.current,
      audio,
    });
  }, [sendProtocolEvent]);

  const mute = useCallback(() => sendProtocolEvent({ type: 'dv.audio.mute', requestId: `voice_mute_${Date.now()}` }), [sendProtocolEvent]);
  const unmute = useCallback(() => sendProtocolEvent({ type: 'dv.audio.unmute', requestId: `voice_unmute_${Date.now()}` }), [sendProtocolEvent]);
  const cancel = useCallback(() => {
    onAudioClear();
    sendProtocolEvent({ type: 'dv.response.cancel', requestId: `voice_cancel_${Date.now()}` });
    setStatus('listening');
  }, [onAudioClear, sendProtocolEvent]);
  const close = useCallback(() => {
    onAudioClear();
    sendProtocolEvent({ type: 'dv.session.close', requestId: `voice_close_${Date.now()}` });
    setStatus('closed');
  }, [onAudioClear, sendProtocolEvent]);

  return {
    assistantTranscript,
    cancel,
    close,
    error,
    isConnected,
    mute,
    sendAudio,
    start,
    status,
    unmute,
    userTranscript,
  };
}
