/**
 * Per-browser preferences for the realtime voice call ("对话"). Written by the
 * settings module's 对话 tab and read by the doubao-voice call page. The
 * Doubao API key is not here: it stays on the server.
 */

/** How readily speaking over the assistant interrupts it. */
export type TalkBargeInSensitivity = 'low' | 'medium' | 'high';

/** Realtime voice call preferences stored in localStorage. */
export type TalkConfig = {
  /** Shows the phone button in the chat composer. Off hides the whole feature. */
  enabled: boolean;
  /** Doubao voice id; empty uses the server default. */
  voice: string;
  /** Speech rate adjustment, -50..100; 0 is normal. */
  speed: number;
  /** Output volume adjustment, -50..100; 0 is normal. */
  loudness: number;
  /** System prompt for the default scene; empty uses the server default. */
  instructions: string;
  /** Interrupt the reply automatically when the user starts talking. */
  autoBargeIn: boolean;
  bargeInSensitivity: TalkBargeInSensitivity;
  /** Whether subtitles are shown when a call page opens. */
  showSubtitles: boolean;
  /**
   * Longest Agent reply, in characters, that is read out as is. A longer reply
   * makes the call ask the Agent for a summary of about this length.
   */
  agentReplyCharLimit: number;
};

export const TALK_CONFIG_STORAGE_KEY = 'talkConfig';

/** Emitted on write, so an open call page picks up changes in the same tab. */
export const TALK_CONFIG_SYNC_EVENT = 'talk-config:sync';

export const TALK_CONFIG_DEFAULTS: TalkConfig = {
  enabled: true,
  voice: '',
  speed: 0,
  loudness: 0,
  instructions: '',
  autoBargeIn: true,
  bargeInSensitivity: 'medium',
  showSubtitles: true,
  agentReplyCharLimit: 100,
};

/** Bounds of `agentReplyCharLimit` accepted from settings. */
export const TALK_AGENT_REPLY_LIMIT_RANGE = { min: 20, max: 1000 } as const;

/** Microphone RMS that counts as talking, per sensitivity. Medium is the tuned default. */
export const TALK_BARGE_IN_THRESHOLDS: Record<TalkBargeInSensitivity, number> = {
  low: 0.06,
  medium: 0.035,
  high: 0.02,
};

/** Official Doubao realtime voices offered in settings; any other id can be typed in. */
export const TALK_VOICE_OPTIONS: Array<{ id: string; label: string }> = [
  { id: 'zh_female_vv_jupiter_bigtts', label: 'VV 女声' },
  { id: 'zh_female_xiaohe_jupiter_bigtts', label: '小荷女声' },
  { id: 'zh_male_yunzhou_jupiter_bigtts', label: '云舟男声' },
  { id: 'zh_male_xiaotian_jupiter_bigtts', label: '小天男声' },
];

const clampReplyLimit = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.max(TALK_AGENT_REPLY_LIMIT_RANGE.min, Math.min(TALK_AGENT_REPLY_LIMIT_RANGE.max, Math.round(value)))
    : TALK_CONFIG_DEFAULTS.agentReplyCharLimit;

const clampAdjustment = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(-50, Math.min(100, Math.round(value))) : fallback;

/** Reads stored preferences, falling back to defaults field by field. */
export function readTalkConfig(): TalkConfig {
  try {
    const raw = localStorage.getItem(TALK_CONFIG_STORAGE_KEY);
    if (!raw) return { ...TALK_CONFIG_DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<Record<keyof TalkConfig, unknown>> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ...TALK_CONFIG_DEFAULTS };
    const sensitivity = parsed.bargeInSensitivity;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : TALK_CONFIG_DEFAULTS.enabled,
      voice: typeof parsed.voice === 'string' ? parsed.voice : TALK_CONFIG_DEFAULTS.voice,
      speed: clampAdjustment(parsed.speed, TALK_CONFIG_DEFAULTS.speed),
      loudness: clampAdjustment(parsed.loudness, TALK_CONFIG_DEFAULTS.loudness),
      instructions: typeof parsed.instructions === 'string' ? parsed.instructions : TALK_CONFIG_DEFAULTS.instructions,
      autoBargeIn: typeof parsed.autoBargeIn === 'boolean' ? parsed.autoBargeIn : TALK_CONFIG_DEFAULTS.autoBargeIn,
      bargeInSensitivity: sensitivity === 'low' || sensitivity === 'medium' || sensitivity === 'high'
        ? sensitivity
        : TALK_CONFIG_DEFAULTS.bargeInSensitivity,
      showSubtitles: typeof parsed.showSubtitles === 'boolean' ? parsed.showSubtitles : TALK_CONFIG_DEFAULTS.showSubtitles,
      agentReplyCharLimit: clampReplyLimit(parsed.agentReplyCharLimit),
    };
  } catch {
    return { ...TALK_CONFIG_DEFAULTS };
  }
}

/** Saves preferences and notifies open consumers in this tab. */
export function writeTalkConfig(config: TalkConfig): void {
  try {
    localStorage.setItem(TALK_CONFIG_STORAGE_KEY, JSON.stringify(config));
    window.dispatchEvent(new Event(TALK_CONFIG_SYNC_EVENT));
  } catch {
    /* storage may be unavailable (private mode); the in-memory value still applies */
  }
}
