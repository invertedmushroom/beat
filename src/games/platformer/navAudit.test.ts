import RAPIER from '@dimforge/rapier2d-compat';
import { beforeAll, describe, expect, it } from 'vitest';
import { createSeededRng } from '../../engine/prng';
import { initializeRapier } from '../../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../../engine/rapierEvents';
import { applyTapMove, createTapMoveState, setTapMoveTarget } from '../../input/tapMove';
import { platformerModule } from '.';
import { levelById, startingLevels } from './levels';
import type { PlatformerLevel } from './levelSchema';
import { getPlatformerNavGraph, RIDER_TRAVERSAL_PROFILE, type NavNode } from './navGraph';
import { NpcActor, npcTraversalProfile } from './npcs';
import type { PlatformerState } from './state';

beforeAll(initializeRapier);

function reachedTargetNode(
  level: PlatformerLevel,
  x: number,
  y: number,
  vy: number,
  halfH: number,
  target: NavNode,
): boolean {
  if (target.bouncePad) {
    return Math.abs(x - target.x) <= 1.3 && Math.abs(y - target.y) <= 0.75;
  }
  const rect = [...level.solids, ...level.oneWay, ...level.bouncePads].find(r => r.id === target.surfaceId);
  if (!rect || Math.abs(vy) > 0.45) return false;
  if ((rect.angle ?? 0) !== 0) return Math.hypot(x - target.x, y - target.y) <= 1.25;
  const top = rect.y - rect.height / 2;
  return Math.abs(x - rect.x) <= rect.width / 2 + 0.45 && Math.abs(y + halfH - top) <= 0.45;
}

describe('geometry-agnostic navigation edge audit (real Rapier execution)', () => {
  for (const { id } of startingLevels) {
    it(`executes every ungated rider cross-surface edge in ${id}`, () => {
      const level = levelById(id);
      const graph = getPlatformerNavGraph(level, RIDER_TRAVERSAL_PROFILE);
      const cfg = platformerModule.validateConfig({ levelId: id });
      const failures: string[] = [];

      for (const a of graph.nodes) {
        for (const e of graph.edges[a.id]) {
          if (e.action === 'walk' || e.doorIds.length || e.breakableIds.length) continue;
          const b = graph.nodes[e.to];
          if (a.surfaceId === b.surfaceId) continue;

          const w0 = new RAPIER.World({ x: 0, y: 0 });
          w0.timestep = 1 / 30;
          const base = platformerModule.init({
            rapier: RAPIER, world: w0, rng: createSeededRng(1), config: cfg, tickRate: 30,
            colliders: new ColliderMetadataRegistry(), notice() {},
          });
          base.addPlayer({ playerId: 'r', peerId: 'r', displayName: 'r', local: true, hue: 0, spawnPoint: { x: a.x, y: a.y } });
          const s0 = base.readSnapshot();
          w0.free();

          // Isolate pure static nav geometry from live NPCs, boss stomp bounces, and crates.
          const st0 = s0.gameState as PlatformerState;
          const stunnedNpcs = st0.npcs
            ? Object.fromEntries(Object.entries(st0.npcs).map(([k, v]) => [k, { ...v, stunUntil: 9999 }]))
            : undefined;
          const parkedCrates = st0.crates
            ? Object.fromEntries(Object.entries(st0.crates).map(([k, v]) => [
              k,
              { ...v, x: -level.worldBounds.width / 2 + 1, y: -level.worldBounds.height / 2 + 1, vx: 0, vy: 0 },
            ]))
            : undefined;
          const defeatedBoss = st0.boss ? { ...st0.boss, state: 'defeated' as const, hp: 0 } : undefined;

          const world = new RAPIER.World({ x: 0, y: 0 });
          world.timestep = 1 / 30;
          const queue = new RAPIER.EventQueue(true);
          const sim = platformerModule.restoreCheckpoint(
            {
              rapier: RAPIER, world, rng: createSeededRng(1), config: cfg, tickRate: 30,
              colliders: new ColliderMetadataRegistry(), notice() {},
            },
            {
              version: 1,
              tick: s0.tick,
              setup: { gameId: 'platformer', version: 2, config: cfg },
              snapshot: {
                ...s0,
                gameState: {
                  ...st0,
                  ...(stunnedNpcs ? { npcs: stunnedNpcs } : {}),
                  ...(parkedCrates ? { crates: parkedCrates } : {}),
                  ...(defeatedBoss ? { boss: defeatedBoss } : {}),
                },
              },
            },
          );
          for (let i = 0; i < 3; i++) {
            sim.beforePhysics?.();
            world.step(queue);
            sim.step(drainRapierEvents(world, queue));
          }

          const startSnap = sim.readSnapshot();
          const tm = createTapMoveState();
          setTapMoveTarget(tm, { x: b.x, y: b.y }, startSnap.players[0], [{ x: b.x, y: b.y, action: e.action }]);
          let seq = 0;
          let ok = false;
          let endP = startSnap.players[0];
          for (let t = 0; t < 80; t++) {
            const snap = sim.readSnapshot();
            const inp = applyTapMove(
              tm,
              { sequence: ++seq, moveX: 0, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0, castSlots: [], slotPresses: [], slotReleases: [] },
              snap.players[0],
              { movementMode: 'platform' },
            );
            sim.submitInput('r', inp);
            sim.beforePhysics?.();
            world.step(queue);
            sim.step(drainRapierEvents(world, queue));
            endP = sim.readSnapshot().players[0];
            if (endP.respawnTick !== startSnap.players[0].respawnTick) break;
            if (reachedTargetNode(level, endP.x, endP.y, endP.vy, 0.69, b)) {
              ok = true;
              break;
            }
          }
          if (!ok) {
            failures.push(`${e.action} ${a.surfaceId}(${a.x.toFixed(1)},${a.y.toFixed(1)})->${b.surfaceId}(${b.x.toFixed(1)},${b.y.toFixed(1)}) end=(${endP.x.toFixed(1)},${endP.y.toFixed(1)})`);
          }
          queue.free();
          world.free();
        }
      }

      expect(failures, failures.join('\n')).toEqual([]);
    });

    const climbers = (levelById(id).npcs ?? []).filter(n => n.kind === 'climber');
    if (climbers.length) {
      it(`executes every ungated climber cross-surface edge in ${id}`, () => {
        const level = levelById(id);
        const spec = climbers[0];
        const graph = getPlatformerNavGraph(level, npcTraversalProfile(spec));
        const failures: string[] = [];

        for (const a of graph.nodes) {
          for (const e of graph.edges[a.id]) {
            if (e.action === 'walk' || e.doorIds.length || e.breakableIds.length) continue;
            const b = graph.nodes[e.to];
            if (a.surfaceId === b.surfaceId) continue;

            const world = new RAPIER.World({ x: 0, y: 0 });
            world.timestep = 1 / 30;
            for (const r of [...level.solids, ...level.oneWay, ...level.bouncePads]) {
              const rb = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(r.x, r.y).setRotation(r.angle ?? 0));
              world.createCollider(RAPIER.ColliderDesc.cuboid(r.width / 2, r.height / 2), rb);
            }
            const actor = new NpcActor({ rapier: RAPIER, world }, { ...spec, x: a.x, y: a.y, aggroRange: 99, patrolRadius: 0 });
            const targetRider = [{ id: 't', x: b.x, y: b.y, vx: 0, vy: 0 }];
            let ok = false;
            let endPos = { x: a.x, y: a.y };
            for (let t = 1; t <= 110; t++) {
              actor.step(t, 1 / 30, level, {}, targetRider, [], false, () => false, () => {});
              world.step();
              const p = actor.body.translation();
              const v = actor.body.linvel();
              endPos = p;
              if (reachedTargetNode(level, p.x, p.y, v.y, spec.height / 2, b)) {
                ok = true;
                break;
              }
            }
            if (!ok) {
              failures.push(`${e.action} ${a.surfaceId}(${a.x.toFixed(1)},${a.y.toFixed(1)})->${b.surfaceId}(${b.x.toFixed(1)},${b.y.toFixed(1)}) end=(${endPos.x.toFixed(1)},${endPos.y.toFixed(1)})`);
            }
            world.free();
          }
        }

        expect(failures, failures.join('\n')).toEqual([]);
      });
    }
  }
});
