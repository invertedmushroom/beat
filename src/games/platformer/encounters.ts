import type { EngineSnapshot } from '../../engine/protocol';
import type { GameSpeechBubble, GameSpeechTone } from '../types';
import type { EncounterTone, PlatformerLevel } from './levelSchema';
import type { PlatformerState } from './state';

export type EncounterBeat = {
  /** Ticks after the encounter started when this beat begins. */
  readonly atTick: number;
  /** Speaker anchor id: 'boss', 'rider0', 'rider1', an NPC id, or a trigger id. */
  readonly speakerId: string;
  readonly speakerName?: string;
  readonly text: string;
  readonly tone?: EncounterTone;
  /** Visible duration in simulation ticks (default 90 = 3 s at 30 Hz). */
  readonly durationTicks?: number;
  /** Optional deterministic switch activation executed once at `startTick + atTick`. */
  readonly activateSwitch?: string;
  /** Optional presentation cue emitted once at `startTick + atTick`. */
  readonly cueKind?: string;
};

const DEFAULT_DURATION_TICKS = 90;
const FADE_IN_TICKS = 5;
const FADE_OUT_TICKS = 12;

/**
 * Built-in non-blocking ambient encounter scripts.
 * Players stay in full control while characters converse in-world.
 */
export const PLATFORMER_ENCOUNTERS: Readonly<Record<string, readonly EncounterBeat[]>> = {
  'gatekeeper-intro': [
    {
      atTick: 0,
      speakerId: 'boss',
      speakerName: 'The Gatekeeper',
      text: 'None cross the sluice unweighed!',
      tone: 'boss',
      durationTicks: 92,
    },
    {
      atTick: 66,
      speakerId: 'rider0',
      text: 'Watch the slam — lob crates at its crown!',
      tone: 'npc',
      durationTicks: 88,
    },
  ],
  'gatekeeper-phase2': [
    {
      atTick: 0,
      speakerId: 'boss',
      speakerName: 'The Gatekeeper',
      text: 'Enough! Feel the iron ram!',
      tone: 'boss',
      durationTicks: 82,
    },
  ],
  'gatekeeper-phase3': [
    {
      atTick: 0,
      speakerId: 'boss',
      speakerName: 'The Gatekeeper',
      text: 'The dam will break before I do!',
      tone: 'boss',
      durationTicks: 88,
    },
  ],
  'gatekeeper-defeat': [
    {
      atTick: 0,
      speakerId: 'boss',
      speakerName: 'The Gatekeeper',
      text: 'The sluice... yields...',
      tone: 'boss',
      durationTicks: 90,
    },
    {
      atTick: 58,
      speakerId: 'rider0',
      text: "Gate's open — onward to the beacon!",
      tone: 'npc',
      durationTicks: 88,
    },
  ],
  'floodgate-welcome': [
    {
      atTick: 0,
      speakerId: 'rider0',
      text: 'Hit the sluice switch up the ramp to call the ferry.',
      tone: 'npc',
      durationTicks: 96,
    },
  ],
  'caverns-echo': [
    {
      atTick: 0,
      speakerId: 'rider0',
      text: 'Low ceiling ahead — climb the shaft to reach the upper gallery.',
      tone: 'npc',
      durationTicks: 96,
    },
  ],
  'powderworks-warning': [
    {
      atTick: 0,
      speakerId: 'rider0',
      text: 'Powder barrels! Toss one at the cracked wall to blast through.',
      tone: 'npc',
      durationTicks: 96,
    },
  ],
};

export const BOSS_ENCOUNTER_IDS = new Set<string>([
  'gatekeeper-intro',
  'gatekeeper-phase2',
  'gatekeeper-phase3',
  'gatekeeper-defeat',
]);

export function isValidEncounterId(level: PlatformerLevel, encounterId: string): boolean {
  if (encounterId in PLATFORMER_ENCOUNTERS) return true;
  return (level.encounters ?? []).some((t) => t.encounterId === encounterId);
}

/**
 * Resolves the beat list for an encounter id: checks built-in typed scripts first,
 * then falls back to an inline one-line bark authored directly on a Tiled trigger.
 */
export function resolveEncounterBeats(level: PlatformerLevel, encounterId: string): readonly EncounterBeat[] {
  const registered = PLATFORMER_ENCOUNTERS[encounterId];
  if (registered) return registered;
  const trigger = (level.encounters ?? []).find((t) => t.encounterId === encounterId);
  if (trigger?.text) {
    return [
      {
        atTick: 0,
        speakerId: trigger.speakerId ?? trigger.id,
        speakerName: trigger.speakerName,
        text: trigger.text,
        tone: trigger.tone ?? 'npc',
        durationTicks: trigger.durationTicks ?? DEFAULT_DURATION_TICKS,
      },
    ];
  }
  return [];
}

export type EncounterStepEffect = {
  readonly activatedSwitches: string[];
  readonly cues: Array<{ kind: string; x: number; y: number }>;
};

/**
 * Deterministic simulation step: fires any `activateSwitch` / `cueKind` side effects
 * whose exact tick `startTick + beat.atTick` equals `tick`.
 */
export function stepEncounterEffects(
  level: PlatformerLevel,
  encounters: Readonly<Record<string, number>>,
  tick: number,
  switches: Record<string, number>,
): EncounterStepEffect {
  const activatedSwitches: string[] = [];
  const cues: Array<{ kind: string; x: number; y: number }> = [];
  for (const [encounterId, startTick] of Object.entries(encounters)) {
    const beats = resolveEncounterBeats(level, encounterId);
    for (const beat of beats) {
      if (startTick + beat.atTick !== tick) continue;
      if (beat.activateSwitch) {
        const sw = level.switches.find((s) => s.id === beat.activateSwitch);
        if (sw && switches[sw.id] === undefined) {
          switches[sw.id] = tick;
          activatedSwitches.push(sw.id);
        }
      }
      if (beat.cueKind) {
        const trigger = (level.encounters ?? []).find((t) => t.encounterId === encounterId);
        const pos = trigger ?? level.boss ?? level.spawns[0];
        cues.push({ kind: beat.cueKind, x: pos.x, y: pos.y });
      }
    }
  }
  return { activatedSwitches, cues };
}

/**
 * Pure frame evaluator returning all currently visible in-world speech bubbles for
 * active encounters at `drawTick` (scrubs cleanly forward & backward in replays).
 */
export function activeEncounterBubbles(
  level: PlatformerLevel,
  state: PlatformerState,
  drawTick: number,
  snapshot: EngineSnapshot,
): GameSpeechBubble[] {
  const encounters = state.encounters;
  if (!encounters) return [];
  const bubbles: GameSpeechBubble[] = [];

  for (const [encounterId, startTick] of Object.entries(encounters)) {
    const beats = resolveEncounterBeats(level, encounterId);
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i];
      const begin = startTick + beat.atTick;
      const duration = beat.durationTicks ?? DEFAULT_DURATION_TICKS;
      const end = begin + duration;
      if (drawTick < begin || drawTick > end) continue;

      const elapsed = drawTick - begin;
      const remaining = end - drawTick;
      const fadeIn = Math.min(1, elapsed / FADE_IN_TICKS);
      const fadeOut = Math.min(1, remaining / FADE_OUT_TICKS);
      const alpha = Math.max(0, Math.min(fadeIn, fadeOut));

      const resolved = resolveSpeaker(beat, level, snapshot);
      const tone: GameSpeechTone = beat.tone ?? (resolved.isBoss ? 'boss' : 'npc');
      bubbles.push({
        id: `encounter:${level.id}:${encounterId}:${startTick}:${i}`,
        speakerId: resolved.speakerId,
        speakerName: resolved.speakerName,
        text: beat.text,
        tone,
        worldPos: resolved.worldPos,
        alpha,
        logToChat: true,
      });
    }
  }

  return bubbles;
}

function resolveSpeaker(
  beat: EncounterBeat,
  level: PlatformerLevel,
  snapshot: EngineSnapshot,
): { speakerId: string; speakerName?: string; worldPos?: { x: number; y: number }; isBoss: boolean } {
  if (beat.speakerId === 'boss' || (level.boss && beat.speakerId === level.boss.id)) {
    return {
      speakerId: 'boss',
      speakerName: beat.speakerName ?? level.boss?.name ?? 'Boss',
      isBoss: true,
    };
  }
  if (beat.speakerId === 'rider0' || beat.speakerId === 'rider1') {
    const index = beat.speakerId === 'rider1' ? 1 : 0;
    const player = snapshot.players[index] ?? snapshot.players[0];
    if (player) {
      return {
        speakerId: player.playerId,
        speakerName: beat.speakerName ?? player.displayName,
        isBoss: false,
      };
    }
  }
  const trigger = (level.encounters ?? []).find((t) => t.id === beat.speakerId);
  if (trigger) {
    return {
      speakerId: trigger.id,
      speakerName: beat.speakerName,
      worldPos: { x: trigger.x, y: trigger.y - trigger.height / 2 - 0.35 },
      isBoss: false,
    };
  }
  return {
    speakerId: beat.speakerId,
    speakerName: beat.speakerName,
    isBoss: false,
  };
}
