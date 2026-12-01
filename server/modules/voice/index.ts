// voiceRoutes: used by the server entrypoint to mount authenticated STT/TTS endpoints.
export { voiceRoutes } from './voice.module.js';
// realtimeVoiceService: used by the server entrypoint to serve realtime voice over the chat WebSocket.
export { realtimeVoiceService } from './voice.module.js';
