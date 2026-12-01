import { useCallback, useEffect, useState } from 'react';

import type { TalkConfig } from '@/shared/talkConfig';
import { readTalkConfig, TALK_CONFIG_STORAGE_KEY, TALK_CONFIG_SYNC_EVENT, writeTalkConfig } from '@/shared/talkConfig';

/**
 * Used by the settings module's 对话 tab (to edit) and the doubao-voice call
 * page (to read) realtime voice preferences. Stays in sync across both, and
 * across browser tabs through the storage event.
 */
export function useTalkConfig() {
  const [config, setConfig] = useState<TalkConfig>(readTalkConfig);

  useEffect(() => {
    const reload = () => setConfig(readTalkConfig());
    const onStorage = (event: StorageEvent) => {
      if (event.key === TALK_CONFIG_STORAGE_KEY) reload();
    };
    window.addEventListener(TALK_CONFIG_SYNC_EVENT, reload);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(TALK_CONFIG_SYNC_EVENT, reload);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const update = useCallback((patch: Partial<TalkConfig>) => {
    writeTalkConfig({ ...readTalkConfig(), ...patch });
    setConfig(readTalkConfig());
  }, []);

  return { config, update };
}
