import { useCallback, useEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { GlobalSessionEntry, LLMProvider, RecentConversationListItem } from '@/shared/types';

type RecentConversationsApiPayload = {
  success?: boolean;
  data?: {
    conversations?: RecentConversationListItem[];
    total?: number;
    hasMore?: boolean;
  };
};

const PAGE_SIZE = 40;

/**
 * Loads the recent sessions across every project for the workspace's docked
 * session panel.
 *
 * The panel used to list one project's sessions off `project.sessions`; it now
 * lists all of them, so it needs its own data source instead of a project prop.
 * The endpoint is the same `/api/providers/sessions/recent` the sidebar used to
 * read, adapted into `GlobalSessionEntry` rows so each keeps the project that
 * owns it.
 *
 * A sequence guard drops superseded responses, the same way the sidebar's fetch
 * did: a quick Load-more followed by a retry must not let the older response
 * overwrite the newer list.
 */
export function useGlobalSessions() {
  // The accumulated rows, in the order the endpoint returns them (most recent first).
  const [entries, setEntries] = useState<GlobalSessionEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [hasError, setHasError] = useState(false);
  const requestSequenceRef = useRef(0);

  const fetchPage = useCallback(async (offset: number, append: boolean) => {
    const requestSequence = ++requestSequenceRef.current;

    if (append) {
      setIsLoadingMore(true);
    } else {
      setIsLoading(true);
    }
    setHasError(false);

    try {
      const response = await api.recentConversations({ limit: PAGE_SIZE, offset });
      const payload = (await response.json()) as RecentConversationsApiPayload;
      const conversations = payload.data?.conversations ?? [];

      // A newer request has already written the list; ignore this one.
      if (requestSequence !== requestSequenceRef.current) {
        return;
      }

      setEntries((previous) =>
        append ? [...previous, ...toEntries(conversations)] : toEntries(conversations),
      );
      setTotal(Number(payload.data?.total ?? conversations.length));
      setHasMore(Boolean(payload.data?.hasMore));
    } catch (error) {
      console.error('Error fetching recent sessions:', error);
      if (requestSequence === requestSequenceRef.current) {
        setHasError(true);
      }
    } finally {
      if (requestSequence === requestSequenceRef.current) {
        setIsLoading(false);
        setIsLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchPage(0, false);
  }, [fetchPage]);

  const loadMore = useCallback(() => {
    void fetchPage(entries.length, true);
  }, [entries.length, fetchPage]);

  // Re-reads the first page from the top. The panel stays mounted while
  // collapsed, so without this its rows stay frozen at the first mount — the
  // same refresh-on-open the sidebar gives its Conversations tab.
  const refresh = useCallback(() => {
    void fetchPage(0, false);
  }, [fetchPage]);

  return {
    entries,
    total,
    hasMore,
    isLoading,
    isLoadingMore,
    hasError,
    loadMore,
    refresh,
  };
}

/**
 * Shapes one recent-conversation row into the session-plus-project pair the
 * panel's rows render. `__projectId` is set because the panel's rename and fork
 * handlers key off it, exactly as the project-scoped sidebar rows do.
 */
function toEntries(conversations: RecentConversationListItem[]): GlobalSessionEntry[] {
  return conversations.map((conversation) => ({
    session: {
      id: conversation.sessionId,
      summary: conversation.sessionTitle,
      lastActivity: conversation.lastActivity ?? undefined,
      __provider: conversation.provider as LLMProvider,
      __projectId: conversation.projectId ?? undefined,
    },
    projectId: conversation.projectId,
    projectDisplayName: conversation.projectDisplayName,
  }));
}