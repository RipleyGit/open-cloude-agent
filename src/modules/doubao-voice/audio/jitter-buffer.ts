/**
 * Small realtime PCM scheduler buffer. It waits for a short initial runway
 * before scheduling AudioBufferSourceNodes, then keeps each chunk contiguous.
 */
export class PcmJitterBuffer {
  private readonly initialBufferSeconds: number;
  private pendingBuffers: AudioBuffer[] = [];
  private pendingDuration = 0;
  private nextStartTime = 0;

  public constructor(initialBufferSeconds = 0.1) {
    this.initialBufferSeconds = initialBufferSeconds;
  }

  public get bufferedDuration(): number {
    return this.pendingDuration;
  }

  public reset(): void {
    this.pendingBuffers = [];
    this.pendingDuration = 0;
    this.nextStartTime = 0;
  }

  public shouldStart(): boolean {
    return this.nextStartTime > 0 || this.pendingDuration >= this.initialBufferSeconds;
  }

  public schedule(
    context: AudioContext,
    buffer: AudioBuffer,
    createSource: (buffer: AudioBuffer, startTime: number) => void,
  ): void {
    this.pendingBuffers.push(buffer);
    this.pendingDuration += buffer.duration;
    if (!this.shouldStart()) {
      return;
    }

    while (this.pendingBuffers.length > 0) {
      const nextBuffer = this.pendingBuffers.shift();
      if (!nextBuffer) break;
      const startTime = Math.max(context.currentTime + 0.02, this.nextStartTime || context.currentTime + 0.08);
      createSource(nextBuffer, startTime);
      this.nextStartTime = startTime + nextBuffer.duration;
      this.pendingDuration = Math.max(0, this.pendingDuration - nextBuffer.duration);
    }
  }
}
