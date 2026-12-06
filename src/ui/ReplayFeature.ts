import type { GameFrameSampling } from '../games/types';
import type { GameSetup } from '../games/types';
import type { EngineSnapshot } from '../engine/protocol';
import type { AlignedPrediction, SnapshotSmoothingStats } from '../net/snapshotSmoothing';
import { MAX_REPLAY_FILE_BYTES, parseReplay, ReplayRecorder, serializeReplay, type ReplayClip, type ReplaySource } from '../replay/archive';
import { ReplayPlayer, type ReplayView } from '../replay/player';

/** Owns replay UI, file lifetimes, the current recording, and visual playback. */
export class ReplayFeature {
  private readonly events = new AbortController();
  private readonly watch: HTMLButtonElement;
  private readonly exports: HTMLButtonElement[];
  private readonly file: HTMLInputElement;
  private readonly summary: HTMLElement;
  private readonly liveStatus: HTMLElement;
  private readonly controls: HTMLElement;
  private readonly toggle: HTMLButtonElement;
  private readonly timeline: HTMLInputElement;
  private readonly speed: HTMLSelectElement;
  private readonly time: HTMLElement;
  private readonly details: HTMLElement;
  private readonly ghostToggle: HTMLInputElement;
  private readonly downloads = new Map<string, number>();
  private recorder?: ReplayRecorder;
  private retained?: ReplayClip;
  private player?: ReplayPlayer;
  private setup?: GameSetup;
  private setupJson = '';
  private recorded = false;
  private recordingFailed = false;
  private generation = 0;
  private destroyed = false;
  private notice?: string;

  constructor(root: HTMLElement, private readonly onOpen: (clip: ReplayClip) => void) {
    const node = <T extends Element>(selector: string): T => {
      const element = root.querySelector<T>(selector);
      if (!element) throw new Error(`Missing replay control ${selector}`);
      return element;
    };
    this.watch = node('#watch-replay');
    this.exports = [node('#export-replay'), node('#export-live-replay')];
    this.file = node('#replay-file');
    this.summary = node('#replay-summary');
    this.liveStatus = node('#replay-live-status');
    this.controls = node('#replay-controls');
    this.toggle = node('#replay-toggle');
    this.timeline = node('#replay-timeline');
    this.speed = node('#replay-speed');
    this.time = node('#replay-time');
    this.details = node('#replay-details');
    this.ghostToggle = node('#replay-ghost');
    const options = { signal: this.events.signal };
    this.watch.addEventListener('click', () => { const clip = this.currentClip(); if (clip) this.onOpen(clip); }, options);
    for (const button of this.exports) button.addEventListener('click', () => this.download(), options);
    node('#import-replay').addEventListener('click', () => this.file.click(), options);
    this.file.addEventListener('change', () => void this.importFile(), options);
    this.toggle.addEventListener('click', () => {
      if (!this.player) return;
      this.player.setPlaying(!this.player.frame(performance.now()).playing);
    }, options);
    this.timeline.addEventListener('input', () => {
      this.player?.setPlaying(false);
      this.player?.seek(Number(this.timeline.value));
    }, options);
    this.speed.addEventListener('change', () => this.player?.setSpeed(Number(this.speed.value)), options);
    for (const [selector, direction] of [['#replay-back', -1], ['#replay-forward', 1]] as const) {
      node(selector).addEventListener('click', () => {
        if (!this.player) return;
        this.player.frame(performance.now());
        this.player.step(direction);
      }, options);
    }
    this.syncButtons();
  }

  capture(setup: GameSetup, source: ReplaySource, snapshot: EngineSnapshot, localPlayerId?: string, stats?: SnapshotSmoothingStats, prediction?: AlignedPrediction): void {
    if (this.destroyed || this.recordingFailed) return;
    try {
      const setupChanged = setup !== this.setup && JSON.stringify(setup) !== this.setupJson;
      // Promotion changes the recording role within the same match.
      if (!this.recorder || setupChanged) {
        this.generation++;
        this.retained = undefined;
        this.notice = undefined;
        this.setupJson = JSON.stringify(setup);
        this.recorded = false;
        this.recorder = new ReplayRecorder({ version: 1, setup, source, localPlayerId, recordedAt: Date.now() });
      }
      this.setup = setup;
      this.recorded = this.recorder.record(snapshot, source === 'client' && stats ? {
        pendingInputs: stats.pendingInputs, predictionError: stats.predictionErrorEwma, snapCorrections: stats.snapCorrections,
        predictedPosition: prediction?.tick === snapshot.tick ? { x: prediction.x, y: prediction.y } : undefined,
      } : undefined) || this.recorded;
      this.liveStatus.textContent = 'Recording replay';
      for (const button of this.exports) button.disabled = !this.recorded;
    } catch (error) {
      this.retained = this.recorder?.clip();
      this.recorder = undefined;
      this.recordingFailed = true;
      this.notice = `Replay recording stopped: ${message(error)}`;
      this.liveStatus.textContent = this.notice;
      this.syncButtons();
    }
  }

  endSession(): void {
    this.generation++;
    if (this.recorder) this.retained = this.recorder.clip() ?? this.retained;
    this.recorder = undefined;
    this.recordingFailed = false;
    this.setup = undefined;
    this.player = undefined;
    this.controls.hidden = true;
    this.file.value = '';
    this.file.disabled = false;
    this.liveStatus.textContent = '';
    this.syncButtons();
  }

  play(clip: ReplayClip, sampling: GameFrameSampling): void {
    this.retained = clip;
    this.player = new ReplayPlayer(clip, sampling);
    this.notice = undefined;
    this.controls.hidden = false;
    this.timeline.max = String(Math.ceil(clip.durationMs));
    this.timeline.value = '0';
    this.speed.value = '1';
    this.ghostToggle.checked = true;
    this.ghostToggle.disabled = !clip.frames.some((frame) => frame.diagnostics?.predictedPosition);
    this.syncButtons();
  }

  render(nowMs: number): ReplayView | undefined {
    const view = this.player?.frame(nowMs);
    if (!view) return undefined;
    this.toggle.textContent = view.playing ? 'Pause replay' : 'Play replay';
    this.toggle.setAttribute('aria-pressed', String(view.playing));
    this.timeline.value = String(view.positionMs);
    this.time.textContent = `${seconds(view.positionMs)} / ${seconds(view.durationMs)} · tick ${view.snapshot.tick}`;
    const ghost = view.predictionGhost;
    const player = view.snapshot.players.find((entry) => entry.playerId === ghost?.playerId);
    const error = ghost && player ? `Aligned error: ${Math.hypot(ghost.x - player.x, ghost.y - player.y).toFixed(3)} m` : 'No aligned prediction sample';
    this.details.textContent = view.diagnostics
      ? `${error} · avg ${view.diagnostics.predictionError.toFixed(3)} m · pending inputs ${view.diagnostics.pendingInputs} · corrections ${view.diagnostics.snapCorrections}`
      : 'Recorded authoritative state';
    return { ...view, predictionGhost: this.ghostToggle.checked ? ghost : undefined };
  }

  destroy(): void {
    this.destroyed = true;
    this.events.abort();
    this.endSession();
    for (const [url, timer] of this.downloads) { window.clearTimeout(timer); URL.revokeObjectURL(url); }
    this.downloads.clear();
    this.retained = undefined;
  }

  private currentClip(): ReplayClip | undefined { return this.recorder?.clip() ?? this.retained; }
  private syncButtons(): void {
    const available = this.recorder ? this.recorded : Boolean(this.retained);
    this.watch.disabled = !available;
    for (const button of this.exports) button.disabled = !available;
    const clip = this.retained;
    this.summary.textContent = this.notice ?? (clip ? `${seconds(clip.durationMs)} retained · ${(clip.bytes / 1024).toFixed(0)} KB · ${clip.metadata.source}` : 'Play a session to record a replay. The latest recording stays here until your next session.');
  }
  private download(): void {
    const clip = this.currentClip();
    if (!clip) return;
    try {
      const bytes = serializeReplay(clip);
      const url = URL.createObjectURL(new Blob([bytes.buffer], { type: 'application/octet-stream' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `beat-replay-${clip.frames[0].tick}.beat`;
      link.click();
      const timer = window.setTimeout(() => { URL.revokeObjectURL(url); this.downloads.delete(url); }, 1_000);
      this.downloads.set(url, timer);
    } catch (error) { this.notice = `Replay export failed: ${message(error)}`; this.liveStatus.textContent = this.notice; this.syncButtons(); }
  }
  private async importFile(): Promise<void> {
    const file = this.file.files?.[0];
    if (!file) return;
    const generation = ++this.generation;
    this.file.disabled = true;
    this.notice = 'Loading replay…';
    this.syncButtons();
    try {
      if (file.size > MAX_REPLAY_FILE_BYTES) throw new Error('File exceeds the replay size limit');
      const buffer = await file.arrayBuffer();
      if (this.destroyed || generation !== this.generation) return;
      const clip = parseReplay(buffer);
      this.retained = clip;
      this.notice = undefined;
      this.onOpen(clip);
    } catch (error) {
      if (!this.destroyed && generation === this.generation) this.notice = `Replay import failed: ${message(error)}`;
    } finally {
      if (!this.destroyed && generation === this.generation) { this.file.disabled = false; this.file.value = ''; this.syncButtons(); }
    }
  }
}

function seconds(ms: number): string { return `${(ms / 1000).toFixed(1)}s`; }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
