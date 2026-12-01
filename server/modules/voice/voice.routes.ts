import { Readable } from 'node:stream';

import express from 'express';

import type { VoiceRequestOverrides, VoiceService, VoiceServiceResult } from '@/shared/types.js';
import { asyncHandler } from '@/shared/utils.js';

import { parseConversationInput } from './realtime/conversation-log.service.js';
import type { createConversationLogService } from './realtime/conversation-log.service.js';
import type { createDoubaoRealtimeSettingsService } from './realtime/doubao-realtime-settings.service.js';

type VoiceRouterDependencies = {
  voiceService: VoiceService;
  parseAudioUpload: express.RequestHandler;
  /** Per-user Doubao realtime key; the routes never return the key itself. */
  realtimeSettings: ReturnType<typeof createDoubaoRealtimeSettingsService>;
  /** 对话 call logs stored under each project's `.conversation` folder. */
  conversationLogs: ReturnType<typeof createConversationLogService>;
};

const RECENT_CONVERSATION_COUNT = 3;

function readProjectId(value: unknown): string | null {
  return typeof value === 'string' && /^[\w-]{1,128}$/.test(value) ? value : null;
}

function readHeaderValue(value: string | string[] | undefined): string | undefined {
  const normalizedValue = Array.isArray(value) ? value[0] : value;
  const trimmedValue = normalizedValue?.trim();
  return trimmedValue || undefined;
}

function parseVoiceOverrides(request: express.Request): VoiceRequestOverrides {
  return {
    apiKey: readHeaderValue(request.headers['x-voice-api-key']),
    sttModel: readHeaderValue(request.headers['x-voice-stt-model']),
    ttsModel: readHeaderValue(request.headers['x-voice-tts-model']),
    ttsVoice: readHeaderValue(request.headers['x-voice-tts-voice']),
    ttsFormat: readHeaderValue(request.headers['x-voice-tts-format']),
  };
}

function requestUserId(request: express.Request): number | null {
  const id = Number((request as express.Request & { user?: { id?: number | string } }).user?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function sendFailure<TValue>(
  response: express.Response,
  result: VoiceServiceResult<TValue>,
): result is Extract<VoiceServiceResult<TValue>, { ok: false }> {
  if (result.ok) {
    return false;
  }

  response.status(result.status).json({ error: result.error });
  return true;
}

/**
 * Creates the transport-only router used by the Voice composition root. It is
 * exported for Voice route tests; other modules consume only the composed
 * router exposed from the Voice barrel.
 */
export function createVoiceRouter(dependencies: VoiceRouterDependencies): express.Router {
  const router = express.Router();

  router.get('/health', (_request, response) => {
    response.json(dependencies.voiceService.getHealth());
  });

  router.get('/realtime/status', (request, response) => {
    response.json(dependencies.realtimeSettings.getStatus(requestUserId(request)));
  });

  router.put('/realtime/api-key', (request, response) => {
    const userId = requestUserId(request);
    if (userId === null) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }
    const result = dependencies.realtimeSettings.saveApiKey(userId, request.body?.apiKey);
    if (!result.ok) {
      response.status(400).json({ error: result.error });
      return;
    }
    response.json(dependencies.realtimeSettings.getStatus(userId));
  });

  router.delete('/realtime/api-key', (request, response) => {
    const userId = requestUserId(request);
    if (userId === null) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }
    dependencies.realtimeSettings.clearApiKey(userId);
    response.json(dependencies.realtimeSettings.getStatus(userId));
  });

  router.get('/conversations', asyncHandler(async (request, response) => {
    const projectId = readProjectId(request.query.projectId);
    if (!projectId) {
      response.status(400).json({ error: 'projectId required' });
      return;
    }
    const result = await dependencies.conversationLogs.listRecent(projectId, RECENT_CONVERSATION_COUNT);
    if (!result.ok) {
      response.status(result.status).json({ error: result.error });
      return;
    }
    response.json({ conversations: result.value });
  }));

  router.post('/conversations', asyncHandler(async (request, response) => {
    const projectId = readProjectId(request.body?.projectId);
    const conversation = parseConversationInput(request.body);
    if (!projectId || !conversation) {
      response.status(400).json({ error: 'Invalid conversation' });
      return;
    }
    const result = await dependencies.conversationLogs.save(projectId, conversation);
    if (!result.ok) {
      response.status(result.status).json({ error: result.error });
      return;
    }
    response.json({ saved: result.value });
  }));

  router.post('/transcribe', (request, response, next) => {
    dependencies.parseAudioUpload(request, response, (uploadError?: unknown) => {
      if (uploadError) {
        const message = uploadError instanceof Error ? uploadError.message : String(uploadError);
        response.status(400).json({ error: message });
        return;
      }

      // Multer uses a callback API, so bridge its parsed request into the async
      // service call and forward unexpected rejections to Express middleware.
      void (async () => {
        if (!request.file) {
          response.status(400).json({ error: 'No audio uploaded' });
          return;
        }

        const result = await dependencies.voiceService.transcribe({
          audio: {
            bytes: request.file.buffer,
            mimeType: request.file.mimetype || 'audio/webm',
            fileName: request.file.originalname || 'recording.webm',
          },
          overrides: parseVoiceOverrides(request),
        });

        if (sendFailure(response, result)) {
          return;
        }

        response.json(result.value);
      })().catch(next);
    });
  });

  router.post('/tts', asyncHandler(async (request, response) => {
    const text = request.body?.text;
    if (typeof text !== 'string' || !text.trim()) {
      response.status(400).json({ error: 'text required' });
      return;
    }

    const result = await dependencies.voiceService.synthesizeSpeech({
      text,
      overrides: parseVoiceOverrides(request),
    });
    if (sendFailure(response, result)) {
      return;
    }

    response.setHeader('Content-Type', result.value.contentType);
    response.setHeader('Cache-Control', 'no-store');
    if (!result.value.body) {
      response.end();
      return;
    }

    Readable.fromWeb(result.value.body).on('error', (error) => response.destroy(error)).pipe(response);
  }));

  return router;
}
