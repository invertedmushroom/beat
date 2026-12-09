import { platformerFrameSampling } from './frameSampling';
import RAPIER from '@dimforge/rapier2d-compat';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { initializeRapier } from '../../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../../engine/rapierEvents';
import { createSeededRng } from '../../engine/prng';
import type { EngineSnapshot } from '../../engine/protocol';
import { SnapshotEncoder, SnapshotDecoder } from '../../net/snapshotCodec';
import { SnapshotSmoother } from '../../net/snapshotSmoothing';
import { applyTapMove, createTapMoveState, requestTapMove } from '../../input/tapMove';
import { promotionRoster } from '../../net/promotionRoster';
import { LocalSnapshotInterpolator } from '../../render/frameInterpolation';
import { createGameClientModule, listGameDescriptors, resolveSetupWorldBounds } from '../registry';
import { campaignBounds, firstLevel, levelById, registerPlatformerLevel, startingLevels, successor } from './levels';
import { platformer } from './descriptor';
import { parseReplay, ReplayRecorder, serializeReplay } from '../../replay/archive';
import { ReplayPlayer } from '../../replay/player';
import { platformerModule } from '.';
import { ferryX, validatePlatformerLevel, type PlatformerLevel } from './levelSchema';
import type { PlatformerState } from './state';
import { createPlatformerPredictor } from './predictor';
import { alignRemoteRiderX, wayfindingPostTopY } from './render';
import { NpcActor } from './npcs';
import { findTapNavPath, getPlatformerNavGraph } from './navGraph';
import {
  bossFixture,
  cavernFixture,
  ferryFixture,
  machineryFixture,
  powderFixture,
  registerAllTestFixtures,
  vaultFixture,
} from './testFixtures';

const cleanup: (() => void)[] = [];
let unregisterFixtures: (() => void) | undefined;
beforeAll(async () => {
  await initializeRapier();
  unregisterFixtures = registerAllTestFixtures();
});
afterAll(() => { unregisterFixtures?.(); });
afterEach(() => { for (const free of cleanup.splice(0)) free(); });

function match(restored?: EngineSnapshot, levelId = ferryFixture.id, game = platformerModule) {
  const world = new RAPIER.World({ x: 0, y: 0 });
  const queue = new RAPIER.EventQueue(true);
  cleanup.push(() => { queue.free(); world.free(); });
  world.timestep = 1 / platformer.tickRate;
  const config = game.validateConfig({ levelId });
  const ctx = {
    rapier: RAPIER, world, rng: createSeededRng(1), config, tickRate: platformer.tickRate,
    colliders: new ColliderMetadataRegistry(), notice() {},
  };
  const setup = { gameId: game.id, version: game.version, config };
  const sim = restored ? game.restoreCheckpoint(ctx, { version: 1, tick: restored.tick, setup, snapshot: restored }) : game.init(ctx);
  let seq = Math.max(0, ...restored?.players.map(p => p.lastInputSequence) ?? []);
  const bodyCount = () => ({ bodies: world.bodies.len(), colliders: world.colliders.len(), joints: world.impulseJoints.len() });
  return {
    sim, bodyCount,
    add(id: string, x: number, y: number) {
      sim.addPlayer({ playerId: id, peerId: id, displayName: id, local: true, hue: 23, spawnPoint: { x, y } });
    },
    input(
      id: string,
      moveX: number,
      jump = false,
      moveY = 0,
      extra?: { aimDx?: number; aimDy?: number; slotPresses?: number[]; slotReleases?: number[] },
    ) {
      const slotPresses = [...(jump ? [0] : []), ...(extra?.slotPresses ?? [])];
      sim.submitInput(id, {
        sequence: ++seq,
        moveX,
        moveY,
        aimDx: extra?.aimDx ?? 1,
        aimDy: extra?.aimDy ?? 0,
        sampledAtMs: 0,
        castSlots: [],
        slotPresses,
        slotReleases: extra?.slotReleases ?? [],
      });
    },
    advance(n: number) {
      for (let i = 0; i < n; i++) { sim.beforePhysics?.(); world.step(queue); sim.step(drainRapierEvents(world, queue)); }
      return sim.readSnapshot();
    },
  };
}

function until(m: ReturnType<typeof match>, condition: (s: EngineSnapshot) => boolean, budget = 700) {
  let s = m.sim.readSnapshot();
  for (let n = 0; n < budget && !condition(s); n++) s = m.advance(1);
  expect(condition(s), JSON.stringify({ tick: s.tick, players: s.players.map(p => [p.x, p.y]), state: s.gameState })).toBe(true);
  return s;
}

function playTap(
  m: ReturnType<typeof match>, target: { x: number; y: number }, ticks: number,
  retaps: ReadonlyMap<number, { x: number; y: number }> = new Map(),
) {
  const frame = m.sim.readSnapshot();
  const client = createGameClientModule({ gameId: platformer.id, version: platformer.version, config: { levelId: frame.gameState!.levelId } });
  const controls = createTapMoveState();
  const rider = frame.players[0];
  const tap = (point: typeof target) => {
    requestTapMove(controls, point, rider.playerId, client, m.sim.readSnapshot());
  };
  tap(target);
  const route = controls.waypoints;
  const frames = [];
  let jumps = 0;
  for (let i = 0; i < ticks; i++) {
    const retap = retaps.get(i);
    if (retap) tap(retap);
    const snapshot = m.sim.readSnapshot();
    const input = applyTapMove(controls, {
      sequence: rider.lastInputSequence + i + 1, moveX: 0, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0,
      castSlots: [], slotPresses: [], slotReleases: [],
    }, snapshot.players[0], { movementMode: 'platform', snapshot });
    if (input.slotPresses.includes(0)) jumps++;
    m.sim.submitInput(rider.playerId, input);
    frames.push(m.advance(1));
  }
  return { frames, jumps, route, controls };
}

// ---------------------------------------------------------------------------
// 1. Geometry-agnostic campaign `.tmj` invariants (never pinned to map coords)
// ---------------------------------------------------------------------------

it('validates all live campaign stages, lobby defaults, progression chain, and signpost placement without hardcoded map coordinates', () => {
  expect(listGameDescriptors()[0].id).toBe(platformer.id);
  expect(startingLevels.length).toBeGreaterThan(0);

  let cursor = firstLevel;
  const visited: string[] = [];
  while (cursor) {
    visited.push(cursor.id);
    expect(() => validatePlatformerLevel(cursor)).not.toThrow();
    expect(cursor.worldBounds.width).toBeLessThanOrEqual(campaignBounds.width);
    expect(cursor.worldBounds.height).toBeLessThanOrEqual(campaignBounds.height);
    const signX = cursor.spawns[0].x + 3;
    const floor = cursor.solids.find(
      s => (s.angle ?? 0) === 0
        && signX >= s.x - s.width / 2
        && signX <= s.x + s.width / 2
        && s.y - s.height / 2 >= cursor.spawns[0].y - 0.1,
    );
    expect(floor, `spawn signpost floor missing in ${cursor.id}`).toBeDefined();
    expect(wayfindingPostTopY(cursor) + 2.6).toBeCloseTo(floor!.y - floor!.height / 2, 3);
    cursor = successor(cursor)!;
  }
  expect(visited).toEqual(startingLevels.map(s => s.id));

  // Schema validator rejects broken references, excessive press stroke, out-of-bounds ferries, and unknown level IDs.
  expect(() => validatePlatformerLevel({ ...machineryFixture, presses: [{ ...machineryFixture.presses[0], stroke: 40 }] })).toThrow();
  for (const changes of [
    { doors: [{ ...ferryFixture.doors[0], opensWhen: 'absent' }] },
    { movingPlatforms: [{ ...ferryFixture.movingPlatforms[0], toX: 21 }] },
    { hazards: [...ferryFixture.switches] },
  ]) {
    expect(() => validatePlatformerLevel({ ...ferryFixture, ...changes })).toThrow();
  }
  expect(() => platformer.validateConfig({ levelId: 'absent' })).toThrow();
  expect(levelById(firstLevel.id).id).toBe(firstLevel.id);
});

// ---------------------------------------------------------------------------
// 2. Tap-to-move behavior (runs on inline fixtures)
// ---------------------------------------------------------------------------

it.each([-1, 1])('runs up to a distant diagonal tap and jumps once near the target, direction %i', direction => {
  const m = match(undefined, machineryFixture.id);
  m.add('rider', -52, 1.9);
  const rider = m.advance(20).players[0];
  const target = { x: rider.x + direction * 8, y: rider.y - 2 };
  const { frames, jumps } = playTap(m, target, 70);
  expect(Math.sign(frames[0].players[0].vx)).toBe(direction);
  expect(frames[0].players[0].vy).toBe(0);
  const takeoff = frames.find(s => s.players[0].vy < -1)!.players[0];
  const remaining = (target.x - takeoff.x) * direction;
  expect(remaining).toBeGreaterThan(0.5);
  expect(remaining).toBeLessThan(2);
  const apex = frames.reduce((a, b) => a.players[0].y < b.players[0].y ? a : b).players[0];
  expect(Math.abs(apex.x - target.x)).toBeLessThan(0.5);
  expect(jumps).toBe(1);
});

it('jumps promptly for a nearby diagonal tap, walks for head-height taps, and walks into tapped hazards', () => {
  const m = match(undefined, ferryFixture.id);
  m.add('rider', -13, 1.9);
  const rider = m.advance(20).players[0];
  const walk = playTap(m, { x: rider.x + 3, y: rider.y - 1 }, 28);
  expect(walk.jumps).toBe(0);
  const arrived = walk.frames.at(-1)!.players[0];
  expect(arrived.x).toBeGreaterThan(rider.x + 2.5);
  const jump = playTap(m, { x: arrived.x - 1, y: arrived.y - 2 }, 24);
  expect(jump.frames[0].players[0].vy).toBeLessThan(-1);
  expect(jump.frames[0].players[0].vx).toBeLessThan(0);
  expect(jump.jumps).toBe(1);

  const drain = match(undefined, machineryFixture.id);
  drain.add('rider', -10, 2.2);
  drain.advance(12);
  const res = playTap(drain, machineryFixture.hazards[0], 70);
  expect(res.frames.some(s => s.players[0].respawnTick > 0)).toBe(true);
  expect(res.jumps).toBe(0);
});

it('supports mid-air sideways double-jump tap and refuses high taps behind a closed gate', () => {
  const m = match(undefined, cavernFixture.id);
  m.add('rider', -10, 5.2);
  m.advance(10);
  m.input('rider', 1, true);
  m.advance(12);
  const beforeTap = m.sim.readSnapshot().players[0];
  const air = playTap(m, { x: beforeTap.x + 1.5, y: beforeTap.y - 2.2 }, 15);
  expect(air.jumps).toBe(1);
  expect(air.frames[0].players[0].vy).toBeLessThan(-5);
  expect(air.frames.some(s => s.events?.some(e => e.kind === 'doubleJump'))).toBe(true);

  const g = match(undefined, cavernFixture.id);
  g.add('rider', -7.2, 5.2);
  g.advance(10);
  const start = g.sim.readSnapshot().players[0];
  const blocked = playTap(g, { x: -2.0, y: 2.0 }, 24);
  expect(blocked.jumps).toBe(0);
  expect(blocked.frames.at(-1)!.players[0].x).toBeCloseTo(start.x, 1);
});

it.each([
  ['far deck tap', { x: 10.5, y: 2.2 }],
  ['mid-air right tap', { x: 4.5, y: 1.5 }],
  ['mid-air up-right tap', { x: 5.5, y: -1.5 }],
])('crosses a grapple chasm by tethering chasm-ring then %s', (_, tap) => {
  const m = match(undefined, vaultFixture.id);
  m.add('rider', -5.6, 2.2);
  m.advance(4);
  const aimX = 5.6, aimY = -2.85, len = Math.hypot(aimX, aimY);
  m.input('rider', 0, false, 0, { aimDx: aimX / len, aimDy: aimY / len, slotPresses: [1], slotReleases: [1] });
  until(m, s => s.players[0].x > -1.0 && s.players[0].y < 0.5, 20);
  const { frames } = playTap(m, tap, 60);
  expect(frames.some(s => s.players[0].respawnTick > 0)).toBe(false);
  expect(frames.at(-1)!.players[0].x).toBeGreaterThan(4.0);
});

it('climbs onto an elevated shelf via tap-to-move from a crate underneath or with feather buff', () => {
  // 1. Standing on crate-chasm directly beneath switch-shelf -> dynamic ballistic jump onto shelf.
  const base = match(undefined, vaultFixture.id);
  base.add('rider', 19.5, 1.35);
  const snap0 = base.sim.readSnapshot();
  const st0 = snap0.gameState as PlatformerState;
  const fromCrate = match({
    ...snap0,
    gameState: {
      ...st0,
      crates: { ...st0.crates!, 'crate-chasm': { x: 19.5, y: 2.52, vx: 0, vy: 0 } },
    },
  }, vaultFixture.id);
  fromCrate.advance(6);
  const rCrate = playTap(fromCrate, { x: 19.5, y: -1.0 }, 50);
  expect(rCrate.frames.some(s => (s.gameState as PlatformerState).switches['surge-switch'] !== undefined)).toBe(true);

  // 2. Standing on center-deck with vault-feather -> triple jump onto switch-shelf.
  const feathered = match(undefined, vaultFixture.id);
  feathered.add('rider', 14.0, 2.2);
  until(feathered, s => ((s.gameState as PlatformerState).riders[0].featherUntil ?? 0) > s.tick, 10);
  const rFeather = playTap(feathered, { x: 19.5, y: -1.0 }, 90);
  expect(rFeather.frames.some(s => (s.gameState as PlatformerState).switches['surge-switch'] !== undefined)).toBe(true);
});

it('drops to the first shelf below a tap in open air', () => {
  const m = match(undefined, cavernFixture.id);
  m.add('rider', -11, -0.3);
  m.advance(6);
  const { route, frames } = playTap(m, { x: -11, y: 1.2 }, 60);
  expect(route?.some(wp => wp.action === 'oneWayDrop')).toBe(true);
  const final = frames.at(-1)!.players[0];
  expect(final.y).toBeCloseTo(3.47, 1);
  expect(final.vy).toBeCloseTo(0);
});

for (const { id } of startingLevels) {
  const graph = getPlatformerNavGraph(levelById(id));
  const spanByNode = new Map(graph.spans.flatMap(span => span.nodeIds.map(node => [node, span] as const)));
  for (const a of graph.nodes) {
    const launch = spanByNode.get(a.id)!;
    for (const edge of graph.edges[a.id]) {
      const b = graph.nodes[edge.to];
      if (edge.action !== 'jump' || edge.doorIds.length || edge.breakableIds.length || Math.abs(b.y - a.y) > 0.45) continue;
      const landing = spanByNode.get(b.id)!;
      if (launch.maxX >= landing.minX && landing.maxX >= launch.minX) continue;
      it(`lands a level tap across the ${a.surfaceId}–${b.surfaceId} gap in ${id} (edge ${a.id}–${b.id})`, () => {
        const m = match(undefined, id);
        const first = graph.nodes[launch.nodeIds[0]];
        const last = graph.nodes[launch.nodeIds[launch.nodeIds.length - 1]];
        m.add('rider', (first.x + last.x) / 2, (first.y + last.y) / 2);
        const before = m.advance(6).players[0];
        const { frames } = playTap(m, b, 360);
        expect(frames.some(({ players: [r] }) => r.respawnTick === before.respawnTick
          && Math.abs(r.x - b.x) < 0.65 && Math.abs(r.y - b.y) < 0.35 && Math.abs(r.vy) < 0.05)).toBe(true);
      });
    }
  }
}

it.each([-1, 1])('runs up and lands a level gap tap in direction %i', direction => {
  const level = {
    ...ferryFixture, id: 'fixture-level-gap', movingPlatforms: [], doors: [], hazards: [],
    solids: [-1, 1].map(side => ({ id: 'bank' + side, x: side * 6.5, y: 5, width: 10, height: 4 })),
  };
  cleanup.push(registerPlatformerLevel(level));
  const m = match(undefined, level.id);
  m.add('rider', -direction * 6.5, 2.29);
  m.advance(6);
  const { jumps, frames } = playTap(m, { x: direction * 4, y: 2.29 }, 80);
  const final = frames.at(-1)!.players[0];
  expect(jumps).toBe(1);
  expect(final.x).toBeCloseTo(direction * 4, 0);
  expect(final.y).toBeCloseTo(2.29, 1);
  expect(final.vy).toBeCloseTo(0);
});

function airTapLevel(overrides: Partial<PlatformerLevel> = {}): PlatformerLevel {
  return {
    ...ferryFixture, id: 'fixture-air-tap', movingPlatforms: [], doors: [], hazards: [],
    solids: [
      ...[-1, 1].map(side => ({ id: 'bank' + side, x: side * 7, y: 5, width: 8, height: 4 })),
      { id: 'pit-floor', x: 0, y: 8, width: 6, height: 1 },
    ],
    ...overrides,
  };
}

function airTapRoom(level = airTapLevel()) {
  cleanup.push(registerPlatformerLevel(level));
  return match(undefined, level.id);
}

function overhangSolids(side: number, offset: number, rise: number) {
  return [
    { id: 'step', x: -side * offset, y: 3.5, width: 0.85, height: 1 },
    { id: 'shelf', x: side * 2, y: 3 - rise + 0.06, width: 4, height: 0.12 },
  ];
}

function overhangRoom(side: number, offset = 0.45, rise = 1.62, obstacles: PlatformerLevel['solids'] = []) {
  const m = airTapRoom(airTapLevel({ solids: [...overhangSolids(side, offset, rise), ...obstacles] }));
  m.add('rider', -side * offset, 2.29);
  m.advance(6);
  return m;
}

it.each([-1, 1])('jumps beside the overhang then steers onto the tapped shelf in direction %i', side => {
  const m = overhangRoom(side);
  const { frames, jumps, controls } = playTap(m, { x: side * 1.1, y: 1.38 }, 60);
  const end = frames.at(-1)!.players[0];
  expect(end.y).toBeCloseTo(0.67, 1);
  expect(Math.abs(end.x - side * 1.1)).toBeLessThan(0.45);
  expect(end.vy).toBe(0);
  expect(jumps).toBe(1);
  const rising = frames.find(f => f.players[0].vy < -1)!.players[0];
  expect(Math.abs(rising.vx)).toBeLessThan(0.05);
  expect(controls.target).toBeUndefined();
  expect(controls.rejectedTarget).toBeUndefined();
});

it('starts steering earlier across a wider gap and walks to a tap beyond the landing', () => {
  const m = overhangRoom(1, 0.92, 1.70);
  const { frames, jumps, controls } = playTap(m, { x: 3.4, y: 1.30 }, 60);
  const firstSteer = frames.findIndex(f => f.players[0].vx > 1);
  expect(firstSteer).toBeGreaterThan(0);
  // The rider starts moving across the gap before its feet clear the shelf, and clears the lip in time.
  expect(frames[firstSteer - 1].players[0].y).toBeGreaterThan(0.59);
  const end = frames.at(-1)!.players[0];
  expect(end.y).toBeCloseTo(0.59, 1);
  expect(Math.abs(end.x - 3.4)).toBeLessThan(0.45);
  expect(end.vy).toBe(0);
  expect(jumps).toBe(1);
  expect(controls.rejectedTarget).toBeUndefined();
});

it.each([1, 2])('finishes the Bellows ledge jump and walks to the latest of %i same-shelf retaps', count => {
  const level = levelById('bellows');
  const bank = level.solids.find(s => s.id === 'bank-top')!;
  const lip = bank.x + bank.width / 2;
  const y = bank.y - bank.height / 2 + 0.05;
  const m = match(undefined, level.id);
  const floor = level.solids.find(s => s.id === 'outflow')!;
  m.add('rider', lip + 2, floor.y - floor.height / 2 - 0.71);
  m.advance(6);
  const retaps = new Map([[2, { x: lip - 3, y }]]);
  if (count === 2) retaps.set(4, { x: lip - 1.8, y });
  const target = [...retaps.values()].at(-1)!;
  const { frames, jumps, controls } = playTap(m, { x: lip - 0.8, y }, 80, retaps);
  expect(frames[1].players[0].vy).toBeLessThan(0);
  expect(jumps).toBe(1);
  const rider = frames.at(-1)!.players[0];
  expect(Math.abs(rider.x - target.x)).toBeLessThan(0.45);
  expect(rider.y).toBeCloseTo(bank.y - bank.height / 2 - 0.71, 1);
  expect(controls.target).toBeUndefined();
  expect(controls.rejectedTarget).toBeUndefined();
});

it.each(['opens', 'closes'] as const)('uses the gate state at touchdown when it %s after the retap', change => {
  const opens = change === 'opens';
  const sluice = opens
    ? { mode: 'latch' as const, x: 0.48, y: 0.67 }
    : { mode: 'timed' as const, x: -0.45, y: 2.29, durationTicks: 6 };
  const level = airTapLevel({
    solids: overhangSolids(1, 0.45, 1.62),
    switches: [{ id: 'sluice', width: 0.12, height: 0.12, ...sluice }],
    doors: [{ id: 'gate', x: 1.6, y: 0.3, width: 0.15, height: 2, opensWhen: 'sluice' }],
  });
  const m = airTapRoom(level);
  m.add('rider', -0.45, 2.29);
  m.advance(6);
  const newTap = { x: 2.8, y: 1.38 };
  const { route, frames, jumps, controls } = playTap(m, { x: 0.8, y: 1.38 }, 60, new Map([[2, newTap]]));
  expect(route[0]?.action).toBe('jumpToLedge');
  expect((frames[1].gameState as PlatformerState).switches.sluice !== undefined).toBe(!opens);
  const last = frames.at(-1)!;
  expect((last.gameState as PlatformerState).switches.sluice !== undefined).toBe(opens);
  expect(jumps).toBe(1);
  expect(last.players[0].y).toBeCloseTo(0.67, 1);
  if (opens) {
    expect(Math.abs(last.players[0].x - newTap.x)).toBeLessThan(0.45);
    expect(controls.rejectedTarget).toBeUndefined();
  } else {
    expect(last.players[0].x).toBeCloseTo(route[0].x, 1);
    expect(controls.rejectedTarget).toEqual(newTap);
  }
});

it('plans a fresh route when the retap selects a separate shelf at the same height', () => {
  const shelf = { id: 'far-shelf', x: 6, y: 1.44, width: 2, height: 0.12 };
  const m = overhangRoom(1, 0.45, 1.62, [shelf]);
  const retap = { x: shelf.x, y: 1.38 };
  const { frames, controls } = playTap(m, { x: 0.8, y: 1.38 }, 3, new Map([[2, retap]]));
  expect(frames[1].players[0].vy).toBeLessThan(0);
  expect(controls.walkOnLanding).toBeUndefined();
  expect(controls.waypoints.at(-1)?.x).toBeCloseTo(shelf.x, 1);
});

it('rules out the ledge jump when a low ceiling obstructs the vertical ascent', () => {
  const m = overhangRoom(1, 0.45, 1.62, [{ id: 'ceiling', x: -0.6, y: 0.25, width: 1.10, height: 0.12 }]);
  const { route, frames } = playTap(m, { x: 1.1, y: 1.38 }, 60);
  expect(route?.some(wp => wp.action === 'jumpToLedge') ?? false).toBe(false);
  expect(frames.some(f => f.players[0].x > 0 && Math.abs(f.players[0].y - 0.67) < 0.08)).toBe(false);
});

it.each([8, 90])('checks a gate on the walk after landing with %i open ticks left', durationTicks => {
  const m = overhangRoom(1);
  const snapshot = m.sim.readSnapshot();
  const level = levelById(snapshot.gameState!.levelId);
  const gate = { id: 'shelf-gate', x: 1.6, y: 0.3, width: 0.15, height: 2, opensWhen: 'sluice' };
  const timed = { ...level, doors: [gate], switches: [{ ...level.switches[0], mode: 'timed' as const, durationTicks }] };
  const route = findTapNavPath(timed, snapshot.players[0], { x: 2.5, y: 1.38 }, { sluice: snapshot.tick }, snapshot.tick,
    { groundJump: { tickRate: platformer.tickRate, obstacles: [] } });
  expect(route?.some(wp => wp.action === 'jumpToLedge') ?? false).toBe(durationTicks === 90);
});

it.each([-1, 1])('jumps once through a sideways air tap in direction %i', direction => {
  const m = airTapRoom();
  m.add('rider', -direction * 3.6, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: start.x + direction * 3, y: start.y };
  const { frames, jumps, controls } = playTap(m, target, 45);
  expect(jumps).toBe(1);
  expect(frames.some(({ players: [r] }) => r.vy > 1 &&
    Math.hypot(r.x - target.x, r.y - target.y) < 0.35)).toBe(true);
  expect(controls.target).toBeUndefined();
  expect(controls.rejectedTarget).toBeUndefined();
});

it('rejects a sideways air tap under a low ceiling before moving', () => {
  const level = airTapLevel();
  level.solids.push({ id: 'ceiling', x: -3, y: 0.75, width: 8, height: 0.4 });
  const m = airTapRoom(level);
  m.add('rider', -3.6, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: start.x + 3, y: start.y };
  const { route, frames, jumps, controls } = playTap(m, target, 35);
  expect(route?.length ?? 0).toBe(0);
  expect(jumps).toBe(0);
  expect(frames.at(-1)!.players[0].x).toBeCloseTo(start.x, 2);
  expect(controls.rejectedTarget).toEqual(target);
});

it.each([-0.9, 0.4])('walks to a viable takeoff for an air tap with vertical offset %f', dy => {
  const m = airTapRoom();
  m.add('rider', -8, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: 0.1, y: start.y + dy };
  const { route, frames, jumps, controls } = playTap(m, target, 65);
  expect(route?.at(-1)?.action).toBe('jumpToAir');
  expect(frames[0].players[0].vy).toBe(0);
  expect(frames[0].players[0].x).toBeGreaterThan(start.x);
  expect(jumps).toBe(1);
  expect(frames.some(({ players: [r] }) => r.vy > 0 && Math.hypot(r.x - target.x, r.y - target.y) < 0.35)).toBe(true);
  expect(controls.rejectedTarget).toBeUndefined();
});

it('plans a sideways air tap through an open gate or a broken block', () => {
  const barrier = { id: 'barrier', x: -2.2, y: 0.6, width: 0.08, height: 4 };
  const gate = airTapLevel({ doors: [{ ...barrier, opensWhen: 'sluice' }] });
  const block = airTapLevel({ breakables: [barrier] });
  const from = { x: -3.6, y: 2.29 };
  const target = { x: -0.6, y: from.y };
  const groundJump = { tickRate: 30, obstacles: [] };
  expect(findTapNavPath(gate, from, target, {}, 10, { groundJump })).toBeUndefined();
  expect(findTapNavPath(gate, from, target, { sluice: 1 }, 10, { groundJump })?.at(-1)?.action).toBe('jumpToAir');
  expect(findTapNavPath(block, from, target, {}, 10, { groundJump })).toBeUndefined();
  expect(findTapNavPath(block, from, target, {}, 10, { groundJump, broken: { barrier: 2 } })?.at(-1)?.action).toBe('jumpToAir');
});

it.each([[-3.4, true], [-0.6, false]] as const)('checks a one-way shelf at x=%f during a sideways air tap', (x, reachable) => {
  const level = airTapLevel({ oneWay: [{ id: 'shelf', x, y: 1.65, width: 1.2, height: 0.16 }] });
  const m = airTapRoom(level);
  m.add('rider', -3.6, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: -0.6, y: start.y };
  const { frames, jumps, controls } = playTap(m, target, 40);
  expect(jumps).toBe(reachable ? 1 : 0);
  expect(frames.some(({ players: [r] }) => r.vy > 0 && Math.hypot(r.x - target.x, r.y - target.y) < 0.35)).toBe(reachable);
  expect(controls.rejectedTarget).toEqual(reachable ? undefined : target);
});

it.each([false, true])('uses the actual jump height for a sideways air tap with feather=%s', feather => {
  const pickup = { id: 'feather', kind: 'feather' as const, x: -3.6, y: 2.29, width: 1, height: 1, durationTicks: 90, respawnTicks: 300 };
  const m = airTapRoom(airTapLevel({ pickups: feather ? [pickup] : [] }));
  m.add('rider', -3.6, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: start.x + 2.5, y: start.y - 2.05 };
  const { frames, jumps, controls } = playTap(m, target, 45);
  expect(jumps).toBe(feather ? 1 : 0);
  expect(frames.some(({ players: [r] }) => r.vy > 0 && Math.hypot(r.x - target.x, r.y - target.y) < 0.35)).toBe(feather);
  expect(controls.rejectedTarget).toEqual(feather ? undefined : target);
});

it('routes a lower tap in the same gap to the pit floor', () => {
  const m = airTapRoom();
  m.add('rider', -3.6, 2.29);
  const start = m.advance(6).players[0];
  const target = { x: -0.6, y: start.y + 1.2 };
  const { route, frames } = playTap(m, target, 75);
  expect(route?.at(-1)?.y).toBeGreaterThan(6);
  const rider = frames.at(-1)!.players[0];
  expect(rider.y).toBeCloseTo(6.79, 1);
  expect(Math.abs(rider.x - target.x)).toBeLessThan(0.5);
});

it('boards moving ferry via tap-to-move, avoids stray post-climb jumps, and jumps directly from crown-perch to catwalks', () => {
  // 1. Tap-to-move boards docked ferry across its full deck & height envelope.
  for (const tap of [{ x: -1.2, y: 2.5 }, { x: -2.35, y: 0.9 }]) {
    const m = match(undefined, ferryFixture.id);
    m.add('rider', -5.5, 2.29);
    m.advance(6);
    const res = playTap(m, tap, 60);
    const endSnap = res.frames.at(-1)!;
    expect((endSnap.gameState as PlatformerState).riders[0].support).toBe('ferry');
    expect(endSnap.players[0].x).toBeGreaterThan(-3.8);
  }

  // 2. Climbing onto upper-gallery to a distant point never fires a stray extra jump after landing.
  const c = match(undefined, cavernFixture.id);
  c.add('rider', -11, -0.35);
  c.advance(10);
  const r = playTap(c, { x: -30, y: -2.31 }, 160);
  const end = r.frames.at(-1)!.players[0];
  let upperJumps = 0;
  let onUpper = false;
  for (let i = 1; i < r.frames.length; i++) {
    const prev = r.frames[i - 1].players[0];
    const cur = r.frames[i].players[0];
    if (prev.y <= -2.1 && prev.x <= -14.2) onUpper = true;
    if (cur.vy < -5 && prev.vy >= -0.5 && onUpper) upperJumps++;
  }
  expect(end.y).toBeCloseTo(-2.31, 1);
  expect(end.x).toBeLessThan(-28.5);
  expect(upperJumps).toBe(0);

  // 3. Crown-perch -> lower catwalks jumps directly across the gap without dropping to the floor.
  for (const tap of [{ x: 6.85, y: 1.15 }, { x: 6.85, y: 0.7 }, { x: -6.85, y: 1.15 }]) {
    const g = match(undefined, bossFixture.id);
    g.add('rider', tap.x > 0 ? 2.3 : -2.3, -1.85);
    g.advance(6);
    const res = playTap(g, tap, 45);
    const landed = res.frames.at(-1)!.players[0];
    const maxY = Math.max(...res.frames.map(f => f.players[0].y));
    expect(landed.x).toBeCloseTo(tap.x, 0);
    expect(landed.y).toBeLessThan(1.4);
    expect(maxY).toBeLessThan(2.0);
  }
});

// ---------------------------------------------------------------------------
// 3. Movement, Ferry, Spring Presses, Prediction, Codec v4, & 144 Hz Sampling
// ---------------------------------------------------------------------------

it('climbs ramps, latches gates, blocks closed doors, respawns at checkpoints, and crosses ferry docks cleanly', () => {
  // Ramp + latch + jump + land.
  const r = match(undefined, ferryFixture.id);
  r.add('a', -13, 2);
  r.advance(12);
  r.input('a', -1);
  const ramp = r.advance(20);
  expect(ramp.players[0].y).toBeLessThan(2);
  expect((ramp.gameState as PlatformerState).switches.sluice).toBeGreaterThan(0);
  r.input('a', 0, true);
  expect(r.advance(7).players[0].y).toBeLessThan(ramp.players[0].y - 1);
  expect(r.advance(21).events?.some(e => e.kind === 'land')).toBe(true);

  // Closed door blocks movement; opening it allows passing to checkpoint & hazard respawn.
  const d = match(undefined, ferryFixture.id);
  d.add('rider', -9, 2);
  d.input('rider', 1);
  expect(d.advance(28).players[0].x).toBeLessThan(-7.8);
  d.add('keeper', -17.3, 1.8);
  d.advance(13);
  d.input('rider', 0);
  expect((d.sim.readSnapshot().gameState as PlatformerState).riders[0].checkpoint).toBe('dock');
  d.advance(150);
  d.input('rider', 1);
  d.advance(12);
  d.input('rider', 0);
  const saved = d.advance(40);
  expect(saved.players[0].respawnTick).toBeGreaterThan(0);
  expect(saved.players[0].x).toBeCloseTo(-5.3, 1);

  // Smooth step off west & east ferry dock seams without snagging or drag from departing ferry.
  const west = match(undefined, ferryFixture.id);
  west.add('rider', -2.35, 2.31);
  west.advance(3);
  expect((west.sim.readSnapshot().gameState as PlatformerState).riders[0].support).toBe('ferry');
  west.input('rider', -1);
  const onWest = until(west, s => s.players[0].x < -4.8, 60);
  expect((onWest.gameState as PlatformerState).riders[0].support).toBe('');

  const east = match(undefined, ferryFixture.id);
  east.add('keeper', -17.3, 1.8);
  east.add('rider', -2.35, 2.29);
  until(east, s => s.players[1].x >= 7.25, 260);
  east.input('rider', 1);
  const onEast = until(east, s => s.players[1].x > 9.6, 40);
  expect((onEast.gameState as PlatformerState).riders[1].support).toBe('');
  east.input('rider', 0);
  const afterDepart = east.advance(100);
  expect(afterDepart.players[1].x).toBeGreaterThan(9.5);
  expect(afterDepart.players[1].respawnTick).toBe(0);
});

it('supports double jump, wall-slide/wall-jump, one-way drop-through, bounce pads, and swift/feather pickups', () => {
  // Double jump + grounded reset + no triple jump without feather.
  const dj = match(undefined, ferryFixture.id);
  dj.add('rider', -12, 2.2);
  dj.advance(8);
  dj.input('rider', 0, true);
  dj.advance(10);
  dj.input('rider', 0, false);
  const peak1 = dj.advance(4);
  dj.input('rider', 0, true);
  const afterAir = dj.advance(6);
  expect(afterAir.players[0].y).toBeLessThan(peak1.players[0].y - 0.5);
  expect((afterAir.gameState as PlatformerState).riders[0].airJumpsLeft).toBe(0);
  dj.input('rider', 0, false);
  dj.advance(6);
  const vyBeforeThird = dj.sim.readSnapshot().players[0].vy;
  dj.input('rider', 0, true);
  expect(dj.advance(1).players[0].vy).toBeGreaterThanOrEqual(vyBeforeThird);
  dj.input('rider', 0, false);
  const landed = until(dj, s => (s.gameState as PlatformerState).riders[0].airJumpsLeft === 1 && s.players[0].vy === 0, 80);
  expect(landed.players[0].y).toBeCloseTo(2.29, 1);

  // Wall-slide + wall-jump kick off closed gate.
  const ws = match(undefined, ferryFixture.id);
  ws.add('rider', -8.3, 2.2);
  ws.advance(6);
  ws.input('rider', 1, true);
  ws.advance(12);
  ws.input('rider', 1, false);
  until(ws, s => s.players[0].vy > 0.5 && (s.gameState as PlatformerState).riders[0].wallDir === 1, 25);
  expect(ws.advance(6).players[0].vy).toBeLessThanOrEqual(3.3);
  ws.input('rider', 1, true);
  const kicked = ws.advance(2);
  expect(kicked.players[0].vx).toBeLessThan(-4);
  expect(kicked.players[0].vy).toBeLessThan(-5);
  expect(kicked.events?.some(e => e.kind === 'wallJump')).toBe(true);

  // One-way drop-through + bounce pad lift + feather/swift pickups + checkpoint parity.
  const ow = match(undefined, machineryFixture.id);
  ow.add('rider', -26, -1.45);
  expect(ow.advance(8).players[0].y).toBeCloseTo(-1.45, 1);
  ow.input('rider', 0, false, 1);
  expect(until(ow, s => s.players[0].y > 0.5, 30).players[0].y).toBeGreaterThan(0.5);

  const pad = match(undefined, machineryFixture.id);
  pad.add('rider', -32, 2.0);
  expect(until(pad, s => s.players[0].vy < -13, 20).players[0].vy).toBeLessThan(-13);

  const f = match(undefined, machineryFixture.id);
  f.add('rider', -20, -2.0);
  const picked = f.advance(2);
  const fState = picked.gameState as PlatformerState;
  expect(picked.events?.some(e => e.kind === 'pickup')).toBe(true);
  expect(fState.pickups?.['gallery-feather']).toBeGreaterThan(picked.tick);
  expect(fState.riders[0].airJumpsLeft).toBe(2);
  expect(match(picked, machineryFixture.id).sim.readSnapshot().gameState).toEqual(picked.gameState);

  const sw = match(undefined, machineryFixture.id);
  sw.add('rider', 6, 1.2);
  expect((sw.advance(2).gameState as PlatformerState).riders[0].boostUntil).toBeGreaterThan(0);
  sw.input('rider', 1);
  expect(sw.advance(4).players[0].vx).toBeGreaterThan(8.0);
});

it('replicates wide positions, restores spring presses, syncs tick-1 colliders, crushes riders, and interpolates replays', async () => {
  const m = match(undefined, machineryFixture.id);
  m.add('rider', -69, 2);
  const frame = m.advance(32);
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: machineryFixture.id } };
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, 'platformer');
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(frame)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  expect(decoded?.players[0].x).toBeCloseTo(-69, 2);
  const restored = match(decoded!, machineryFixture.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(frame.gameState);
  const at = (s: EngineSnapshot) => (s.gameState as PlatformerState).presses!['forge-press'];
  expect(Math.abs(at(frame).vy)).toBeGreaterThan(1);
  const actual = at(restored.advance(7)), expected = at(m.advance(7));
  expect(actual.y).toBeCloseTo(expected.y, 3);
  expect(actual.vy).toBeCloseTo(expected.vy, 3);
  for (const presses of [undefined, {}, { ...frame.gameState?.presses as object, 'forge-press': { y: 1e4, vy: 0 } }]) {
    expect(() => match({ ...frame, gameState: { ...frame.gameState, presses } }, machineryFixture.id)).toThrow(/Invalid platformer checkpoint/);
  }
  expect(createGameClientModule(setup).sceneForSnapshot?.(frame)?.worldBounds).toEqual(machineryFixture.worldBounds);

  // Replay sub-tick interpolation & backward seek across stages.
  const a = m.advance(4), b = m.advance(4);
  const recorder = new ReplayRecorder({ version: 1, setup, source: 'host', recordedAt: 0 });
  recorder.record(a);
  recorder.record(b);
  const next = match(undefined, ferryFixture.id);
  next.add('rider', ferryFixture.spawns[0].x, ferryFixture.spawns[0].y);
  const c = next.advance(b.tick + 2);
  recorder.record(c);
  const player = new ReplayPlayer(parseReplay(serializeReplay(recorder.clip()!).buffer));
  const frameAtTick = (tick: number) => {
    player.seek((tick - a.tick) * 1000 / platformer.tickRate);
    return player.frame(0);
  };
  expect(frameAtTick(c.tick).snapshot.gameState?.levelId).toBe(ferryFixture.id);
  expect(frameAtTick(c.tick - 0.5).snapshot.gameState?.levelId).toBe(machineryFixture.id);
  const between = frameAtTick(a.tick + 1.5);
  expect(at(between.snapshot).y).toBeCloseTo(at(a).y + (at(b).y - at(a).y) * 0.375, 4);

  // Lowered press collider blocks on tick 1 for both restore & predictor, and crushes riders to checkpoint.
  const p = match(undefined, machineryFixture.id);
  p.add('rider', -39.75, 2.31);
  const lowered = until(p, s => ((s.gameState as PlatformerState).presses!['forge-press'].y) > 2.0, 120);
  const pRestored = match(lowered, machineryFixture.id);
  pRestored.input('rider', 1);
  expect(pRestored.advance(1).players[0].x).toBeLessThan(-39.62);
  const predictor = await createPlatformerPredictor({ levelId: machineryFixture.id });
  const pending = [{ sequence: lowered.players[0].lastInputSequence + 1, moveX: 1, moveY: 0,
    aimDx: 1, aimDy: 0, sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [] }];
  try {
    expect(predictor.predictLocalPlayer!(lowered.players[0], pending, 1 / 30, lowered).x).toBeLessThan(-39.62);
  } finally { predictor.destroy(); }

  const crush = match(undefined, machineryFixture.id);
  crush.add('rider', -43, 2);
  crush.advance(4);
  crush.input('rider', 1);
  until(crush, s => s.players[0].x >= -38.8);
  crush.input('rider', 0);
  const crushed = until(crush, s => s.players[0].respawnTick > 0, 150);
  expect(crushed.players[0].x).toBeCloseTo(-43, 2);
  expect(crushed.events?.some(e => e.kind === 'hazard')).toBe(true);
});

it('preserves Codec v4 deltas, rejects malformed snapshots, predicts gates/decks, and interpolates 144 Hz ferry motion', async () => {
  const m = match(undefined, ferryFixture.id);
  m.add('keeper', -17.3, 1.8);
  m.add('rider', -2.35, 2.2);
  const encoder = new SnapshotEncoder(ferryFixture.worldBounds, 120);
  const decoder = new SnapshotDecoder(ferryFixture.worldBounds, 0, 4);
  const wire = (snapshot: EngineSnapshot) => {
    let next: EngineSnapshot | undefined;
    for (const packet of encoder.encode(snapshot)) next = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? next;
    expect(next).toBeDefined();
    encoder.acknowledge(snapshot.tick);
    return next!;
  };
  wire(m.advance(32));
  const carried = wire(m.advance(82));
  const state = carried.gameState as PlatformerState;
  expect(state.riders[1].support).toBe('ferry');
  expect(carried.players[1].x).toBeCloseTo(ferryX(ferryFixture.movingPlatforms[0], carried.tick, state.switches.sluice), 1);
  const successorSim = match(carried, ferryFixture.id);
  const orig = m.advance(32), resumed = successorSim.advance(32);
  expect(resumed.gameState).toEqual(orig.gameState);
  expect(resumed.players[1].x).toBeCloseTo(orig.players[1].x, 2);

  // Reject wrong module & missing rider snapshots before acking.
  const strictDecoder = new SnapshotDecoder(ferryFixture.worldBounds, 0, 4, 'platformer');
  for (const bad of [{ ...carried, gameId: 'arena-classic' }, { ...carried, gameState: { ...carried.gameState, riders: [] } }]) {
    const enc = new SnapshotEncoder(ferryFixture.worldBounds, 120);
    for (const packet of enc.encode(bad)) expect(strictDecoder.receive(Uint8Array.from(packet).buffer).ackTick).toBeUndefined();
  }

  // Opaque numeric field preservation across acknowledged deltas.
  const opaqueEnc = new SnapshotEncoder(ferryFixture.worldBounds, 120);
  const opaqueDec = new SnapshotDecoder(ferryFixture.worldBounds);
  for (const n of [3.987654, 3.987655]) {
    const snap = { ...m.advance(1), gameId: 'state-probe', gameState: { rows: [{ x: n, vx: n, aimDx: 0.123456 }] } };
    let dec: EngineSnapshot | undefined;
    for (const packet of opaqueEnc.encode(snap)) dec = opaqueDec.receive(Uint8Array.from(packet).buffer).snapshot ?? dec;
    expect(dec?.gameState).toEqual(snap.gameState);
    expect(opaqueEnc.acknowledge(snap.tick)).toBe(true);
  }

  // Gate & moving-deck client prediction + 144 Hz interpolation + remote ferry alignment.
  const gateMatch = match(undefined, ferryFixture.id);
  gateMatch.add('rider', -8.2, 2);
  const baseline = gateMatch.advance(14);
  const predictor = await createPlatformerPredictor({ levelId: ferryFixture.id });
  const pending = Array.from({ length: 6 }, (_, i) => ({
    sequence: i + 1, moveX: 1, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [],
  }));
  try {
    const predict = (s: EngineSnapshot) => predictor.predictLocalPlayer!(s.players[0], pending, 1 / 30, s);
    expect(predict(baseline).x).toBeLessThan(-7.9);
    gateMatch.add('keeper', -17.3, 1.8);
    expect(predict(gateMatch.advance(2)).x).toBeGreaterThan(-7.1);

    const f = match(undefined, ferryFixture.id);
    f.add('keeper', -17.3, 1.8);
    f.add('rider', -2.35, 2.2);
    const tickA = f.advance(105), tickB = f.advance(1);
    const interp = new LocalSnapshotInterpolator(platformer.tickRate, platformerFrameSampling);
    const stepMs = 1_000 / platformer.tickRate;
    interp.push(tickA, 1_000);
    interp.push(tickB, 1_000 + stepMs);
    const start = (tickB.gameState as PlatformerState).switches.sluice;
    const offsetA = tickA.players[1].x - ferryX(ferryFixture.movingPlatforms[0], tickA.tick, start);
    const sample = interp.sample(1_000 + stepMs + 2 * (1000 / 144))!;
    expect(sample.players[1].x - ferryX(ferryFixture.movingPlatforms[0], interp.visualTick()!, start)).toBeCloseTo(offsetA, 3);

    const smoother = new SnapshotSmoother(platformer.tickRate, 'keeper', platformerFrameSampling);
    try {
      let nowMs = 1_000;
      let snap = tickB;
      smoother.pushAuthoritative(snap, nowMs);
      for (let i = 0; i < 6; i++) {
        nowMs += stepMs;
        snap = f.advance(1);
        smoother.pushAuthoritative(snap, nowMs);
      }
      const mid = smoother.render(nowMs + stepMs * 0.4)!;
      const rt = smoother.remoteRenderTick()!;
      expect(rt).toBeLessThan(mid.tick);
      expect(alignRemoteRiderX(mid.players[1].x, (mid.gameState as PlatformerState).riders[1].support, ferryFixture, (mid.gameState as PlatformerState).switches, mid.tick, rt))
        .toBeCloseTo(snap.players[1].x, 2);
    } finally { smoother.destroy(); }
  } finally { predictor.destroy(); }
});

// ---------------------------------------------------------------------------
// 4. Crates, Multi-Switch Gates, Grapple, Host Handoff, Walkers, & Drones
// ---------------------------------------------------------------------------

it('tethers, carries, throws, pushes crates, enforces multi-switch pressure gates, expires timed switches, and respawns drowned crates', () => {
  // Tether aim -> latch -> overhead carry -> Codec parity -> throw -> push.
  const m = match(undefined, vaultFixture.id);
  m.add('rider', -38.5, 2.2);
  m.advance(6);
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1] });
  expect((m.advance(1).gameState as PlatformerState).riders[0].aimingTether).toBe(true);
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotReleases: [1] });
  expect((m.advance(1).gameState as PlatformerState).riders[0].tether?.kind).toBe('crate');
  const carried = until(m, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'crate-west', 20);
  expect((carried.gameState as PlatformerState).crates?.['crate-west']?.heldBy).toBe('rider');
  expect(match(carried, vaultFixture.id).sim.readSnapshot().gameState).toEqual(carried.gameState);

  m.input('rider', 0, false, 0, { aimDx: 0.92, aimDy: -0.38, slotPresses: [1], slotReleases: [1] });
  const thrown = m.advance(2);
  expect((thrown.gameState as PlatformerState).riders[0].heldCrate).toBeUndefined();
  expect((thrown.gameState as PlatformerState).crates?.['crate-west']?.vx).toBeGreaterThan(6);

  const push = match(undefined, vaultFixture.id);
  push.add('rider', -36.2, 2.2);
  push.advance(4);
  const xBefore = (push.sim.readSnapshot().gameState as PlatformerState).crates!['crate-west'].x;
  push.input('rider', 1);
  expect((push.advance(18).gameState as PlatformerState).crates!['crate-west'].x).toBeGreaterThan(xBefore + 0.5);

  // Multi-switch pressure gate requires BOTH plates.
  const g = match(undefined, vaultFixture.id);
  g.add('rider', -12.5, 2.2);
  g.advance(4);
  const base = g.sim.readSnapshot();
  const baseState = base.gameState as PlatformerState;
  const oneWeighted = match({
    ...base,
    gameState: { ...baseState, crates: { ...baseState.crates!, 'crate-west': { x: -20, y: 2.5, vx: 0, vy: 0 } } },
  }, vaultFixture.id);
  oneWeighted.advance(4);
  oneWeighted.input('rider', 1);
  oneWeighted.advance(40);
  expect(oneWeighted.sim.readSnapshot().players[0].x).toBeLessThan(-9.7);

  const bothWeighted = match({
    ...base,
    gameState: {
      ...baseState,
      crates: {
        ...baseState.crates!,
        'crate-west': { x: -20, y: 2.5, vx: 0, vy: 0 },
        'crate-shelf': { x: -15, y: 2.5, vx: 0, vy: 0 },
      },
    },
  }, vaultFixture.id);
  bothWeighted.advance(4);
  bothWeighted.input('rider', 1);
  expect(until(bothWeighted, s => s.players[0].x > -8.5, 40).players[0].x).toBeGreaterThan(-8.5);

  // Timed switch expires after durationTicks; drowned crate respawns at spawn.
  const t = match(undefined, vaultFixture.id);
  t.add('rider', 19.5, -1.0);
  t.advance(3);
  expect((t.sim.readSnapshot().gameState as PlatformerState).switches['surge-switch']).toBeDefined();
  t.input('rider', -1);
  t.advance(30);
  t.input('rider', 0);
  expect((t.advance(215).gameState as PlatformerState).switches['surge-switch']).toBeUndefined();

  const drowned = match({
    ...base,
    gameState: { ...baseState, crates: { ...baseState.crates!, 'crate-chasm': { x: 0, y: 7.1, vx: 0, vy: 2 } } },
  }, vaultFixture.id);
  const crate = (drowned.advance(3).gameState as PlatformerState).crates!['crate-chasm'];
  expect(crate.x).toBeCloseTo(11, 1);
  expect(crate.y).toBeCloseTo(2.5, 1);
});

it('drops only the departing carrier object when a successor restores the room', () => {
  const m = match(undefined, vaultFixture.id);
  m.add('host', -38.5, 2.2);
  m.add('guest', 8.5, 2.2);
  m.advance(6);
  m.input('host', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  m.input('guest', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  const bothHeld = until(
    m,
    s => (s.gameState as PlatformerState).riders[0].heldCrate === 'crate-west'
      && (s.gameState as PlatformerState).riders[1].heldCrate === 'crate-chasm',
    20,
  );
  const droppedCrate = (bothHeld.gameState as PlatformerState).crates!['crate-west'];
  const { snapshot: promoted } = promotionRoster(bothHeld, 'guest', 'guest', 'host');
  const restored = match({
    ...promoted,
    gameState: {
      ...(bothHeld.gameState as PlatformerState),
      riders: (bothHeld.gameState as PlatformerState).riders.filter(r => r.playerId !== 'host'),
    },
  }, vaultFixture.id);
  const after = restored.advance(10);
  const st = after.gameState as PlatformerState;
  expect(st.crates!['crate-west'].heldBy).toBeUndefined();
  expect(st.crates!['crate-west'].x).toBeCloseTo(droppedCrate.x, 1);
  expect(st.crates!['crate-west'].y).toBeGreaterThan(droppedCrate.y + 0.5);
  expect(st.crates!['crate-chasm'].heldBy).toBe('guest');
});

it('runs walkers, hover drones, stomp/tether/plate interactions, and safe crate-on-NPC impacts', () => {
  // Walker patrol safety + stomp stun + tether-grab + pressure-plate weighting.
  const soak = match(undefined, vaultFixture.id);
  soak.add('observer', -44, 2.2);
  for (let i = 0; i < 120; i++) {
    const beetle = (soak.advance(1).gameState as PlatformerState).npcs!['courtyard-beetle'];
    expect(beetle.x).toBeGreaterThan(-34);
    expect(beetle.x).toBeLessThan(-24);
  }

  const stomp = match(undefined, vaultFixture.id);
  stomp.add('rider', -29, 0.9);
  const stomped = until(stomp, s => ((s.gameState as PlatformerState).npcs!['courtyard-beetle'].stunUntil ?? 0) > s.tick, 30);
  expect(stomped.players[0].respawnTick).toBe(0);
  const b = (stomped.gameState as PlatformerState).npcs!['courtyard-beetle'];
  const len = Math.hypot(b.x - stomped.players[0].x, b.y - (stomped.players[0].y - 0.15)) || 1;
  stomp.input('rider', 0, false, 0, {
    aimDx: (b.x - stomped.players[0].x) / len,
    aimDy: (b.y - (stomped.players[0].y - 0.15)) / len,
    slotPresses: [1],
    slotReleases: [1],
  });
  const carried = until(stomp, s => (s.gameState as PlatformerState).riders[0].heldNpc === 'courtyard-beetle', 20);
  expect((carried.gameState as PlatformerState).npcs!['courtyard-beetle'].heldBy).toBe('rider');

  const weighted = match({
    ...carried,
    gameState: {
      ...(carried.gameState as PlatformerState),
      riders: [{ ...(carried.gameState as PlatformerState).riders[0], heldNpc: undefined }],
      npcs: {
        ...(carried.gameState as PlatformerState).npcs!,
        'courtyard-beetle': { x: -20, y: 2.5, vx: 0, vy: 0, facing: 1, stunUntil: carried.tick + 120 },
      },
    },
  }, vaultFixture.id);
  expect((weighted.advance(3).gameState as PlatformerState).switches['west-plate']).toBeDefined();

  // Hover drone fires lead-aimed bolts and can be tether-yanked out of the air.
  const d = match(undefined, vaultFixture.id);
  d.add('rider', 30, 2.2);
  const fired = until(d, s => ((s.gameState as PlatformerState).bolts?.length ?? 0) > 0, 45);
  expect(Math.hypot((fired.gameState as PlatformerState).bolts![0].vx, (fired.gameState as PlatformerState).bolts![0].vy)).toBeGreaterThan(8);

  const yank = match(undefined, vaultFixture.id);
  yank.add('rider', 29.5, 1.6);
  const settled = yank.advance(3);
  const drone = (settled.gameState as PlatformerState).npcs!['spire-sentinel'];
  const dLen = Math.hypot(drone.x - settled.players[0].x, drone.y - (settled.players[0].y - 0.15)) || 1;
  yank.input('rider', 0, false, 0, {
    aimDx: (drone.x - settled.players[0].x) / dLen,
    aimDy: (drone.y - (settled.players[0].y - 0.15)) / dLen,
    slotPresses: [1],
    slotReleases: [1],
  });
  const grabbed = until(yank, s => (s.gameState as PlatformerState).riders[0].heldNpc === 'spire-sentinel', 20);
  expect(((grabbed.gameState as PlatformerState).npcs!['spire-sentinel'].stunUntil ?? 0)).toBeGreaterThan(grabbed.tick);

  // Crate impact on walker & drone stuns cleanly without rocketing out of bounds.
  const impact = match(undefined, vaultFixture.id);
  impact.add('host', -33, 2.2);
  const beforeDrop = impact.advance(6);
  const bState = beforeDrop.gameState as PlatformerState;
  const npc = bState.npcs!['courtyard-beetle'];
  const dropMatch = match({
    ...beforeDrop,
    gameState: {
      ...bState,
      crates: { ...bState.crates!, 'crate-west': { x: npc.x, y: npc.y - 0.88, vx: -5.0, vy: 2.2 } },
    },
  }, vaultFixture.id);
  let stunned = false;
  for (let i = 0; i < 80; i++) {
    const snap = dropMatch.advance(1);
    const st = snap.gameState as PlatformerState;
    const c = st.crates!['crate-west'];
    const n = st.npcs!['courtyard-beetle'];
    if ((n.stunUntil ?? 0) > snap.tick) stunned = true;
    expect(Math.abs(c.x)).toBeLessThanOrEqual(vaultFixture.worldBounds.width / 2);
    expect(Math.abs(n.x)).toBeLessThanOrEqual(vaultFixture.worldBounds.width / 2);
    expect(platformer.isSnapshotState!(snap)).toBe(true);
  }
  expect(stunned).toBe(true);
});

// ---------------------------------------------------------------------------
// 5. Climber AI (multi-tier A*, descent, crate-hop, wall-glue, cooldown)
// ---------------------------------------------------------------------------

it('climbs across cave tiers to riders above/west/below, hops over crates instead of bulldozing them, and backs off behind closed gates', () => {
  // 1. Multi-tier pursuit: directly above (-22), west (-28), and 3-tier climb from floor (-16, 5.5 -> -16, -2.31).
  for (const [label, stalkerStart, riderPos, budget] of [
    ['direct-above', undefined, { x: -22, y: -2.31 }, 240],
    ['west-gallery', undefined, { x: -28, y: -2.31 }, 280],
    ['floor-three-tier', { x: -16, y: 5.5 }, { x: -16, y: -2.31 }, 240],
  ] as const) {
    const base = match(undefined, cavernFixture.id);
    base.add('rider', riderPos.x, riderPos.y);
    let run = base;
    if (stalkerStart) {
      const s0 = base.sim.readSnapshot();
      const st0 = s0.gameState as PlatformerState;
      run = match({
        ...s0,
        gameState: {
          ...st0,
          npcs: { ...st0.npcs!, 'cavern-stalker': { ...st0.npcs!['cavern-stalker'], x: stalkerStart.x, y: stalkerStart.y } },
        },
      }, cavernFixture.id);
    }
    expect(until(run, s => s.players[0].respawnTick > 0, budget).players[0].respawnTick, label).toBeGreaterThan(0);
  }

  // 2. Shelf overhang descent (stuck_npc.beat regression): drops cleanly to chase floor rider or returns home.
  const descBase = match(undefined, cavernFixture.id);
  descBase.add('rider', -20, 5.29);
  const d0 = descBase.sim.readSnapshot();
  const d0State = d0.gameState as PlatformerState;
  const descRun = match({
    ...d0,
    gameState: { ...d0State, npcs: { ...d0State.npcs!, 'cavern-stalker': { x: -13.54, y: 0.11, vx: -3.3, vy: 0, facing: -1 } } },
  }, cavernFixture.id);
  expect(until(descRun, s => s.players[0].respawnTick > 0, 120).players[0].respawnTick).toBeGreaterThan(0);

  // 3. Climber hops cleanly over a crate in its path instead of pushing it off grotto-plate!
  const hopBase = match(undefined, cavernFixture.id);
  hopBase.add('rider', 23.0, 5.29);
  const h0 = hopBase.sim.readSnapshot();
  const h0State = h0.gameState as PlatformerState;
  const hopRun = match({
    ...h0,
    gameState: {
      ...h0State,
      crates: { ...h0State.crates!, 'east-crate': { x: 20.0, y: 5.5, vx: 0, vy: 0 } },
      npcs: { ...h0State.npcs!, 'cavern-stalker': { x: 16.5, y: 5.5, vx: 3.3, vy: 0, facing: 1 } },
    },
  }, cavernFixture.id);
  let hoppedOverCrate = false;
  let caughtRider = false;
  for (let i = 0; i < 120; i++) {
    const snap = hopRun.advance(1);
    const st = snap.gameState as PlatformerState;
    const stalker = st.npcs!['cavern-stalker'];
    const crate = st.crates!['east-crate'];
    if (stalker.y < 4.7 && Math.abs(stalker.x - crate.x) < 1.8) hoppedOverCrate = true;
    if (snap.players[0].respawnTick > 0) { caughtRider = true; break; }
  }
  expect(hoppedOverCrate).toBe(true);
  expect(caughtRider).toBe(true);
  // Crate remains planted right on grotto-plate (not bulldozed away!).
  const finalCrate = (hopRun.sim.readSnapshot().gameState as PlatformerState).crates!['east-crate'];
  expect(Math.abs(finalCrate.x - 20.0)).toBeLessThan(0.8);

  // 4. Right-side bounce-pad centering + failed-search cooldown behind closed gate + immediate door-open wake.
  const padBase = match(undefined, cavernFixture.id);
  padBase.add('rider', 37.0, 0.79);
  const p0 = padBase.advance(2);
  const p0State = p0.gameState as PlatformerState;
  const padRun = match({
    ...p0,
    gameState: { ...p0State, npcs: { ...p0State.npcs!, 'sanctum-stalker': { x: 34.5, y: 5.61, vx: 0, vy: 0, facing: -1 } } },
  }, cavernFixture.id);
  expect(until(padRun, s => {
    const n = (s.gameState as PlatformerState).npcs!['sanctum-stalker'];
    return n.y < 1.5 && n.x > 31.0;
  }, 150)).toBeDefined();

  const world = new RAPIER.World({ x: 0, y: 0 });
  cleanup.push(() => world.free());
  const spec = cavernFixture.npcs!.find(n => n.id === 'sanctum-stalker')!;
  const actor = new NpcActor({ rapier: RAPIER, world }, spec, { x: 32.0, y: 1.09, vx: 0, vy: 0, facing: -1 });
  const rider = [{ id: 'r', x: 24.0, y: 5.29, vx: 0, vy: 0 }];
  for (let tick = 1; tick <= 60; tick++) {
    actor.step(tick, 1 / 30, cavernFixture, {}, rider, [], false, () => false, () => {});
  }
  expect(actor.navSearchCount).toBeGreaterThanOrEqual(2);
  expect(actor.navSearchCount).toBeLessThanOrEqual(4);
  const beforeOpen = actor.navSearchCount;
  actor.step(61, 1 / 30, cavernFixture, { 'grotto-plate': 61 }, rider, [], false, () => false, () => {});
  expect(actor.navSearchCount).toBe(beforeOpen + 1);
});

// ---------------------------------------------------------------------------
// 6. Boss Encounter & Powder Barrels / Breakables
// ---------------------------------------------------------------------------

it('runs the 3-phase Gatekeeper boss fight with intro, volley/slam/charge, crate & crown damage, codec parity, and victory gate', () => {
  const m = match(undefined, bossFixture.id);
  m.add('rider', -22, 5.2);
  expect((m.advance(8).gameState as PlatformerState).boss?.state).toBe('dormant');

  m.input('rider', 1);
  const intro = until(m, s => (s.gameState as PlatformerState).boss?.state === 'intro', 50);
  expect(intro.events?.some(e => e.kind === 'bossIntro')).toBe(true);

  const introState = intro.gameState as PlatformerState;
  const safe = match({
    ...intro,
    players: [{ ...intro.players[0], x: -11.5, y: 1.15, vx: 0, vy: 0 }],
    gameState: { ...introState, riders: [{ ...introState.riders[0], move: 0 }] },
  }, bossFixture.id);
  const volley = until(safe, s => (s.gameState as PlatformerState).boss?.state === 'volley' && ((s.gameState as PlatformerState).bolts?.length ?? 0) >= 2, 120);
  expect((volley.gameState as PlatformerState).bolts!.length).toBeGreaterThanOrEqual(2);
  const vuln = until(safe, s => (s.gameState as PlatformerState).boss?.state === 'vulnerable', 180);

  // Stomp vulnerable crown -> damage + bounce + Codec v4 parity.
  const vBoss = (vuln.gameState as PlatformerState).boss!;
  const stomp = match({
    ...vuln,
    players: [{ ...vuln.players[0], x: vBoss.x, y: vBoss.y - 2.1, vx: 0, vy: 3.5 }],
  }, bossFixture.id);
  const hit = until(stomp, s => ((s.gameState as PlatformerState).boss?.hp ?? 6) === 5, 20);
  expect(hit.players[0].vy).toBeLessThan(-5);
  expect(match(hit, bossFixture.id).sim.readSnapshot().gameState).toEqual(hit.gameState);

  // Thrown crate hitting boss deals 1 HP and finishes boss when at 1 HP, opening victory gate.
  const finishBase = match({
    ...hit,
    players: [{ ...hit.players[0], x: -11.5, y: 1.15, vx: 0, vy: 0 }],
    gameState: {
      ...(hit.gameState as PlatformerState),
      boss: { ...(hit.gameState as PlatformerState).boss!, hp: 1, state: 'patrol', invulnUntil: undefined },
      crates: { ...(hit.gameState as PlatformerState).crates!, 'boss-crate': { x: vBoss.x - 1.5, y: vBoss.y, vx: 8.5, vy: 0 } },
    },
  }, bossFixture.id);
  const defeated = until(finishBase, s => (s.gameState as PlatformerState).boss?.state === 'defeated', 30);
  expect((defeated.gameState as PlatformerState).switches['gatekeeper-warden']).toBeDefined();
});

it('detonates powder barrels to shatter breakables, refills on timer & trigger, lets riders/NPCs pass spent pads, and keeps resting crates 0-delta', async () => {
  // 1. Throw intro-barrel into breach-wall -> explodes, breaks wall, starts timer refill.
  const m = match(undefined, powderFixture.id);
  m.add('rider', -24, 5.2);
  m.advance(6);
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  until(m, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'intro-barrel', 20);
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: -0.15, slotPresses: [1], slotReleases: [1] });
  const blasted = until(m, s => (s.gameState as PlatformerState).broken?.['breach-wall'] !== undefined, 45);
  expect(blasted.events?.some(e => e.kind === 'barrelBlast')).toBe(true);
  expect((blasted.gameState as PlatformerState).crates!['intro-barrel'].respawnAt).toBeGreaterThan(blasted.tick);

  // Predictor respects broken wall on tick 1.
  const predictor = await createPlatformerPredictor({ levelId: powderFixture.id });
  const walkPending = Array.from({ length: 15 }, (_, i) => ({
    sequence: blasted.players[0].lastInputSequence + i + 1, moveX: 1, moveY: 0, aimDx: 1, aimDy: 0,
    sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [],
  }));
  try {
    const atWall = { ...blasted.players[0], x: -19.2, y: 5.29, vx: 0, vy: 0 };
    // Intact breach-wall left face is at -18.6 (blocking capsule at -18.9); shattered wall lets predictor walk cleanly into/past it.
    expect(predictor.predictLocalPlayer!(atWall, walkPending, 1 / 30, blasted).x).toBeGreaterThan(-18.5);
  } finally { predictor.destroy(); }

  // Rider walks straight through spent barrel pad without snagging.
  m.input('rider', 1);
  expect(until(m, s => s.players[0].x > -20.5, 45).players[0].x).toBeGreaterThan(-20.5);

  // Timer refill restores intro-barrel.
  const refilled = until(m, s => (s.gameState as PlatformerState).crates!['intro-barrel'].respawnAt === undefined, 120);
  expect((refilled.gameState as PlatformerState).crates!['intro-barrel'].x).toBeCloseTo(-22, 1);

  // 2. Trigger-refilled chute-barrel (respawnWhen: dispenser-lever) refills when lever is toggled.
  const t = match(undefined, powderFixture.id);
  t.add('rider', -4, 5.2);
  t.advance(6);
  t.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  until(t, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'chute-barrel', 20);
  t.input('rider', 0, false, 0, { aimDx: 1, aimDy: -0.1, slotPresses: [1], slotReleases: [1] });
  const spent = until(t, s => (s.gameState as PlatformerState).crates!['chute-barrel'].respawnAt !== undefined, 45);
  expect((spent.gameState as PlatformerState).broken?.['vault-wall']).toBeDefined();
  t.input('rider', -1);
  const rearmed = until(t, s => (s.gameState as PlatformerState).crates!['chute-barrel'].respawnAt === undefined, 50);
  expect((rearmed.gameState as PlatformerState).crates!['chute-barrel'].x).toBeCloseTo(-2, 1);

  // 3. Resting crates produce 0-delta across consecutive ticks.
  const rest = match(undefined, powderFixture.id);
  rest.add('rider', -28, 5.2);
  rest.advance(25);
  const sA = (rest.advance(1).gameState as PlatformerState).crates!['intro-barrel'];
  const sB = (rest.advance(1).gameState as PlatformerState).crates!['intro-barrel'];
  expect(sB).toEqual(sA);

  // 4. Walker chasing a rider across exit-pad turns back instead of wedging into the pad lip,
  // and a walker dropped directly onto exit-pad hops cleanly off it back toward solid floor.
  const padChaseBase = match(undefined, powderFixture.id);
  padChaseBase.add('rider', 19.6, 5.29);
  const pc0 = padChaseBase.sim.readSnapshot();
  const pc0State = pc0.gameState as PlatformerState;
  const padChase = match({
    ...pc0,
    gameState: {
      ...pc0State,
      npcs: { ...pc0State.npcs!, 'patrol-beetle': { x: 16.0, y: 5.61, vx: 2.6, vy: 0, facing: 1 } },
    },
  }, powderFixture.id);
  const backedOff = padChase.advance(25);
  const beetleAfterLip = (backedOff.gameState as PlatformerState).npcs!['patrol-beetle'];
  expect(beetleAfterLip.x).toBeLessThan(15.6);

  const onPad = match({
    ...pc0,
    gameState: {
      ...pc0State,
      npcs: { ...pc0State.npcs!, 'patrol-beetle': { x: 18.0, y: 5.4, vx: 0, vy: 0, facing: 1 } },
    },
  }, powderFixture.id);
  const escaped = until(onPad, s => Math.abs((s.gameState as PlatformerState).npcs!['patrol-beetle'].x - 18.0) > 1.8, 60);
  expect(Math.abs((escaped.gameState as PlatformerState).npcs!['patrol-beetle'].x - 18.0)).toBeGreaterThan(1.8);

  // 5. Walker thrown onto the far side of exit-pad re-anchors patrol there when stun ends instead of wedging against the pad.
  const farSide = match({
    ...pc0,
    players: [{ ...pc0.players[0], x: -28, y: 5.29 }],
    gameState: {
      ...pc0State,
      npcs: { ...pc0State.npcs!, 'patrol-beetle': { x: 23.0, y: 5.61, vx: 0, vy: 0, facing: -1, stunUntil: pc0.tick + 2 } },
    },
  }, powderFixture.id);
  let minFarX = Infinity;
  let maxFarX = -Infinity;
  for (let i = 0; i < 120; i++) {
    const n = (farSide.advance(1).gameState as PlatformerState).npcs!['patrol-beetle'];
    minFarX = Math.min(minFarX, n.x);
    maxFarX = Math.max(maxFarX, n.x);
  }
  // Patrols cleanly on the far side of exit-pad (x > 19.3) with real range instead of freezing against the pad lip.
  expect(minFarX).toBeGreaterThan(19.3);
  expect(maxFarX - minFarX).toBeGreaterThan(2.5);

  // 6. Idle climber outside patrol rim returns cleanly inside patrol range with hysteresis (no 10 cm boundary oscillation).
  const oscBase = match(undefined, cavernFixture.id);
  oscBase.add('rider', 40, 5.29);
  const o0 = oscBase.sim.readSnapshot();
  const o0State = o0.gameState as PlatformerState;
  // cavern-stalker home is (-22, 1.75) with patrolRadius 4.5 -> place just past the old rim at x = -28.05.
  const oscRun = match({
    ...o0,
    gameState: {
      ...o0State,
      npcs: { ...o0State.npcs!, 'cavern-stalker': { x: -28.05, y: 1.81, vx: -3.3, vy: 0, facing: -1 } },
    },
  }, cavernFixture.id);
  let flips = 0;
  let lastFacing = -1;
  for (let i = 0; i < 90; i++) {
    const n = (oscRun.advance(1).gameState as PlatformerState).npcs!['cavern-stalker'];
    if (n.facing !== lastFacing) {
      flips++;
      lastFacing = n.facing;
    }
  }
  expect(flips).toBeLessThanOrEqual(2);
  expect((oscRun.sim.readSnapshot().gameState as PlatformerState).npcs!['cavern-stalker'].x).toBeGreaterThan(-26.5);
});

it('fires GW2-style non-blocking boss and Tiled encounter speech bubbles with Codec v4, checkpoint, and replay parity', () => {
  // 1. Boss intro & phase banter run while player retains full movement control.
  const m = match(undefined, bossFixture.id);
  m.add('rider', bossFixture.boss!.triggerX + 0.5, 5.29);
  const introSnap = until(m, s => (s.gameState as PlatformerState).encounters?.['gatekeeper-intro'] !== undefined, 15);
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: bossFixture.id } };
  const client = createGameClientModule(setup);

  // Immediately shows Gatekeeper's opening bark anchored above the boss crown.
  const introBubbles = client.speechBubblesForSnapshot!(introSnap, { localPlayerId: 'rider' });
  expect(introBubbles.some(b => b.tone === 'boss' && b.text.includes('unweighed'))).toBe(true);
  const bossAnchor = client.resolveActorAnchor!('boss', introSnap, { localPlayerId: 'rider' });
  expect(bossAnchor).toBeDefined();
  expect(bossAnchor!.y).toBeLessThan((introSnap.gameState as PlatformerState).boss!.y);

  // Player can move freely during the encounter (zero control lock).
  const startX = introSnap.players[0].x;
  m.input('rider', 1);
  const moved = m.advance(10);
  expect(moved.players[0].x).toBeGreaterThan(startX + 1.0);
  m.input('rider', 0);

  // Record a short replay across both beats (Boss at t=0, Rider reply at t=66) and verify scrubbing.
  const recorder = new ReplayRecorder({ version: 1, setup, source: 'host', recordedAt: 0 });
  recorder.record(introSnap);
  const replySnap = m.advance(64);
  recorder.record(replySnap);
  const replyBubbles = client.speechBubblesForSnapshot!(replySnap, { localPlayerId: 'rider' });
  expect(replyBubbles.some(b => b.speakerId === 'rider' && b.text.includes('crates'))).toBe(true);

  const clip = parseReplay(serializeReplay(recorder.clip()!).buffer);
  const replay = new ReplayPlayer(clip);
  replay.seek(0);
  const scrubbedStart = replay.frame(0).snapshot;
  expect(client.speechBubblesForSnapshot!(scrubbedStart, {})[0]?.tone).toBe('boss');

  // Codec v4 encode/decode + checkpoint restore preserves encounters verbatim without re-firing.
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(replySnap)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, bossFixture.id);
  expect((restored.sim.readSnapshot().gameState as PlatformerState).encounters).toEqual(
    (replySnap.gameState as PlatformerState).encounters,
  );
  const originalStart = (replySnap.gameState as PlatformerState).encounters!['gatekeeper-intro'];
  expect((restored.advance(5).gameState as PlatformerState).encounters!['gatekeeper-intro']).toBe(originalStart);

  // 2. Tiled inline EncounterTriggerSpec with `requires` switch gating fires once when requirement is met.
  const triggerLevelId = '__test_encounter_zone';
  const triggerFixture = {
    ...bossFixture,
    id: triggerLevelId,
    boss: undefined,
    doors: [],
    crates: [],
    exit: { ...bossFixture.exit, requires: undefined },
    switches: [{ id: 'talk-lever', mode: 'latch' as const, x: -12, y: 5.45, width: 1.4, height: 1.2 }],
    encounters: [
      {
        id: 'dock-note',
        encounterId: 'dock-note',
        x: -6,
        y: 5.0,
        width: 3,
        height: 2.5,
        speakerName: 'Harbourmaster',
        text: 'Ferry gate is unlocked!',
        tone: 'npc' as const,
        durationTicks: 80,
        requires: 'talk-lever',
      },
    ],
  };
  cleanup.push(registerPlatformerLevel(triggerFixture));
  const z = match(undefined, triggerLevelId);
  z.add('rider', -6, 5.29);
  // Standing in trigger before talk-lever is active -> must NOT fire yet.
  expect((z.advance(5).gameState as PlatformerState).encounters).toBeUndefined();
  // Activate talk-lever via snapshot state -> trigger fires immediately on next step!
  const beforeSwitch = z.sim.readSnapshot();
  const zOpen = match({
    ...beforeSwitch,
    gameState: { ...(beforeSwitch.gameState as PlatformerState), switches: { 'talk-lever': beforeSwitch.tick } },
  }, triggerLevelId);
  const fired = zOpen.advance(2);
  expect((fired.gameState as PlatformerState).encounters?.['dock-note']).toBeDefined();
  const zoneClient = createGameClientModule({ gameId: platformer.id, version: platformer.version, config: { levelId: triggerLevelId } });
  const zoneBubbles = zoneClient.speechBubblesForSnapshot!(fired, { localPlayerId: 'rider' });
  expect(zoneBubbles).toHaveLength(1);
  expect(zoneBubbles[0]).toMatchObject({ speakerName: 'Harbourmaster', text: 'Ferry gate is unlocked!', tone: 'npc', logToChat: true });
});
