import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Mic, MicOff, Phone, PhoneOff, Square } from 'lucide-react';

import { Button, Card } from '@/shared/ui';
import { createBargeInDetector } from '@/modules/doubao-voice/audio/barge-in-detector';
import { useDoubaoVoiceCapture } from '@/modules/doubao-voice/hooks/useDoubaoVoiceCapture';
import { useDoubaoVoicePlayback } from '@/modules/doubao-voice/hooks/useDoubaoVoicePlayback';
import { useDoubaoVoiceSession } from '@/modules/doubao-voice/hooks/useDoubaoVoiceSession';

type DoubaoVoicePanelProps = {
  isActive: boolean;
};

const STATUS_LABELS = {
  idle: '未开始',
  connecting: '连接中',
  ready: '已就绪',
  listening: '正在倾听',
  speaking: '正在回答',
  reconnecting: '重连中',
  closed: '已关闭',
  error: '错误',
} as const;

/** Rendered by WorkspaceMain as the first project-owned realtime voice surface. */
export default function DoubaoVoicePanel({ isActive }: DoubaoVoicePanelProps) {
  const playback = useDoubaoVoicePlayback();
  const capture = useDoubaoVoiceCapture();
  const {
    clear: clearPlayback,
    enqueue: enqueuePlayback,
    flush: flushPlayback,
    reset: resetPlayback,
    start: startPlayback,
    stop: stopPlayback,
  } = playback;
  const session = useDoubaoVoiceSession({
    onAudio: enqueuePlayback,
    onAudioClear: clearPlayback,
    onAudioReset: resetPlayback,
    onAudioDone: flushPlayback,
  });
  const {
    close: closeSession,
    cancel: cancelSession,
    sendAudio,
    start: startSessionConnection,
    mute: muteSession,
    unmute: unmuteSession,
  } = session;
  const { start: startCapture, stop: stopCapture, isCapturing, error: captureError } = capture;
  const sessionStatusRef = useRef(session.status);
  const bargeInRef = useRef(createBargeInDetector());

  useEffect(() => {
    sessionStatusRef.current = session.status;
  }, [session.status]);

  const isRunning = session.status !== 'idle' && session.status !== 'closed' && session.status !== 'error';
  const statusLabel = STATUS_LABELS[session.status];
  const buttonLabel = useMemo(() => {
    if (capture.isCapturing) return '停止麦克风';
    if (isRunning) return '开始麦克风';
    return '开始会话';
  }, [capture.isCapturing, isRunning]);

  const stopSession = useCallback(() => {
    stopCapture();
    closeSession();
    stopPlayback();
  }, [closeSession, stopCapture, stopPlayback]);

  const handleInputLevel = useCallback((level: number, durationMs: number) => {
    if (bargeInRef.current.update(level, durationMs, sessionStatusRef.current === 'speaking')) {
      cancelSession();
    }
  }, [cancelSession]);

  const startSession = useCallback(async () => {
    await startPlayback();
    const started = startSessionConnection();
    if (!started) return;
    try {
      await startCapture(sendAudio, handleInputLevel);
      unmuteSession();
    } catch {
      closeSession();
    }
  }, [closeSession, handleInputLevel, sendAudio, startCapture, startPlayback, startSessionConnection, unmuteSession]);

  const toggleCapture = useCallback(() => {
    if (!isRunning) {
      void startSession();
      return;
    }
    if (isCapturing) {
      stopCapture();
      muteSession();
      return;
    }
    void startCapture(sendAudio, handleInputLevel).then(() => unmuteSession());
  }, [handleInputLevel, isCapturing, isRunning, muteSession, sendAudio, startCapture, stopCapture, startSession, unmuteSession]);

  useEffect(() => {
    if (!isActive) stopSession();
  }, [isActive, stopSession]);

  // Unmounting while active (workspace switch, route change) must release the
  // microphone and upstream session too; the effect above only covers hiding.
  const stopSessionRef = useRef(stopSession);
  useEffect(() => {
    stopSessionRef.current = stopSession;
  }, [stopSession]);
  useEffect(() => () => stopSessionRef.current(), []);

  // A fatal error ends the session; stop the mic so no audio is captured for nothing.
  useEffect(() => {
    if (session.status !== 'error') return;
    stopCapture();
    stopPlayback();
  }, [session.status, stopCapture, stopPlayback]);

  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto bg-background p-4 sm:p-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <Card className="overflow-hidden border-border/60 bg-card/80 shadow-sm">
          <div className="flex items-center justify-between border-b border-border/50 px-4 py-3">
            <div>
              <h2 className="text-base font-semibold text-foreground">豆包实时语音</h2>
              <p className="mt-1 text-xs text-muted-foreground">项目内集成调试版 · 16kHz 输入 / 24kHz 输出</p>
            </div>
            <span className="rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">{statusLabel}</span>
          </div>

          <div className="grid gap-4 p-4 sm:grid-cols-[1fr_auto] sm:p-6">
            <div className="space-y-3">
              <div className="rounded-xl border border-border/50 bg-background/70 p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">用户</p>
                <p className="mt-2 min-h-6 text-sm text-foreground">{session.userTranscript || '等待语音输入…'}</p>
              </div>
              <div className="rounded-xl border border-border/50 bg-background/70 p-4">
                <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">豆包</p>
                <p className="mt-2 min-h-6 text-sm text-foreground">{session.assistantTranscript || '等待模型回答…'}</p>
              </div>
            </div>

            <div className="flex min-w-40 flex-col items-center justify-center gap-3 rounded-xl bg-muted/30 p-4">
              <div className={`flex h-24 w-24 items-center justify-center rounded-full border-4 ${isRunning ? 'border-primary/60 bg-primary/10' : 'border-border bg-background'}`}>
                {isCapturing ? <Mic className="h-8 w-8 text-primary" /> : <MicOff className="h-8 w-8 text-muted-foreground" />}
              </div>
              <div className="flex flex-wrap justify-center gap-2">
                <Button size="sm" onClick={toggleCapture} disabled={!session.isConnected && !isRunning}>
                  {isCapturing ? <MicOff className="mr-1.5 h-4 w-4" /> : <Mic className="mr-1.5 h-4 w-4" />}
                  {buttonLabel}
                </Button>
                <Button size="sm" variant="outline" onClick={cancelSession} disabled={session.status !== 'speaking'}>
                  <Square className="mr-1.5 h-4 w-4" />
                  打断
                </Button>
                <Button size="sm" variant="outline" onClick={stopSession} disabled={!isRunning}>
                  {session.status === 'closed' ? <PhoneOff className="mr-1.5 h-4 w-4" /> : <Phone className="mr-1.5 h-4 w-4" />}
                  结束
                </Button>
              </div>
            </div>
          </div>

          {(captureError || session.error) && (
            <div className="border-t border-destructive/20 bg-destructive/5 px-4 py-3 text-sm text-destructive">
              {captureError || session.error}
            </div>
          )}
        </Card>

        <Card className="border-border/60 bg-muted/20 p-4 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">调试信息</p>
          <dl className="mt-3 grid gap-2 sm:grid-cols-3">
            <div><dt>WebSocket</dt><dd className="text-foreground">{session.isConnected ? 'connected' : 'disconnected'}</dd></div>
            <div><dt>输入</dt><dd className="text-foreground">16kHz PCM / 20ms</dd></div>
            <div><dt>输出</dt><dd className="text-foreground">24kHz PCM</dd></div>
          </dl>
        </Card>
      </div>
    </div>
  );
}
