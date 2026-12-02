import assert from 'node:assert/strict';

import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import type { RecentConversationListItem, SessionRowActions, SidebarProjectListProps } from '@/shared/types';

/**
 * The Conversations tab is the one place the app now offers "start a new
 * session", so these tests cover the entry rather than the rows (which
 * recentConversationRowActions.test.tsx covers): that it is shown next to the
 * tab's own header, that it stays shown while the tab is empty, and that it is
 * withheld when the tab has no project a session could belong to.
 */

vi.mock('@/shared/ui/SessionOptions', () => ({
  default: () => null,
}));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string) => key) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-08-21T10:00:00.000Z');
const noop = () => {};

const conversation = (
  sessionId: string,
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'project one',
  sessionTitle: `title of ${sessionId}`,
  lastActivity: '2026-08-21T09:30:00.000Z',
});

const sessionActions: SessionRowActions = {
  activeRename: null,
  activeSessions: new Set<string>(),
  backgroundSessionIds: new Set<string>(),
  attentionSessionIds: new Set<string>(),
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onDeleteSession: noop,
};

const renderTab = (
  conversations: RecentConversationListItem[],
  onCreateSession?: () => void,
) => render(
  <SidebarRecentConversations
    conversations={conversations}
    total={conversations.length}
    hasMore={false}
    isLoading={false}
    isLoadingMore={false}
    hasError={false}
    selectedSession={null}
    currentTime={NOW}
    sessionActions={sessionActions}
    onConversationSelect={noop}
    onLoadMore={noop}
    onRetry={noop}
    onCreateSession={onCreateSession}
    t={t}
  />,
);

test('the tab offers a create entry and clicking it starts a session', () => {
  const onCreateSession = vi.fn();
  renderTab([conversation('s1')], onCreateSession);

  const button = screen.getByRole('button', { name: '新建会话' });
  fireEvent.click(button);
  assert.equal(onCreateSession.mock.calls.length, 1);
});

test('the create entry stays reachable while the tab has no sessions', () => {
  renderTab([], vi.fn());
  assert.ok(screen.getByRole('button', { name: '新建会话' }));
});

test('the create entry is withheld when the tab has no project to create one in', () => {
  renderTab([conversation('s1')]);
  assert.equal(screen.queryByRole('button', { name: '新建会话' }), null);
});

test('the create entry sits above the rows rather than inside them', () => {
  renderTab([conversation('s1')], vi.fn());

  const rows = screen.getAllByTestId('recent-conversation-row');
  assert.equal(rows.length, 1);
  assert.ok(rows[0].compareDocumentPosition(screen.getByRole('button', { name: '新建会话' })) & Node.DOCUMENT_POSITION_PRECEDING);
});