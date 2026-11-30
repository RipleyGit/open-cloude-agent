import assert from 'node:assert/strict';

import { test } from 'vitest';

import { pickConversationsProject } from '@/modules/sidebar/SidebarContent';
import type { Project } from '@/shared/types';

/**
 * The "对话" tab lists one project's sessions: the workspace's selected
 * project, or — while nothing is selected — the project that was touched most
 * recently. These tests pin that resolution, so the tab never silently falls
 * back to another project's list.
 */

const buildProject = (
  projectId: string,
  sessions: Array<{ id: string; lastActivity?: string }>,
): Project => ({
  projectId,
  displayName: projectId,
  fullPath: `/repo/${projectId}`,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
});

test('returns the selected project when one is selected', () => {
  const selected = buildProject('selected', [{ id: 'old', lastActivity: '2026-01-01T00:00:00Z' }]);
  const other = buildProject('other', [{ id: 'new', lastActivity: '2026-12-01T00:00:00Z' }]);

  const resolved = pickConversationsProject(selected, [other, selected]);

  assert.equal(resolved?.projectId, 'selected');
});

test('falls back to the project whose newest session is most recent', () => {
  const quiet = buildProject('quiet', [
    { id: 'a', lastActivity: '2026-01-01T00:00:00Z' },
    { id: 'b', lastActivity: '2026-03-01T00:00:00Z' },
  ]);
  const active = buildProject('active', [{ id: 'c', lastActivity: '2026-11-01T00:00:00Z' }]);

  const resolved = pickConversationsProject(null, [quiet, active]);

  assert.equal(resolved?.projectId, 'active');
});

test('returns null when there are no projects at all', () => {
  assert.equal(pickConversationsProject(null, []), null);
});