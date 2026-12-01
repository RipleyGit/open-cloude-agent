/** Credential type under which a user's Doubao realtime API key is stored. */
export const DOUBAO_REALTIME_CREDENTIAL_TYPE = 'doubao_realtime_api_key';

type CredentialStore = {
  list(userId: number, credentialType: string): Array<{ id: number }>;
  create(userId: number, name: string, credentialType: string, value: string): unknown;
  remove(userId: number, credentialId: number): boolean;
  getActive(userId: number, credentialType: string): string | null;
};

type RealtimeSettingsDependencies = {
  credentials: CredentialStore;
  /** `DOUBAO_REALTIME_API_KEY`, used when the user saved no key of their own. */
  environmentApiKey: string;
  defaultVoice: string;
};

/** Where the key a user's calls will use comes from. */
export type DoubaoRealtimeKeySource = 'user' | 'environment' | null;

/** What the settings page may see: never the key itself. */
export type DoubaoRealtimeStatus = {
  configured: boolean;
  source: DoubaoRealtimeKeySource;
  defaultVoice: string;
};

export type SaveApiKeyResult = { ok: true } | { ok: false; error: string };

const MIN_KEY_LENGTH = 8;
const MAX_KEY_LENGTH = 512;

/**
 * Owns the per-user Doubao API key for the realtime voice call. Composed by
 * the Voice module with the database credentials repository; the key is
 * write-only from the browser's point of view.
 */
export function createDoubaoRealtimeSettingsService(dependencies: RealtimeSettingsDependencies) {
  const userKey = (userId: number | null) =>
    userId === null ? null : dependencies.credentials.getActive(userId, DOUBAO_REALTIME_CREDENTIAL_TYPE);

  const removeUserKeys = (userId: number) => {
    for (const credential of dependencies.credentials.list(userId, DOUBAO_REALTIME_CREDENTIAL_TYPE)) {
      dependencies.credentials.remove(userId, credential.id);
    }
  };

  return {
    resolveApiKey(userId: number | null): string {
      return userKey(userId) || dependencies.environmentApiKey;
    },

    getStatus(userId: number | null): DoubaoRealtimeStatus {
      const source: DoubaoRealtimeKeySource = userKey(userId)
        ? 'user'
        : dependencies.environmentApiKey ? 'environment' : null;
      return { configured: source !== null, source, defaultVoice: dependencies.defaultVoice };
    },

    /** Replaces the user's saved key. */
    saveApiKey(userId: number, value: unknown): SaveApiKeyResult {
      const apiKey = typeof value === 'string' ? value.trim() : '';
      if (apiKey.length < MIN_KEY_LENGTH || apiKey.length > MAX_KEY_LENGTH || /\s/.test(apiKey)) {
        return { ok: false, error: 'Enter a valid Doubao API key.' };
      }
      removeUserKeys(userId);
      dependencies.credentials.create(userId, 'Doubao realtime voice', DOUBAO_REALTIME_CREDENTIAL_TYPE, apiKey);
      return { ok: true };
    },

    /** Deletes the user's saved key; calls fall back to the environment key, if any. */
    clearApiKey(userId: number): void {
      removeUserKeys(userId);
    },
  };
}
