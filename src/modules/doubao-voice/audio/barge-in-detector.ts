type BargeInOptions = {
  /** Microphone RMS (0..1) that counts as the user talking. */
  threshold?: number;
  /** How long the level must stay above the threshold before interrupting. */
  minDurationMs?: number;
};

/**
 * Decides when the user is talking over the assistant. Used by the voice
 * panel on every captured microphone frame. Echo cancellation is applied by
 * `getUserMedia`; the threshold and duration filter out the residual echo and
 * short noises. The streak resets whenever the assistant is not speaking or a
 * frame is quiet, and after each interrupt so one utterance cancels once.
 */
export function createBargeInDetector({ threshold = 0.035, minDurationMs = 120 }: BargeInOptions = {}) {
  let loudDurationMs = 0;

  return {
    /** Feeds one frame; returns true when the assistant should be interrupted. */
    update(level: number, durationMs: number, isAssistantSpeaking: boolean): boolean {
      if (!isAssistantSpeaking || level < threshold) {
        loudDurationMs = 0;
        return false;
      }
      loudDurationMs += durationMs;
      if (loudDurationMs < minDurationMs) return false;
      loudDurationMs = 0;
      return true;
    },
    reset(): void {
      loudDurationMs = 0;
    },
  };
}
