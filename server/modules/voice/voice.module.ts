import multer from 'multer';

import { credentialsDb, projectsDb } from '@/modules/database/index.js';

import { createConversationLogService } from './realtime/conversation-log.service.js';
import { createDoubaoRealtimeSettingsService } from './realtime/doubao-realtime-settings.service.js';
import { createDoubaoRealtimeVoiceService } from './realtime/doubao-realtime.service.js';
import { createVoiceRouter } from './voice.routes.js';
import { createVoiceService } from './voice.service.js';

const DEFAULT_VOICE_TIMEOUT_MS = 300_000;
const parsedTimeoutMs = Number(process.env.VOICE_TIMEOUT_MS);
const voiceTimeoutMs = Number.isFinite(parsedTimeoutMs) && parsedTimeoutMs > 0
  ? parsedTimeoutMs
  : DEFAULT_VOICE_TIMEOUT_MS;

const voiceService = createVoiceService({
  defaults: {
    // The server-controlled URL is intentional: frontend-configured custom
    // backends are called directly by the browser and never become SSRF input.
    baseUrl: (process.env.VOICE_API_BASE_URL || '').replace(/\/$/, ''),
    apiKey: process.env.VOICE_API_KEY || '',
    sttModel: process.env.VOICE_STT_MODEL || 'whisper-1',
    ttsModel: process.env.VOICE_TTS_MODEL || 'tts-1',
    ttsVoice: process.env.VOICE_TTS_VOICE || 'alloy',
  },
  timeoutMs: voiceTimeoutMs,
  fetchBackend: async (url, options) => {
    const abortController = new AbortController();
    const timeoutHandle = setTimeout(() => abortController.abort(), voiceTimeoutMs);
    try {
      return await fetch(url, {
        redirect: 'manual',
        ...options,
        signal: abortController.signal,
      });
    } finally {
      clearTimeout(timeoutHandle);
    }
  },
});

const DEFAULT_REALTIME_VOICE = process.env.DOUBAO_REALTIME_VOICE || 'zh_female_vv_jupiter_bigtts';

const realtimeSettings = createDoubaoRealtimeSettingsService({
  credentials: {
    list: (userId, type) => credentialsDb.getCredentials(userId, type).map((row) => ({ id: Number(row.id) })),
    create: (userId, name, type, value) => credentialsDb.createCredential(userId, name, type, value),
    remove: (userId, id) => credentialsDb.deleteCredential(userId, id),
    getActive: (userId, type) => credentialsDb.getActiveCredential(userId, type),
  },
  environmentApiKey: process.env.DOUBAO_REALTIME_API_KEY || '',
  defaultVoice: DEFAULT_REALTIME_VOICE,
});

/** Realtime voice gateway for the chat WebSocket; resolves each user's Doubao key. */
export const realtimeVoiceService = createDoubaoRealtimeVoiceService({
  resolveApiKey: (userId) => realtimeSettings.resolveApiKey(userId),
  defaultVoice: DEFAULT_REALTIME_VOICE,
  defaultInstructions: process.env.DOUBAO_REALTIME_INSTRUCTIONS
    || '你是一个帮助开发者分析代码和解决问题的中文语音助手。',
});

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

/** Voice router assembled for the server entrypoint. */
export const voiceRoutes = createVoiceRouter({
  voiceService,
  parseAudioUpload: audioUpload.single('audio'),
  realtimeSettings,
  conversationLogs: createConversationLogService({
    resolveProjectPath: (projectId) => projectsDb.getProjectPathById(projectId),
  }),
});
