import { SnapshotSmoother } from '../net/snapshotSmoothing';
import { platformerFrameSampling } from '../games/platformer/frameSampling';
import { describe, expect, it } from 'vitest';
import type { EngineSnapshot, PlayerSnapshot } from '../engine/protocol';
import { LocalSnapshotInterpolator } from './frameInterpolation';

function makePlayer(overrides: Partial<PlayerSnapshot> = {}): PlayerSnapshot {
  return {
    playerId: 'p1',
    displayName: 'Rider',
    x: 0,
    y: 0,
    vx: 6,
    vy: 0,
    hue: 150,
    hp: 100,
    maxHp: 100,
    alive: true,
    respawnTick: 0,
    slotCooldownTicks: [],
    lastUsedSlot: -1,
    aimDx: 1,
    aimDy: 0,
    facingDx: 1,
    facingDy: 0,
    role: 'player',
    team: 'players',
    statuses: [],
    resources: [],
    lastInputSequence: 1,
    ...overrides,
  };
}

function makeSnapshot(tick: number, x: number, overrides: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return {
    tick,
    nowMs: (tick * 1_000) / 30,
    gameId: 'platformer',
    rulesetId: 'platformer',
    gameState: {
      levelId: 'pressworks',
      presses: { 'intake-press': { y: tick * 0.5, vy: 15 } },
    },
    match: { elapsedTicks: tick, remainingTicks: 0, durationTicks: 0, scoreLimit: 1, finished: false, teams: [] },
    players: [makePlayer({ x })],
    objectives: [],
    projectiles: [{ projectileId: 'shot-1', ownerId: 'p1', abilityId: 'bolt', x: x + 2, y: 1, radius: 0.2, color: '#fff' }],
    physicsBodies: [{ bodyId: 'body-1', x: x - 1, y: 0, vx: 6, vy: 0, radius: 0.5, color: '#fff', remainingTicks: 30 }],
    constraints: [],
    effects: [{ effectId: 'fx-1', kind: 'impact', x: 0, y: 0, radius: 1, color: '#fff', ageTicks: tick, lifetimeTicks: 20 }],
    combatTexts: [],
    mechanicTraces: [],
    aiTraces: [],
    ...overrides,
  };
}

describe('LocalSnapshotInterpolator', () => {
  it('smoothly interpolates players, projectiles, physics bodies, presses, and visualTick across 144 Hz display frames', () => {
    const interp = new LocalSnapshotInterpolator(30, platformerFrameSampling);
    const stepMs = 1_000 / 30;
    const frameMs = 1_000 / 144;

    interp.push(makeSnapshot(10, 0), 1_000);
    expect(interp.sample(1_000)?.players[0].x).toBe(0);
    expect(interp.visualTick()).toBe(10);

    interp.push(makeSnapshot(11, 1.0), 1_000 + stepMs);

    const xs: number[] = [];
    const ticks: number[] = [];
    const pressYs: number[] = [];
    for (let f = 1; f <= 4; f++) {
      const sample = interp.sample(1_000 + stepMs + f * frameMs)!;
      xs.push(sample.players[0].x);
      ticks.push(interp.visualTick()!);
      pressYs.push((sample.gameState!.presses as Record<string, { y: number }>)['intake-press'].y);
      expect(sample.projectiles[0].x).toBeCloseTo(sample.players[0].x + 2, 5);
      expect(sample.physicsBodies[0].x).toBeCloseTo(sample.players[0].x - 1, 5);
    }

    // Strictly monotonic sub-tick progression between tick 10 and tick 11.
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i]).toBeGreaterThan(xs[i - 1]);
      expect(ticks[i]).toBeGreaterThan(ticks[i - 1]);
      expect(pressYs[i]).toBeGreaterThan(pressYs[i - 1]);
    }
    expect(xs[0]).toBeGreaterThan(0.15);
    expect(xs[xs.length - 1]).toBeLessThan(0.95);
    expect(ticks[0]).toBeGreaterThan(10.15);
    expect(ticks[ticks.length - 1]).toBeLessThan(10.95);

    // Clamps cleanly at alpha = 1 if simulation pauses.
    const clamped = interp.sample(1_000 + stepMs * 5)!;
    expect(clamped.players[0].x).toBe(1.0);
    expect(interp.visualTick()).toBe(11);
  });

  it('discards delayed entity histories when a network frame enters a new stage with reused IDs', () => {
    const smoother = new SnapshotSmoother(30, undefined, platformerFrameSampling);
    try {
      smoother.pushAuthoritative(makeSnapshot(20, 1), 0);
      smoother.pushAuthoritative(makeSnapshot(21, 2), 33);
      smoother.render(34);
      const next = makeSnapshot(22, -56, { gameState: { levelId: 'bellows' } });
      smoother.pushAuthoritative(next, 66);
      const frame = smoother.render(67)!;
      expect(frame.players[0].x).toBe(next.players[0].x);
      expect(frame.physicsBodies[0].x).toBe(next.physicsBodies[0].x);
      expect(frame.projectiles[0].x).toBe(next.projectiles[0].x);
      expect(smoother.remoteRenderTick()).toBe(22);
      expect(smoother.visualTick()).toBe(22);
    } finally { smoother.destroy(); }
  });

  it('snaps without streaking on respawnTick change or level transition', () => {
    const interp = new LocalSnapshotInterpolator(30, platformerFrameSampling);
    const stepMs = 1_000 / 30;

    interp.push(makeSnapshot(20, 10), 1_000);
    // Hazard respawn teleports player back to x = -5 and updates respawnTick.
    interp.push(
      makeSnapshot(21, -5, { players: [makePlayer({ x: -5, respawnTick: 21 })] }),
      1_000 + stepMs,
    );
    const midRespawn = interp.sample(1_000 + stepMs + stepMs * 0.5)!;
    expect(midRespawn.players[0].x).toBe(-5);

    // Stage transition changes gameState.levelId -> snaps immediately.
    interp.push(
      makeSnapshot(22, -56, {
        gameState: { levelId: 'bellows' },
        players: [makePlayer({ x: -56, respawnTick: 22 })],
      }),
      1_000 + stepMs * 2,
    );
    const midLevel = interp.sample(1_000 + stepMs * 2 + stepMs * 0.25)!;
    expect(midLevel.players[0].x).toBe(-56);
    expect(interp.visualTick()).toBe(22);
  });
});
