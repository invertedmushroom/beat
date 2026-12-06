import { createArenaClassicClientModule } from '../games/arenaClassic/render';
import { describe, expect, it } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import type { EngineSnapshot, PlayerInput, PlayerSnapshot, RelicPushObjective } from '../engine/protocol';
import {
  MAX_RELIC_ROLLBACK_TICKS,
  RELIC_SMOOTH_DECAY_RATE,
  RelicRollbackPredictor,
} from '../games/arenaClassic/relicRollback';
import { SnapshotSmoother } from './snapshotSmoothing';

function makePlayer(id: string, x: number, y: number, lastInputSequence = 1): PlayerSnapshot {
  return {
    playerId: id,
    displayName: id,
    x,
    y,
    vx: 0,
    vy: 0,
    hue: 120,
    hp: 100,
    maxHp: 100,
    alive: true,
    respawnTick: 0,
    slotCooldownTicks: [0, 0, 0, 0],
    lastUsedSlot: 0,
    aimDx: 1,
    aimDy: 0,
    facingDx: 1,
    facingDy: 0,
    role: 'player',
    team: 'players',
    statuses: [],
    resources: [],
    lastInputSequence,
  };
}

function makeInput(sequence: number, moveX = 0, moveY = 0): PlayerInput {
  return {
    sequence,
    moveX,
    moveY,
    aimDx: 1,
    aimDy: 0,
    castSlots: [],
    slotPresses: [],
    slotReleases: [],
    sampledAtMs: sequence * 33,
  };
}

describe('bounded relic push prediction and rollback (real Rapier2D WASM)', () => {
  it('shortens the prediction horizon when one host tick acknowledges several inputs', async () => {
    const rules = createDefaultRuleset();
    rules.obstacles = [];
    const relic = rules.objectives.find((o): o is RelicPushObjective => o.kind === 'relicPush')!;
    const predictor = (await RelicRollbackPredictor.create(rules))!;
    try {
      const start = {
        authTick: 10, localPlayer: makePlayer('local', -5, 0, 10), dtSeconds: 0,
        authRelics: [{ objectiveId: relic.id, x: 0, y: 0, vx: 3, vy: 0 }],
      };
      const inputs = [11, 12, 13, 14].map((seq) => makeInput(seq));
      const atEleven = predictor.predict({ ...start, pendingInputs: inputs.slice(0, 1) }).get(relic.id)!;
      const atFourteen = predictor.predict({ ...start, pendingInputs: inputs }).get(relic.id)!;
      expect(atFourteen.x).toBeGreaterThan(atEleven.x);
      const corrected = predictor.predict({
        ...start, authTick: 11, localPlayer: makePlayer('local', -5, 0, 14),
        authRelics: [atEleven], pendingInputs: [],
      }).get(relic.id)!;
      expect(corrected.x).toBeCloseTo(atEleven.x, 6);
      expect(corrected.vx).toBeCloseTo(atEleven.vx, 6);
    } finally { predictor.destroy(); }
  });

  it('predicts immediate local player-relic contact in SnapshotSmoother and aligns body + objective views', async () => {
    const rules = createDefaultRuleset();
    rules.obstacles = [];
    const relicDef = rules.objectives.find((o): o is RelicPushObjective => o.kind === 'relicPush')!;
    const smoother = new SnapshotSmoother(rules.tickRate, 'local', createArenaClassicClientModule(rules));
    await smoother.ready;
    try {
      const playerX = -(rules.player.radius + relicDef.body.radius + 0.05);
      const snap: EngineSnapshot = {
        tick: 10,
        nowMs: 330,
        rulesetId: rules.id,
        match: { elapsedTicks: 10, remainingTicks: 1000, durationTicks: 1000, scoreLimit: 3, finished: false, teams: [] },
        players: [makePlayer('local', playerX, 0, 10)],
        objectives: [{
          objectiveId: relicDef.id,
          name: relicDef.name,
          kind: 'relicPush',
          bodyId: 'body-1',
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          radius: relicDef.body.radius,
          color: relicDef.body.color,
          scoreCooldownTicks: 0,
          zones: [],
        }],
        projectiles: [],
        physicsBodies: [{
          bodyId: 'body-1',
          x: 0,
          y: 0,
          vx: 0,
          vy: 0,
          radius: relicDef.body.radius,
          color: relicDef.body.color,
          remainingTicks: 100,
        }],
        constraints: [],
        effects: [],
        combatTexts: [],
        mechanicTraces: [],
        aiTraces: [],
      };
      smoother.pushAuthoritative(snap, 330);
      const pending = [makeInput(11, 1, 0), makeInput(12, 1, 0), makeInput(13, 1, 0)];
      const rendered = smoother.render(330, pending)!;
      expect(rendered.objectives[0].x).toBeGreaterThan(0.05);
      expect(rendered.objectives[0].vx).toBeGreaterThan(0);
      expect(rendered.physicsBodies[0].x).toBe(rendered.objectives[0].x);
      expect(rendered.physicsBodies[0].vx).toBe(rendered.objectives[0].vx);
    } finally {
      smoother.destroy();
    }
  });

  it('triggers rollback only past divergence thresholds, accumulates consecutive visual residuals, and decays smoothly', async () => {
    const rules = createDefaultRuleset();
    rules.obstacles = [];
    const relicDef = rules.objectives.find((o): o is RelicPushObjective => o.kind === 'relicPush')!;
    const predictor = (await RelicRollbackPredictor.create(rules))!;
    try {
      const local = makePlayer('local', -4, 0, 10);
      // Initial sync at tick 10 with relic stationary at (0, 0).
      const init = predictor.predict({
        authTick: 10,
        localPlayer: local,
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 0, y: 0, vx: 0, vy: 0 }],
        pendingInputs: [makeInput(11, 0, 0), makeInput(12, 0, 0)],
        dtSeconds: 0,
      });
      expect(init.get(relicDef.id)!.x).toBeCloseTo(0, 4);
      expect(predictor.stats().rollbacks).toBe(0);

      // Authoritative tick 11 within 4 cm / 0.2 m/s threshold -> zero rollbacks.
      predictor.predict({
        authTick: 11,
        localPlayer: makePlayer('local', -4, 0, 11),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 0.01, y: 0, vx: 0.05, vy: 0 }],
        pendingInputs: [makeInput(12, 0, 0)],
        dtSeconds: 0.033,
      });
      expect(predictor.stats().rollbacks).toBe(0);

      // Remote player kicks relic to x = 0.8 -> exceeds 4 cm threshold -> triggers 1 rollback with visual smoothing.
      const afterDiverge = predictor.predict({
        authTick: 12,
        localPlayer: makePlayer('local', -4, 0, 12),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 0.8, y: 0, vx: 0, vy: 0 }],
        pendingInputs: [],
        dtSeconds: 0,
      });
      expect(predictor.stats().rollbacks).toBe(1);
      // Immediately at dt = 0, visual position stays anchored at the pre-rollback position (~0), no spatial pop!
      expect(afterDiverge.get(relicDef.id)!.x).toBeCloseTo(0, 2);

      // Decay for 40 ms -> moves exponentially toward 0.8: 0.8 - 0.8 * exp(-25 * 0.04).
      const midDecay = predictor.predict({
        authTick: 12,
        localPlayer: makePlayer('local', -4, 0, 12),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 0.8, y: 0, vx: 0, vy: 0 }],
        pendingInputs: [],
        dtSeconds: 0.04,
      });
      const expectedMid = 0.8 * (1 - Math.exp(-RELIC_SMOOTH_DECAY_RATE * 0.04));
      expect(midDecay.get(relicDef.id)!.x).toBeCloseTo(expectedMid, 3);

      // Consecutive rollback while still decaying (tick 13 jumps to x = 1.4): visual position must remain continuous at expectedMid!
      const consecutive = predictor.predict({
        authTick: 13,
        localPlayer: makePlayer('local', -4, 0, 13),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 1.4, y: 0, vx: 0, vy: 0 }],
        pendingInputs: [],
        dtSeconds: 0,
      });
      expect(predictor.stats().rollbacks).toBe(2);
      expect(consecutive.get(relicDef.id)!.x).toBeCloseTo(expectedMid, 3);

      // Large jump > 2.4 m snaps immediately.
      const snapped = predictor.predict({
        authTick: 14,
        localPlayer: makePlayer('local', -4, 0, 14),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 5.0, y: 0, vx: 0, vy: 0 }],
        pendingInputs: [],
        dtSeconds: 0,
      });
      expect(snapped.get(relicDef.id)!.x).toBeCloseTo(5.0, 4);
      expect(predictor.stats().snapCorrections).toBe(1);

      // Explicit goal reset snaps immediately with zero residual drag.
      const reset = predictor.predict({
        authTick: 15,
        localPlayer: makePlayer('local', -4, 0, 15),
        authRelics: [{ objectiveId: relicDef.id, bodyId: 'b1', x: 0, y: 0, vx: 0, vy: 0, reset: true }],
        pendingInputs: [],
        dtSeconds: 0,
      });
      expect(reset.get(relicDef.id)!.x).toBeCloseTo(0, 4);
    } finally {
      predictor.destroy();
    }
  });

  it('isolates per-relic visual offsets across multiple relics and bounds replay to K_max = 10 ticks', async () => {
    const rules = createDefaultRuleset();
    rules.obstacles = [];
    const baseRelic = rules.objectives.find((o): o is RelicPushObjective => o.kind === 'relicPush')!;
    const relicA: RelicPushObjective = { ...structuredClone(baseRelic), id: 'relic-a', spawn: { x: 0, y: -2 } };
    const relicB: RelicPushObjective = { ...structuredClone(baseRelic), id: 'relic-b', spawn: { x: 0, y: 2 } };
    rules.objectives = [relicA, relicB];

    const predictor = (await RelicRollbackPredictor.create(rules))!;
    try {
      const local = makePlayer('local', -5, 0, 1);
      predictor.predict({
        authTick: 1,
        localPlayer: local,
        authRelics: [
          { objectiveId: 'relic-a', bodyId: 'ba', x: 0, y: -2, vx: 0, vy: 0 },
          { objectiveId: 'relic-b', bodyId: 'bb', x: 0, y: 2, vx: 0, vy: 0 },
        ],
        pendingInputs: [],
        dtSeconds: 0,
      });

      // Only relic-b diverges by +1.0 m; relic-a must remain completely unaffected at x = 0.
      const after = predictor.predict({
        authTick: 2,
        localPlayer: makePlayer('local', -5, 0, 2),
        authRelics: [
          { objectiveId: 'relic-a', bodyId: 'ba', x: 0, y: -2, vx: 0, vy: 0 },
          { objectiveId: 'relic-b', bodyId: 'bb', x: 1.0, y: 2, vx: 0, vy: 0 },
        ],
        pendingInputs: [],
        dtSeconds: 0.06,
      });
      expect(after.get('relic-a')!.x).toBeCloseTo(0, 4);
      expect(after.get('relic-b')!.x).toBeGreaterThan(0.5);
      expect(after.get('relic-b')!.x).toBeLessThan(1.0);

      // Passing 25 pending inputs must bound simulation steps to MAX_RELIC_ROLLBACK_TICKS (10).
      const manyInputs = Array.from({ length: 25 }, (_, i) => makeInput(i + 3, 1, 0));
      const bounded = predictor.predict({
        authTick: 3,
        localPlayer: makePlayer('local', -(rules.player.radius + relicA.body.radius + 0.05), -2, 2),
        authRelics: [
          { objectiveId: 'relic-a', bodyId: 'ba', x: 0, y: -2, vx: 0, vy: 0, reset: true },
          { objectiveId: 'relic-b', bodyId: 'bb', x: 0, y: 2, vx: 0, vy: 0, reset: true },
        ],
        pendingInputs: manyInputs,
        dtSeconds: 0,
      });
      const tenInputsOnly = predictor.predict({
        authTick: 4,
        localPlayer: makePlayer('local', -(rules.player.radius + relicA.body.radius + 0.05), -2, 2),
        authRelics: [
          { objectiveId: 'relic-a', bodyId: 'ba', x: 0, y: -2, vx: 0, vy: 0, reset: true },
          { objectiveId: 'relic-b', bodyId: 'bb', x: 0, y: 2, vx: 0, vy: 0, reset: true },
        ],
        pendingInputs: manyInputs.slice(0, MAX_RELIC_ROLLBACK_TICKS),
        dtSeconds: 0,
      });
      expect(bounded.get('relic-a')!.x).toBeCloseTo(tenInputsOnly.get('relic-a')!.x, 5);
    } finally {
      predictor.destroy();
    }
  });
});
