import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import { useTalkConfig } from '@/shared/hooks/useTalkConfig';
import { TALK_AGENT_REPLY_LIMIT_RANGE, TALK_VOICE_OPTIONS } from '@/shared/talkConfig';
import type { TalkBargeInSensitivity } from '@/shared/talkConfig';

const inputClass =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring';

// Select value for "type your own voice id"; never a real Doubao voice id.
const CUSTOM_VOICE = '__custom__';

type RealtimeStatus = { configured: boolean; source: 'user' | 'environment' | null; defaultVoice: string };

const UNKNOWN_STATUS: RealtimeStatus = { configured: false, source: null, defaultVoice: '' };

// Edited as text and saved on blur, so typing "1" on the way to "150" is not clamped mid-entry.
function ReplyLimitInput({ value, label, onCommit }: { value: number; label: string; onCommit: (value: number) => void }) {
  // Essential UI state: the unsaved text while the field has focus.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const parsed = Number(draft);
    if (draft !== null && Number.isFinite(parsed)) {
      onCommit(Math.max(TALK_AGENT_REPLY_LIMIT_RANGE.min, Math.min(TALK_AGENT_REPLY_LIMIT_RANGE.max, Math.round(parsed))));
    }
    setDraft(null);
  };
  return (
    <input
      type="number"
      inputMode="numeric"
      aria-label={label}
      min={TALK_AGENT_REPLY_LIMIT_RANGE.min}
      max={TALK_AGENT_REPLY_LIMIT_RANGE.max}
      value={draft ?? String(value)}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
      className={`${inputClass} w-24 shrink-0 text-right`}
    />
  );
}

async function readStatus(response: Response): Promise<RealtimeStatus> {
  return response.ok ? (await response.json() as RealtimeStatus) : UNKNOWN_STATUS;
}

function AdjustmentSlider({ label, value, resetLabel, onChange }: {
  label: string;
  value: number;
  resetLabel: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block space-y-1">
      <span className="flex items-center justify-between text-sm font-medium text-foreground">
        {label}
        <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
          <span className="w-8 text-right tabular-nums">{value}</span>
          <button type="button" className="text-primary hover:underline disabled:opacity-40" disabled={value === 0} onClick={() => onChange(0)}>
            {resetLabel}
          </button>
        </span>
      </span>
      <input
        type="range"
        min={-50}
        max={100}
        step={1}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="w-full accent-primary"
      />
    </label>
  );
}

/** Rendered by Settings for the "talk" tab: preferences for the doubao-voice realtime call page. */
export default function TalkSettingsTab() {
  const { t } = useTranslation('settings');
  const { config, update } = useTalkConfig();
  // Essential UI state: whether the server has a Doubao key, shown as the connection badge.
  const [status, setStatus] = useState<RealtimeStatus | null>(null);
  // Essential UI state: the custom voice input stays open even while its value is empty.
  const [customVoiceOpen, setCustomVoiceOpen] = useState(
    () => Boolean(config.voice) && !TALK_VOICE_OPTIONS.some((option) => option.id === config.voice),
  );

  // Essential UI state: the key being typed. Cleared after saving, because the
  // saved key never comes back from the server.
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  // Essential UI state: save/remove progress and its one-line result.
  const [keyAction, setKeyAction] = useState<'saving' | 'removing' | null>(null);
  const [keyMessage, setKeyMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void api.voice.realtimeStatus()
      .then(readStatus)
      .then((value) => { if (!cancelled) setStatus(value); })
      .catch(() => { if (!cancelled) setStatus(UNKNOWN_STATUS); });
    return () => { cancelled = true; };
  }, []);

  const saveApiKey = async () => {
    const apiKey = apiKeyDraft.trim();
    if (!apiKey) return;
    setKeyAction('saving');
    setKeyMessage(null);
    try {
      const response = await api.voice.saveRealtimeApiKey(apiKey);
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string } | null;
        setKeyMessage({ tone: 'error', text: body?.error ?? t('talkSettings.apiKeySaveFailed') });
        return;
      }
      setStatus(await readStatus(response));
      setApiKeyDraft('');
      setKeyMessage({ tone: 'ok', text: t('talkSettings.apiKeySaved') });
    } catch {
      setKeyMessage({ tone: 'error', text: t('talkSettings.apiKeySaveFailed') });
    } finally {
      setKeyAction(null);
    }
  };

  const removeApiKey = async () => {
    setKeyAction('removing');
    setKeyMessage(null);
    try {
      const response = await api.voice.clearRealtimeApiKey();
      setStatus(await readStatus(response));
      setKeyMessage({ tone: 'ok', text: t('talkSettings.apiKeyRemoved') });
    } catch {
      setKeyMessage({ tone: 'error', text: t('talkSettings.apiKeySaveFailed') });
    } finally {
      setKeyAction(null);
    }
  };

  const statusDescription = status?.source === 'user'
    ? t('talkSettings.statusSourceUser')
    : status?.source === 'environment'
      ? t('talkSettings.statusSourceEnvironment')
      : t('talkSettings.statusMissingDescription');

  const defaultVoiceLabel = TALK_VOICE_OPTIONS.find((option) => option.id === status?.defaultVoice)?.label ?? status?.defaultVoice;
  const voiceSelectValue = customVoiceOpen ? CUSTOM_VOICE : config.voice;
  const sensitivities: TalkBargeInSensitivity[] = ['low', 'medium', 'high'];
  const sensitivityLabels: Record<TalkBargeInSensitivity, string> = {
    low: t('talkSettings.sensitivityLow'),
    medium: t('talkSettings.sensitivityMedium'),
    high: t('talkSettings.sensitivityHigh'),
  };

  return (
    <div className="space-y-8">
      <SettingsSection title={t('talkSettings.title')} description={t('talkSettings.description')}>
        <div className="flex items-center justify-between rounded-lg border border-border p-3">
          <div className="pr-3">
            <div className="text-sm font-medium text-foreground">{t('talkSettings.enable')}</div>
            <div className="text-xs text-muted-foreground">{t('talkSettings.enableDescription')}</div>
          </div>
          <SettingsToggle checked={config.enabled} onChange={(enabled) => update({ enabled })} ariaLabel={t('talkSettings.enable')} />
        </div>
      </SettingsSection>

      {config.enabled && (
      <>
      <SettingsSection title={t('talkSettings.statusTitle')}>
        <div className="space-y-3 rounded-lg border border-border p-3">
          <div className="flex items-start justify-between gap-3">
            <div className="text-xs text-muted-foreground">{status === null ? t('talkSettings.statusChecking') : statusDescription}</div>
            <span
              className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${
                status === null
                  ? 'bg-muted text-muted-foreground'
                  : status.configured
                    ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    : 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
              }`}
            >
              {status === null ? t('talkSettings.statusChecking') : status.configured ? t('talkSettings.statusConfigured') : t('talkSettings.statusMissing')}
            </span>
          </div>

          <form
            className="space-y-1"
            onSubmit={(event) => {
              event.preventDefault();
              void saveApiKey();
            }}
          >
            <span className="text-sm font-medium text-foreground">{t('talkSettings.apiKey')}</span>
            <div className="flex gap-2">
              <input
                className={inputClass}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={apiKeyDraft}
                placeholder={status?.source === 'user' ? `•••••••• ${t('talkSettings.apiKeyReplacePlaceholder')}` : t('talkSettings.apiKeyPlaceholder')}
                onChange={(event) => setApiKeyDraft(event.target.value)}
              />
              <button
                type="submit"
                disabled={!apiKeyDraft.trim() || keyAction !== null}
                className="shrink-0 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {keyAction === 'saving' ? t('talkSettings.saving') : t('talkSettings.save')}
              </button>
              {status?.source === 'user' && (
                <button
                  type="button"
                  disabled={keyAction !== null}
                  onClick={() => void removeApiKey()}
                  className="shrink-0 rounded-md border border-border px-3 py-2 text-sm text-destructive hover:bg-destructive/10 disabled:opacity-50"
                >
                  {t('talkSettings.remove')}
                </button>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('talkSettings.apiKeyDescription')}</p>
            {keyMessage && (
              <p className={`text-xs ${keyMessage.tone === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>{keyMessage.text}</p>
            )}
          </form>
        </div>
      </SettingsSection>

      <SettingsSection title={t('talkSettings.voiceTitle')}>
        <div className="space-y-4">
          <label className="block space-y-1">
            <span className="text-sm font-medium text-foreground">{t('talkSettings.voice')}</span>
            <select
              className={inputClass}
              value={voiceSelectValue}
              onChange={(event) => {
                const value = event.target.value;
                if (value === CUSTOM_VOICE) {
                  setCustomVoiceOpen(true);
                  return;
                }
                setCustomVoiceOpen(false);
                update({ voice: value });
              }}
            >
              <option value="">
                {t('talkSettings.voiceDefault')}{defaultVoiceLabel ? `（${defaultVoiceLabel}）` : ''}
              </option>
              {TALK_VOICE_OPTIONS.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
              <option value={CUSTOM_VOICE}>{t('talkSettings.voiceCustom')}</option>
            </select>
          </label>
          {customVoiceOpen && (
            <input
              className={inputClass}
              autoComplete="off"
              placeholder={t('talkSettings.voiceCustomPlaceholder')}
              value={config.voice}
              onChange={(event) => update({ voice: event.target.value.trim() })}
            />
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <AdjustmentSlider label={t('talkSettings.speed')} resetLabel={t('talkSettings.reset')} value={config.speed} onChange={(speed) => update({ speed })} />
            <AdjustmentSlider label={t('talkSettings.loudness')} resetLabel={t('talkSettings.reset')} value={config.loudness} onChange={(loudness) => update({ loudness })} />
          </div>
        </div>
      </SettingsSection>

      <SettingsSection title={t('talkSettings.promptTitle')} description={t('talkSettings.promptDescription')}>
        <textarea
          className={`${inputClass} min-h-24 resize-y`}
          value={config.instructions}
          maxLength={4000}
          placeholder="你是一个帮助开发者分析代码和解决问题的中文语音助手。"
          onChange={(event) => update({ instructions: event.target.value })}
        />
      </SettingsSection>

      <SettingsSection title={t('talkSettings.callTitle')}>
        <div className="space-y-3">
          <div className="flex items-center justify-between rounded-lg border border-border p-3">
            <div className="pr-3">
              <div className="text-sm font-medium text-foreground">{t('talkSettings.autoBargeIn')}</div>
              <div className="text-xs text-muted-foreground">{t('talkSettings.autoBargeInDescription')}</div>
            </div>
            <SettingsToggle checked={config.autoBargeIn} onChange={(autoBargeIn) => update({ autoBargeIn })} ariaLabel={t('talkSettings.autoBargeIn')} />
          </div>
          {config.autoBargeIn && (
            <div className="rounded-lg border border-border p-3">
              <div className="mb-2 text-sm font-medium text-foreground">{t('talkSettings.sensitivity')}</div>
              <div className="grid grid-cols-3 gap-2">
                {sensitivities.map((level) => (
                  <button
                    key={level}
                    type="button"
                    onClick={() => update({ bargeInSensitivity: level })}
                    className={`rounded-md border px-2 py-1.5 text-xs transition-colors ${
                      config.bargeInSensitivity === level
                        ? 'border-primary bg-primary/10 text-foreground'
                        : 'border-border text-muted-foreground hover:bg-muted'
                    }`}
                  >
                    {sensitivityLabels[level]}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between rounded-lg border border-border p-3">
            <div className="pr-3">
              <div className="text-sm font-medium text-foreground">{t('talkSettings.showSubtitles')}</div>
              <div className="text-xs text-muted-foreground">{t('talkSettings.showSubtitlesDescription')}</div>
            </div>
            <SettingsToggle checked={config.showSubtitles} onChange={(showSubtitles) => update({ showSubtitles })} ariaLabel={t('talkSettings.showSubtitles')} />
          </div>
          <p className="text-xs text-muted-foreground">{t('talkSettings.note')}</p>
        </div>
      </SettingsSection>

      <SettingsSection title={t('talkSettings.agentTitle')} description={t('talkSettings.agentDescription')}>
        <div className="flex items-center justify-between rounded-lg border border-border p-3">
          <div className="pr-3">
            <div className="text-sm font-medium text-foreground">{t('talkSettings.agentReplyLimit')}</div>
            <div className="text-xs text-muted-foreground">
              {t('talkSettings.agentReplyLimitDescription', TALK_AGENT_REPLY_LIMIT_RANGE)}
            </div>
          </div>
          <ReplyLimitInput
            value={config.agentReplyCharLimit}
            label={t('talkSettings.agentReplyLimit')}
            onCommit={(agentReplyCharLimit) => update({ agentReplyCharLimit })}
          />
        </div>
      </SettingsSection>
      </>
      )}
    </div>
  );
}
