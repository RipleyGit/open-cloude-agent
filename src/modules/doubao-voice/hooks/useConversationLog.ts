import { useCallback, useEffect, useRef, useState } from 'react';

import type { DoubaoVoiceMessage } from '@/modules/doubao-voice/hooks/useDoubaoVoiceSession';
import { api } from '@/shared/api';

/** One stored call from `<project>/.conversation`, as the server parsed it. */
export type ConversationRecord = {
  fileName: string;
  startedAt: string;
  endedAt: string;
  endReason: string;
  messages: Array<{ role: DoubaoVoiceMessage['role']; text: string; time: string }>;
};

/** Why a call ended, as written to the log header. */
export type ConversationEndReason = 'manual' | 'error' | 'closed' | 'interrupted';

// Browsers refuse keepalive bodies above 64 KiB; stay under it with margin.
const KEEPALIVE_BODY_LIMIT = 60_000;

const NO_HISTORY: ConversationRecord[] = [];

type ActiveCall = {
  startedAt: number;
  // Keyed by bubble id, so streamed updates replace the bubble and bubbles
  // the panel drops from view (it keeps only the newest) stay in the log.
  messages: Map<string, DoubaoVoiceMessage>;
};

/**
 * Loads the project's recent 对话 logs and saves the current call once when it
 * ends. Used by DoubaoVoicePanel.
 */
export function useConversationLog(projectId: string | null) {
  // Essential UI state: the last three stored calls, shown above the live subtitles.
  // Tagged with its project so a switch never shows the previous project's calls.
  const [loaded, setLoaded] = useState<{ projectId: string; records: ConversationRecord[] } | null>(null);
  const callRef = useRef<ActiveCall | null>(null);
  const projectIdRef = useRef(projectId);

  useEffect(() => {
    projectIdRef.current = projectId;
    if (!projectId) return undefined;
    let canceled = false;
    void api.voice.recentConversations(projectId)
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { conversations?: ConversationRecord[] } | null) => {
        if (!canceled && Array.isArray(body?.conversations)) setLoaded({ projectId, records: body.conversations });
      })
      .catch(() => {});
    return () => {
      canceled = true;
    };
  }, [projectId]);

  /** Marks the user's click on start; a call is logged from here until `finish`. */
  const begin = useCallback(() => {
    callRef.current = { startedAt: Date.now(), messages: new Map() };
  }, []);

  /** Mirrors the session's subtitles into the call being recorded. */
  const record = useCallback((messages: DoubaoVoiceMessage[]) => {
    const call = callRef.current;
    if (!call) return;
    for (const message of messages) call.messages.set(message.id, message);
  }, []);

  /** Saves the call once; later calls are no-ops until the next `begin`. */
  const finish = useCallback((endReason: ConversationEndReason, { keepalive = false } = {}) => {
    const call = callRef.current;
    callRef.current = null;
    const currentProjectId = projectIdRef.current;
    if (!call || !currentProjectId || call.messages.size === 0) return;
    const body = {
      projectId: currentProjectId,
      startedAt: call.startedAt,
      endedAt: Date.now(),
      endReason,
      messages: [...call.messages.values()].map(({ role, text, at }) => ({ role, text, at })),
    };
    const useKeepalive = keepalive && JSON.stringify(body).length < KEEPALIVE_BODY_LIMIT;
    void api.voice.saveConversation(body, useKeepalive ? { keepalive: true } : {}).catch(() => {});
  }, []);

  const history = loaded && loaded.projectId === projectId ? loaded.records : NO_HISTORY;
  return { history, begin, record, finish };
}
