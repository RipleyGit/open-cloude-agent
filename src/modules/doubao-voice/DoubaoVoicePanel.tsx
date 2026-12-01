import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { Bot, Captions, CaptionsOff, Hand, Mic, MicOff, Phone, PhoneOff, ShieldQuestion, X } from 'lucide-react';

import { createBargeInDetector } from '@/modules/doubao-voice/audio/barge-in-detector';
import { useConversationLog } from '@/modules/doubao-voice/hooks/useConversationLog';
import { useDoubaoVoiceCapture } from '@/modules/doubao-voice/hooks/useDoubaoVoiceCapture';
import { useDoubaoVoicePlayback } from '@/modules/doubao-voice/hooks/useDoubaoVoicePlayback';
import { useDoubaoVoiceSession } from '@/modules/doubao-voice/hooks/useDoubaoVoiceSession';
import { useVoiceAgentRelay } from '@/modules/doubao-voice/hooks/useVoiceAgentRelay';
import type { DoubaoVoiceMessage, DoubaoVoiceStatus } from '@/modules/doubao-voice/hooks/useDoubaoVoiceSession';
import { useTalkConfig } from '@/shared/hooks/useTalkConfig';
import { TALK_BARGE_IN_THRESHOLDS } from '@/shared/talkConfig';
import type { TalkConfig } from '@/shared/talkConfig';
import type { VoiceAgentBridge } from '@/shared/types';
import { cn } from '@/shared/utils';

type DoubaoVoicePanelProps = {
  isActive: boolean;
  /** Project whose `.conversation` folder stores and supplies the call logs; null disables logging. */
  projectId: string | null;
  /** The chat composer's bridge; spoken project tasks are sent to the selected session through it. */
  agentBridgeRef: RefObject<VoiceAgentBridge | null>;
  /** Closes the overlay; WorkspaceMain unmounts the panel, which ends any call. */
  onExit?: () => void;
};

const STATUS_HINTS: Record<DoubaoVoiceStatus, string> = {
  idle: '点击下方按钮开始通话',
  connecting: '正在接通…',
  ready: '你可以开始说话',
  listening: '你可以开始说话',
  speaking: '正在回答，直接说话即可打断',
  reconnecting: '网络波动，正在重连…',
  closed: '通话已结束',
  error: '通话出错',
};

function formatDuration(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

// Session config from 设置 → 对话; empty fields fall back to the server defaults.
function buildSessionConfig(talk: TalkConfig) {
  const instructions = talk.instructions.trim();
  return {
    ...(instructions ? { instructions } : {}),
    ...(talk.voice ? { voice: talk.voice } : {}),
    speed: talk.speed,
    loudness: talk.loudness,
  };
}

type RoundButtonProps = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  tone?: 'muted' | 'active' | 'danger' | 'call';
  children: ReactNode;
};

// Built from the app's theme tokens so the call matches light and dark themes.
const ROUND_BUTTON_TONES: Record<NonNullable<RoundButtonProps['tone']>, string> = {
  muted: 'border border-border/60 bg-background/60 text-muted-foreground hover:bg-accent hover:text-foreground',
  active: 'border border-border/60 bg-background text-foreground shadow-sm hover:bg-accent',
  danger: 'bg-destructive text-destructive-foreground shadow-md shadow-destructive/20 hover:bg-destructive/90',
  call: 'bg-primary text-primary-foreground shadow-lg shadow-primary/25 hover:bg-primary/90',
};

function SubtitleBubble({ role, text, muted = false }: Pick<DoubaoVoiceMessage, 'role' | 'text'> & { muted?: boolean }) {
  return (
    <div className={cn('flex', role === 'user' ? 'justify-end' : 'justify-start', muted && 'opacity-60')}>
      <p
        className={cn(
          'max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed shadow-sm sm:text-[15px]',
          role === 'user'
            ? 'rounded-br-md bg-primary text-primary-foreground'
            : 'rounded-bl-md border border-border/60 bg-card/80 text-card-foreground',
        )}
      >
        {text}
      </p>
    </div>
  );
}

function Divider({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 py-1 text-xs text-muted-foreground/70">
      <span className="h-px flex-1 bg-border/60" />
      {label}
      <span className="h-px flex-1 bg-border/60" />
    </div>
  );
}

function RoundButton({ label, onClick, disabled, tone = 'muted', children }: RoundButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'flex h-14 w-14 shrink-0 items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40 sm:h-16 sm:w-16',
        ROUND_BUTTON_TONES[tone],
      )}
    >
      {children}
    </button>
  );
}

/** Rendered by WorkspaceMain as the frosted realtime voice call overlay, opened from the chat composer's phone button. */
export default function DoubaoVoicePanel({ isActive, projectId, agentBridgeRef, onExit }: DoubaoVoicePanelProps) {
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
  const { config: talkConfig } = useTalkConfig();
  // The relay answers tool calls through the session, which is created after it.
  const sendToolResultRef = useRef<((callId: string, output: string) => void) | null>(null);
  const sendToolResultLater = useCallback((callId: string, output: string) => {
    sendToolResultRef.current?.(callId, output);
  }, []);
  const agentRelay = useVoiceAgentRelay({
    agentBridgeRef,
    sendToolResult: sendToolResultLater,
    replyCharLimit: talkConfig.agentReplyCharLimit,
  });
  const { handleToolCalls, handleUserUtterance, reset: resetAgentRelay } = agentRelay;
  const session = useDoubaoVoiceSession({
    onAudio: enqueuePlayback,
    onAudioClear: clearPlayback,
    onAudioReset: resetPlayback,
    onAudioDone: flushPlayback,
    onToolCalls: handleToolCalls,
    onUserUtterance: handleUserUtterance,
  });
  useEffect(() => {
    sendToolResultRef.current = session.sendToolResult;
  }, [session.sendToolResult]);
  const {
    close: closeSession,
    cancel: cancelSession,
    sendAudio,
    start: startSessionConnection,
    mute: muteSession,
    unmute: unmuteSession,
  } = session;
  const { start: startCapture, stop: stopCapture, isCapturing, error: captureError } = capture;
  const conversationLog = useConversationLog(projectId);
  const { begin: beginLog, record: recordLog, finish: finishLog } = conversationLog;
  const sessionStatusRef = useRef(session.status);
  // Null when automatic interrupt is turned off in 设置 → 对话.
  const bargeInRef = useRef<ReturnType<typeof createBargeInDetector> | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Essential UI state: subtitles can be hidden during a call; on by default.
  const [showSubtitles, setShowSubtitles] = useState(() => talkConfig.showSubtitles);
  // Essential UI state: height of the floating controls, reserved at the end of the log.
  const [controlsHeight, setControlsHeight] = useState(0);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  // Essential UI state: elapsed call time shown under the status hint.
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    sessionStatusRef.current = session.status;
  }, [session.status]);

  useEffect(() => {
    bargeInRef.current = talkConfig.autoBargeIn
      ? createBargeInDetector({ threshold: TALK_BARGE_IN_THRESHOLDS[talkConfig.bargeInSensitivity] })
      : null;
  }, [talkConfig.autoBargeIn, talkConfig.bargeInSensitivity]);

  const isRunning = session.status !== 'idle' && session.status !== 'closed' && session.status !== 'error';

  useEffect(() => {
    if (!isRunning) return undefined;
    const startedAt = Date.now();
    const timer = setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => {
      clearInterval(timer);
      setElapsedSeconds(0);
    };
  }, [isRunning]);

  useEffect(() => {
    const element = controlsRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => setControlsHeight(element.offsetHeight));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Keep the newest bubble in view as subtitles stream in.
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ block: 'end' });
  }, [controlsHeight, conversationLog.history, session.messages, showSubtitles]);

  useEffect(() => {
    recordLog(session.messages);
  }, [recordLog, session.messages]);

  // A call that ends on its own (fatal error, Doubao closing it) is logged
  // here; user-initiated ends log first, so these become no-ops.
  useEffect(() => {
    if (session.status === 'error') finishLog('error');
    if (session.status === 'closed') finishLog('closed');
  }, [finishLog, session.status]);

  // Reloading or closing the tab mid-call still writes the log.
  useEffect(() => {
    const handlePageHide = () => finishLog('interrupted', { keepalive: true });
    window.addEventListener('pagehide', handlePageHide);
    return () => window.removeEventListener('pagehide', handlePageHide);
  }, [finishLog]);

  const stopSession = useCallback(() => {
    finishLog('manual');
    // Stops waiting for the Agent; its turn keeps running in the chat.
    resetAgentRelay();
    stopCapture();
    closeSession();
    stopPlayback();
  }, [closeSession, finishLog, resetAgentRelay, stopCapture, stopPlayback]);

  const handleInputLevel = useCallback((level: number, durationMs: number) => {
    if (bargeInRef.current?.update(level, durationMs, sessionStatusRef.current === 'speaking')) {
      cancelSession();
    }
  }, [cancelSession]);

  const startSession = useCallback(async () => {
    await startPlayback();
    const started = startSessionConnection(buildSessionConfig(talkConfig));
    if (!started) return;
    beginLog();
    try {
      await startCapture(sendAudio, handleInputLevel);
      unmuteSession();
    } catch {
      closeSession();
    }
  }, [beginLog, closeSession, handleInputLevel, sendAudio, startCapture, startPlayback, startSessionConnection, talkConfig, unmuteSession]);

  const toggleMicrophone = useCallback(() => {
    if (isCapturing) {
      stopCapture();
      muteSession();
      return;
    }
    void startCapture(sendAudio, handleInputLevel).then(() => unmuteSession(), () => {});
  }, [handleInputLevel, isCapturing, muteSession, sendAudio, startCapture, stopCapture, unmuteSession]);

  const exit = useCallback(() => {
    stopSession();
    onExit?.();
  }, [onExit, stopSession]);

  useEffect(() => {
    if (!isActive) stopSession();
  }, [isActive, stopSession]);

  // Unmounting (closing the overlay, switching workspace) releases the
  // microphone and the upstream session.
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

  const errorMessage = captureError || session.error;
  const statusHint = session.status === 'error' && errorMessage ? errorMessage : STATUS_HINTS[session.status];
  const isSpeaking = session.status === 'speaking';
  const isWaiting = session.status === 'connecting' || session.status === 'reconnecting';

  return (
    <div className="relative h-full min-h-0 overflow-hidden bg-background/55 text-foreground backdrop-blur-2xl backdrop-saturate-150">
      {/* Subtitles fill the whole overlay as a chat log (the user on the right,
          Doubao on the left) and scroll underneath the floating controls. */}
      <div className="absolute inset-0 overflow-y-auto px-4 pt-6 sm:px-8">
        {showSubtitles && (
          <div className="mx-auto flex max-w-2xl flex-col gap-3">
            {/* The project's last three stored calls, oldest first. */}
            {conversationLog.history.map((record) => (
              <div key={record.fileName} className="flex flex-col gap-3">
                <Divider label={record.startedAt || record.fileName} />
                {record.messages.map((message, index) => (
                  <SubtitleBubble key={index} role={message.role} text={message.text} muted />
                ))}
              </div>
            ))}
            {conversationLog.history.length > 0 && (isRunning || session.messages.length > 0) && (
              <Divider label="本次对话" />
            )}
            {session.messages.map((message) => (
              <SubtitleBubble key={message.id} role={message.role} text={message.text} />
            ))}
          </div>
        )}
        {/* As tall as the controls, so scrolling to it keeps the newest bubble above them. */}
        <div ref={messagesEndRef} aria-hidden="true" style={{ height: controlsHeight }} />
      </div>

      {/* Status and controls float over the log; the fade keeps them readable. */}
      <div
        ref={controlsRef}
        className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center gap-4 bg-gradient-to-t from-background via-background/80 to-transparent px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-12"
      >
        <div className="flex h-3 items-center gap-1.5" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <span
              key={index}
              style={{ animationDelay: `${index * 150}ms` }}
              className={cn(
                'h-2 w-2 rounded-full bg-primary/70',
                isSpeaking && 'animate-bounce',
                isWaiting && 'animate-pulse',
                !isRunning && 'opacity-30',
              )}
            />
          ))}
        </div>
        {isRunning && agentRelay.activity.phase !== 'idle' && (
          <p className="flex max-w-md items-center gap-1.5 rounded-full border border-border/60 bg-background/80 px-3 py-1 text-xs text-foreground shadow-sm">
            {agentRelay.activity.phase === 'running' ? (
              <>
                <Bot className="h-3.5 w-3.5 shrink-0 animate-pulse text-primary" />
                Agent 正在处理…
              </>
            ) : (
              <>
                <ShieldQuestion className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                <span className="truncate">等待你确认：{agentRelay.activity.operation}</span>
              </>
            )}
          </p>
        )}
        <div className="text-center">
          <p className={cn('text-sm sm:text-base', session.status === 'error' ? 'text-destructive' : 'text-muted-foreground')}>
            {isRunning && <span className="mr-2 tabular-nums">{formatDuration(elapsedSeconds)}</span>}
            {statusHint}
          </p>
          {captureError && session.status !== 'error' && <p className="mt-1 max-w-md text-xs text-destructive">{captureError}</p>}
        </div>

        <div className="pointer-events-auto flex items-center gap-5 sm:gap-8">
          {isRunning ? (
            <>
              <RoundButton label={isCapturing ? '关闭麦克风' : '打开麦克风'} tone={isCapturing ? 'active' : 'muted'} onClick={toggleMicrophone}>
                {isCapturing ? <Mic className="h-6 w-6" /> : <MicOff className="h-6 w-6" />}
              </RoundButton>
              {/* Manual interrupt; speaking over Doubao also interrupts when enabled in settings. */}
              <RoundButton label="打断" tone={isSpeaking ? 'active' : 'muted'} onClick={cancelSession} disabled={!isSpeaking}>
                <Hand className="h-6 w-6" />
              </RoundButton>
              <RoundButton label={showSubtitles ? '隐藏字幕' : '显示字幕'} tone={showSubtitles ? 'active' : 'muted'} onClick={() => setShowSubtitles((value) => !value)}>
                {showSubtitles ? <Captions className="h-6 w-6" /> : <CaptionsOff className="h-6 w-6" />}
              </RoundButton>
              <RoundButton label="挂断" tone="danger" onClick={exit}>
                <PhoneOff className="h-6 w-6" />
              </RoundButton>
            </>
          ) : (
            <>
              <RoundButton label="关闭对话" onClick={exit}>
                <X className="h-6 w-6" />
              </RoundButton>
              <RoundButton label="开始通话" tone="call" onClick={() => void startSession()} disabled={!session.isConnected}>
                <Phone className="h-6 w-6" fill="currentColor" />
              </RoundButton>
            </>
          )}
        </div>

        <p className="text-xs text-muted-foreground/70">内容由 AI 生成</p>
      </div>
    </div>
  );
}
