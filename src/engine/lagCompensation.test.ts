import { describe, expect, it } from 'vitest';
import type { RectObstacle } from './protocol';
import {
  computeRewindTicks,
  computeShooterRewindMs,
  hasClearLineOfSight,
  MAX_LAG_COMPENSATION_MS,
  POSE_HISTORY_CAPACITY,
  PoseHistoryBuffer,
  resolveCompensatedMeleeHits,
  resolveCompensatedProjectileHit,
} from './lagCompensation';

describe('bounded lag compensation', () => {
  it('computes bounded rewind windows and rejects invalid or local latency', () => {
    expect(computeShooterRewindMs(undefined, 30)).toBe(0);
    expect(computeShooterRewindMs(-10, 30)).toBe(0);
    expect(computeShooterRewindMs(NaN, 30)).toBe(0);
    // 120 ms RTT -> 60 ms one-way + 66.67 ms (2-tick buffer at 30 Hz) = 126.67 ms.
    const ms120 = computeShooterRewindMs(120, 30);
    expect(ms120).toBeCloseTo(60 + 2_000 / 30, 5);
    expect(computeRewindTicks(ms120, 30)).toBeCloseTo(3.8, 5);
    // 400 ms RTT must clamp strictly to MAX_LAG_COMPENSATION_MS (150 ms).
    expect(computeShooterRewindMs(400, 30)).toBe(MAX_LAG_COMPENSATION_MS);
    expect(computeRewindTicks(500, 30)).toBeCloseTo(4.5, 5);
  });

  it('maintains a 64-tick pose ring buffer and interpolates fractional historical ticks', () => {
    const history = new PoseHistoryBuffer();
    for (let tick = 1; tick <= 80; tick++) {
      history.record(tick, [{ playerId: 'victim', x: tick * 0.5, y: -1, alive: true, generation: 1 }]);
    }
    expect(history.size()).toBe(POSE_HISTORY_CAPACITY);
    const sample = history.samplePlayerPose('victim', 75.5, 1, true);
    expect(sample).toEqual({ x: 37.75, y: -1, alive: true, generation: 1 });
  });

  it('blocks phantom hits across respawn generations and never interpolates across teleports', () => {
    const history = new PoseHistoryBuffer();
    // Ticks 15..17: victim alive in generation 1 at x = 4.
    for (let tick = 15; tick <= 17; tick++) {
      history.record(tick, [{ playerId: 'victim', x: 4, y: 0, alive: true, generation: 1 }]);
    }
    // Tick 18: victim died.
    history.record(18, [{ playerId: 'victim', x: 4, y: 0, alive: false, generation: 1 }]);
    // Ticks 19..20: victim respawned at spawn (-8, 0) in generation 2.
    for (let tick = 19; tick <= 20; tick++) {
      history.record(tick, [{ playerId: 'victim', x: -8, y: 0, alive: true, generation: 2 }]);
    }

    // A delayed shot targeting tick 16 (gen 1) must NOT hit the respawned gen-2 player.
    expect(history.samplePlayerPose('victim', 16, 2, true)).toBeUndefined();
    // Fractional tick straddling death/respawn (18.5) must return undefined.
    expect(history.samplePlayerPose('victim', 18.5, 2, true)).toBeUndefined();
    expect(history.samplePlayerPose('victim', 19, 2, true)).toEqual({ x: -8, y: 0, alive: true, generation: 2 });
    // Currently dead targets are always rejected.
    expect(history.samplePlayerPose('victim', 19.5, 2, false)).toBeUndefined();
    // A tick entirely within the current generation (19.5) succeeds.
    expect(history.samplePlayerPose('victim', 19.5, 2, true)).toEqual({ x: -8, y: 0, alive: true, generation: 2 });
  });

  it('compensates fast projectile hits on strafing targets while respecting static wall LOS and target order', () => {
    const history = new PoseHistoryBuffer();
    // Victim strafes upward along y from y = 0 at tick 17 to y = 2.4 at tick 20.
    for (let tick = 15; tick <= 20; tick++) {
      const y = Math.max(0, (tick - 17) * 0.8);
      history.record(tick, [
        { playerId: 'victim', x: 5, y, alive: true, generation: 1 },
        { playerId: 'behind', x: 7, y: 0, alive: true, generation: 1 },
      ]);
    }
    const candidates = [
      { playerId: 'behind', x: 7, y: 0, alive: true, generation: 1 },
      { playerId: 'victim', x: 5, y: 2.4, alive: true, generation: 1 },
    ];

    // Without lag compensation (0 rewind), shot along y=0 misses 'victim' (now at y=2.4) and hits 'behind'.
    const uncompensated = resolveCompensatedProjectileHit({
      from: { x: 0, y: 0 },
      to: { x: 8, y: 0 },
      projectileRadius: 0.2,
      playerRadius: 0.5,
      currentTick: 20,
      rewindTicks: 0,
      poseHistory: history,
      obstacles: [],
      candidates,
    });
    expect(uncompensated?.playerId).toBe('behind');

    // With 3-tick rewind (100 ms at 30 Hz), 'victim' is reconstructed at (5, 0) and is hit first along the ray.
    const compensated = resolveCompensatedProjectileHit({
      from: { x: 0, y: 0 },
      to: { x: 8, y: 0 },
      projectileRadius: 0.2,
      playerRadius: 0.5,
      currentTick: 20,
      rewindTicks: 3,
      poseHistory: history,
      obstacles: [],
      candidates,
    });
    expect(compensated).toEqual({ playerId: 'victim', x: 5, y: 0, rewound: true });

    // Placing a static wall between shooter (0,0) and rewound victim (5,0) blocks the compensated hit.
    const wall: RectObstacle[] = [{ id: 'cover', x: 2.5, y: 0, halfWidth: 0.4, halfHeight: 2 }];
    expect(hasClearLineOfSight({ x: 0, y: 0 }, { x: 5, y: 0 }, wall)).toBe(false);
    const blocked = resolveCompensatedProjectileHit({
      from: { x: 0, y: 0 },
      to: { x: 8, y: 0 },
      projectileRadius: 0.2,
      playerRadius: 0.5,
      currentTick: 20,
      rewindTicks: 3,
      poseHistory: history,
      obstacles: wall,
      candidates,
    });
    expect(blocked).toBeUndefined();
  });

  it('compensates melee arc hits within bounded rewind and blocks swings through static cover', () => {
    const history = new PoseHistoryBuffer();
    for (let tick = 16; tick <= 20; tick++) {
      // Victim backs away from x = 1.6 (tick 17) to x = 3.4 (tick 20).
      const x = 1.6 + Math.max(0, tick - 17) * 0.6;
      history.record(tick, [{ playerId: 'victim', x, y: 0, alive: true, generation: 1 }]);
    }
    const candidates = [{ playerId: 'victim', x: 3.4, y: 0, alive: true, generation: 1 }];

    // Current pose at x=3.4 is outside melee reach (range 1.8 + radius 0.5 = 2.3).
    expect(
      resolveCompensatedMeleeHits({
        ownerPos: { x: 0, y: 0 },
        dir: { x: 1, y: 0 },
        range: 1.8,
        arcDegrees: 100,
        playerRadius: 0.5,
        currentTick: 20,
        rewindTicks: 0,
        poseHistory: history,
        obstacles: [],
        candidates,
      }),
    ).toEqual([]);

    // Rewound 3 ticks -> victim at (1.6, 0) connects cleanly.
    expect(
      resolveCompensatedMeleeHits({
        ownerPos: { x: 0, y: 0 },
        dir: { x: 1, y: 0 },
        range: 1.8,
        arcDegrees: 100,
        playerRadius: 0.5,
        currentTick: 20,
        rewindTicks: 3,
        poseHistory: history,
        obstacles: [],
        candidates,
      }),
    ).toEqual([{ playerId: 'victim', x: 1.6, y: 0, rewound: true }]);

    // Static obstacle between attacker and rewound victim blocks the compensated swing.
    const pillar: RectObstacle[] = [{ id: 'pillar', x: 0.8, y: 0, halfWidth: 0.2, halfHeight: 1 }];
    expect(
      resolveCompensatedMeleeHits({
        ownerPos: { x: 0, y: 0 },
        dir: { x: 1, y: 0 },
        range: 1.8,
        arcDegrees: 100,
        playerRadius: 0.5,
        currentTick: 20,
        rewindTicks: 3,
        poseHistory: history,
        obstacles: pillar,
        candidates,
      }),
    ).toEqual([]);
  });
});
