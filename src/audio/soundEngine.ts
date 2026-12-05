import type { FeedbackCue } from '../games/types';

type Sound = NonNullable<FeedbackCue['sound']>;
type Voice = OscillatorNode | AudioBufferSourceNode;

// Five sources, five envelope gains, and one shared master gain.
const MAX_VOICES = 5;
const duration: Record<Sound, number> = { sweep: 0.1, impact: 0.07, noise: 0.14, chime: 0.24 };

export class ProceduralSoundEngine {
  private context?: AudioContext;
  private master?: GainNode;
  private noise?: AudioBuffer;
  private readonly voices = new Map<Voice, GainNode>();
  private volume = 0.5;
  private muted = false;
  private disposed = false;

  setPreferences(volume: number, muted: boolean): void {
    this.volume = volume;
    this.muted = muted;
    if (this.master) this.master.gain.value = muted ? 0 : volume;
  }

  // Called directly from a user gesture, including after a browser suspension.
  readonly unlock = (): void => {
    if (this.disposed || this.muted || typeof AudioContext === 'undefined') return;
    try {
      if (!this.context) {
        const ctx = new AudioContext();
        try {
          const master = ctx.createGain();
          master.gain.value = this.volume;
          master.connect(ctx.destination);
          this.master = master;
          this.context = ctx;
        } catch (error) {
          void ctx.close().catch(() => {});
          throw error;
        }
      }
      if (this.context.state !== 'running') void this.context.resume().catch(() => {});
    } catch { /* Audio may be disabled by the browser. Retry on the next gesture. */ }
  };

  play(sound: Sound): void {
    const ctx = this.context;
    if (!ctx || !this.master || ctx.state !== 'running' || this.muted || this.volume === 0) return;
    if (this.voices.size >= MAX_VOICES) return;
    const start = ctx.currentTime, end = start + duration[sound];
    const source = this.createSource(ctx, sound, start, end);
    const envelope = ctx.createGain();
    envelope.gain.setValueAtTime(0.001, start);
    envelope.gain.exponentialRampToValueAtTime(0.2, start + 0.005);
    envelope.gain.exponentialRampToValueAtTime(0.001, end);
    source.connect(envelope);
    envelope.connect(this.master);
    this.voices.set(source, envelope);
    source.onended = () => this.release(source);
    source.start(start);
    source.stop(end);
  }

  private createSource(ctx: AudioContext, sound: Sound, start: number, end: number): Voice {
    if (sound === 'noise') {
      if (!this.noise) {
        this.noise = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * duration.noise), ctx.sampleRate);
        const samples = this.noise.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
      }
      const source = ctx.createBufferSource();
      source.buffer = this.noise;
      return source;
    }
    const tone = ctx.createOscillator();
    if (sound === 'chime') {
      tone.frequency.setValueAtTime(660, start);
      tone.frequency.setValueAtTime(990, start + 0.09);
    } else {
      tone.type = sound === 'impact' ? 'sine' : 'triangle';
      tone.frequency.setValueAtTime(sound === 'impact' ? 140 : 320, start);
      tone.frequency.exponentialRampToValueAtTime(sound === 'impact' ? 48 : 650, end);
    }
    return tone;
  }

  private release(source: Voice): void {
    source.onended = null;
    source.disconnect();
    this.voices.get(source)?.disconnect();
    this.voices.delete(source);
  }

  silence(): void {
    for (const source of this.voices.keys()) {
      source.stop();
      this.release(source);
    }
  }

  destroy(): void {
    this.disposed = true;
    this.silence();
    this.master?.disconnect();
    if (this.context) void this.context.close().catch(() => {});
    this.context = undefined;
    this.master = undefined;
    this.noise = undefined;
  }
}
