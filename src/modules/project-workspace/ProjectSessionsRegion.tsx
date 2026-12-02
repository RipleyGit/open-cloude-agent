import { memo, useCallback } from 'react';

import {
  useProjectMainState,
  useProjectSidebarState,
} from '@/modules/project-workspace/context/ProjectsStateContext';
import { ProjectSessionsPanel } from '@/modules/project-sessions-panel';
import { REVEAL_PROJECT_EVENT } from '@/shared/constants';
import type { SessionWithProvider } from '@/shared/types';

/**
 * Rendered by ProjectWorkspaceShell to bind workspace project state to the ProjectSessionsPanel.
 *
 * The panel lists sessions from every project, so it fetches them itself; this
 * region only binds the workspace actions: opening a session, renaming, deleting
 * and revealing a row's project. Starting a new session lives in the sidebar's
 * Conversations tab, which is where the project it belongs to is already named.
 */
function ProjectSessionsRegion() {
  const { selectedSession, renameSession } = useProjectMainState();
  const { setSidebarOpen, sidebarSharedProps } = useProjectSidebarState();

  // "Locate project" sends the user to the project behind the row that was
  // clicked. The expansion state is private to the sidebar module, so the
  // request travels as a window event instead of a prop. Opening the
  // sidebar's drawer first is what makes the reveal visible on mobile; on
  // desktop the sidebar is always docked, so setting it open there does nothing.
  const handleLocateProject = useCallback(
    (projectId: string) => {
      setSidebarOpen(true);
      window.dispatchEvent(
        new CustomEvent(REVEAL_PROJECT_EVENT, {
          detail: { projectId },
        }),
      );
    },
    [setSidebarOpen],
  );

  const handleSessionSelect = useCallback(
    (session: SessionWithProvider) => {
      sidebarSharedProps.onSessionSelect(session);
    },
    [sidebarSharedProps],
  );

  return (
    <ProjectSessionsPanel
      selectedSession={selectedSession}
      onSessionSelect={handleSessionSelect}
      onSessionDelete={sidebarSharedProps.onSessionDelete}
      onRenameSession={renameSession}
      onLocateProject={handleLocateProject}
      attentionSessionIds={sidebarSharedProps.attentionSessionIds}
    />
  );
}

export default memo(ProjectSessionsRegion);