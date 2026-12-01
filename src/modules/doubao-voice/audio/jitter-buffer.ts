type JitterBufferOptions = {
  /** Low watermark: audio that must be pending before playback starts or resumes after an underrun. */
  initialBufferSeconds?: number;
  /** High watermark: how far past `now` audio may be scheduled; the rest waits in the queue. */
  maxScheduleAheadSeconds?: number;
};

type ScheduleSource = (buffer: AudioBuffer, startTime: number) => void;

// Lead time between deciding to start and the first sample, so the node is
// created before its start time has already passed.
const START_LEAD_SECONDS = 0.02;

/**
 * Realtime PCM scheduler for streamed response audio. All methods take `now`
 * (the AudioContext clock) instead of the context, so the policy is testable
 * without Web Audio.
 *
 * - Duplicates: chunks carry the server's per-session sequence; a chunk whose
 *   sequence does not increase was already played and is dropped. The
 *   transport is ordered, so a lower sequence is a duplicate, never a late
 *   chunk that should be reordered.
 * - Low watermark: playback waits for `initialBufferSeconds` before starting.
 *   If the scheduled audio runs out (network stall), it stops and waits for
 *   the same runway again instead of playing each chunk as it trickles in.
 * - High watermark: at most `maxScheduleAheadSeconds` is handed to Web Audio.
 *   Scheduled nodes cannot be retimed, so keeping the rest queued keeps
 *   `clear()` cheap and the schedule correctable. The owner calls `pump()`
 *   whenever a scheduled chunk ends.
 */
export class PcmJitterBuffer {
  private readonly initialBufferSeconds: number;
  private readonly maxScheduleAheadSeconds: number;
  private pending: AudioBuffer[] = [];
  private pendingDuration = 0;
  private nextStartTime = 0;
  private isPlaying = false;
  private lastSequence = 0;
  private droppedChunks = 0;

  public constructor({ initialBufferSeconds = 0.1, maxScheduleAheadSeconds = 2 }: JitterBufferOptions = {}) {
    this.initialBufferSeconds = initialBufferSeconds;
    this.maxScheduleAheadSeconds = maxScheduleAheadSeconds;
  }

  /** Audio queued but not yet handed to Web Audio, in seconds. */
  public get bufferedDuration(): number {
    return this.pendingDuration;
  }

  /** Audio handed to Web Audio that has not played yet, in seconds. */
  public scheduledAhead(now: number): number {
    return this.isPlaying ? Math.max(0, this.nextStartTime - now) : 0;
  }

  /** Chunks dropped as duplicates since the last `reset()`. */
  public get droppedCount(): number {
    return this.droppedChunks;
  }

  /**
   * Queues a chunk and schedules what the watermarks allow. Returns false
   * when the chunk was dropped as a duplicate. A missing sequence is accepted.
   */
  public push(buffer: AudioBuffer, sequence: number | undefined, now: number, createSource: ScheduleSource): boolean {
    if (sequence !== undefined) {
      if (sequence <= this.lastSequence) {
        this.droppedChunks += 1;
        return false;
      }
      this.lastSequence = sequence;
    }
    if (buffer.duration <= 0) return true;
    this.pending.push(buffer);
    this.pendingDuration += buffer.duration;
    this.pump(now, createSource);
    return true;
  }

  /** Schedules queued audio up to the high watermark. Call when a scheduled chunk ends. */
  public pump(now: number, createSource: ScheduleSource): void {
    this.schedule(now, createSource, false);
  }

  /**
   * Starts playback even below the low watermark. Used when the response's
   * audio is complete, so a reply shorter than the runway still plays.
   */
  public flush(now: number, createSource: ScheduleSource): void {
    this.schedule(now, createSource, true);
  }

  /** Drops queued audio and playback timing, keeping the sequence so late duplicates stay dropped. */
  public clear(): void {
    this.pending = [];
    this.pendingDuration = 0;
    this.nextStartTime = 0;
    this.isPlaying = false;
  }

  /** Full reset for a new upstream session, whose sequence restarts at 1. */
  public reset(): void {
    this.clear();
    this.lastSequence = 0;
    this.droppedChunks = 0;
  }

  private schedule(now: number, createSource: ScheduleSource, force: boolean): void {
    if (this.isPlaying && this.nextStartTime <= now) {
      // Underrun: everything scheduled has played. Re-buffer before resuming.
      this.isPlaying = false;
    }
    if (!this.isPlaying) {
      if (this.pending.length === 0) return;
      if (!force && this.pendingDuration < this.initialBufferSeconds) return;
      this.isPlaying = true;
      this.nextStartTime = now + START_LEAD_SECONDS;
    }

    while (this.pending.length > 0 && this.nextStartTime - now < this.maxScheduleAheadSeconds) {
      const buffer = this.pending.shift();
      if (!buffer) break;
      createSource(buffer, this.nextStartTime);
      this.nextStartTime += buffer.duration;
      this.pendingDuration = Math.max(0, this.pendingDuration - buffer.duration);
    }
  }
}
