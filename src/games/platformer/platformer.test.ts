import { platformerFrameSampling } from './frameSampling';
import RAPIER from '@dimforge/rapier2d-compat';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { initializeRapier } from '../../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../../engine/rapierEvents';
import { createSeededRng } from '../../engine/prng';
import type { EngineSnapshot } from '../../engine/protocol';
import { SnapshotEncoder, SnapshotDecoder } from '../../net/snapshotCodec';
import { SnapshotSmoother } from '../../net/snapshotSmoothing';
import { applyTapMove, createTapMoveState, setTapMoveTarget } from '../../input/tapMove';
import { promotionRoster } from '../../net/promotionRoster';
import { LocalSnapshotInterpolator } from '../../render/frameInterpolation';
import { createGameClientModule, listGameDescriptors, resolveSetupWorldBounds } from '../registry';
import { levelById, startingLevels } from './levels';
import { platformer } from './descriptor';
import { parseReplay, ReplayRecorder, serializeReplay } from '../../replay/archive';
import { ReplayPlayer } from '../../replay/player';
import { platformerModule, singleCrossingModule } from '.';
import { ferryX, validatePlatformerLevel } from './levelSchema';
import type { PlatformerState } from './state';
import { createPlatformerPredictor } from './predictor';
import { alignRemoteRiderX, wayfindingPostTopY } from './render';
import { NpcActor } from './npcs';

const floodgate = levelById('floodgate');
const bellows = levelById('bellows');
const pressworks = levelById('pressworks');
const vault = levelById('vault');
const caverns = levelById('caverns');
const gatekeeper = levelById('gatekeeper');
const powderworks = levelById('powderworks');

const cleanup: (() => void)[] = [];
beforeAll(initializeRapier);
afterEach(() => { for (const free of cleanup.splice(0)) free(); });

function match(restored?: EngineSnapshot, levelId = 'floodgate', game = platformerModule) {
  const world = new RAPIER.World({ x: 0, y: 0 });
  const queue = new RAPIER.EventQueue(true);
  cleanup.push(() => { queue.free(); world.free(); });
  world.timestep = 1 / platformer.tickRate;
  const config = game.validateConfig({ levelId });
  const ctx = { rapier: RAPIER, world, rng: createSeededRng(1), config, tickRate: platformer.tickRate,
    colliders: new ColliderMetadataRegistry(), notice() {} };
  const setup = { gameId: game.id, version: game.version, config };
  const sim = restored ? game.restoreCheckpoint(ctx, { version: 1, tick: restored.tick, setup, snapshot: restored }) : game.init(ctx);
  let seq = Math.max(0, ...restored?.players.map(p => p.lastInputSequence) ?? []);
  const bodyCount = () => ({ bodies: world.bodies.len(), colliders: world.colliders.len(), joints: world.impulseJoints.len() });
  return { sim, bodyCount, add(id: string, x: number, y: number) {
    sim.addPlayer({ playerId: id, peerId: id, displayName: id, local: true, hue: 23, spawnPoint: { x, y } });
  }, input(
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
  }, advance(n: number) {
    for (let i = 0; i < n; i++) { sim.beforePhysics?.(); world.step(queue); sim.step(drainRapierEvents(world, queue)); }
    return sim.readSnapshot();
  } };
}


function until(m: ReturnType<typeof match>, condition: (s: EngineSnapshot) => boolean, budget = 700) {
  let s = m.sim.readSnapshot();
  for (let n = 0; n < budget && !condition(s); n++) s = m.advance(1);
  expect(condition(s), JSON.stringify({ tick: s.tick, players: s.players.map(p => [p.x, p.y]), state: s.gameState })).toBe(true);
  return s;
}

function playTap(m: ReturnType<typeof match>, target: { x: number; y: number }, ticks: number) {
  const frame = m.sim.readSnapshot();
  const client = createGameClientModule({ gameId: platformer.id, version: platformer.version, config: { levelId: frame.gameState!.levelId } });
  const controls = createTapMoveState();
  const rider = frame.players[0];
  const route = client.planNavPath!(rider, target, frame);
  setTapMoveTarget(controls, target, rider, route ?? []);
  const frames = [];
  let jumps = 0;
  for (let i = 0; i < ticks; i++) {
    const input = applyTapMove(controls, {
      sequence: rider.lastInputSequence + i + 1, moveX: 0, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0,
      castSlots: [], slotPresses: [], slotReleases: [],
    }, m.sim.readSnapshot().players[0], { movementMode: 'platform' });
    if (input.slotPresses.includes(0)) jumps++;
    m.sim.submitInput(rider.playerId, input);
    frames.push(m.advance(1));
  }
  return { frames, jumps, route };
}

it.each([-1, 1])('runs up to a distant diagonal tap and jumps once near the target, direction %i', direction => {
  const m = match(undefined, bellows.id);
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

it('jumps promptly for a nearby diagonal tap and walks for a distant tap around head height', () => {
  const m = match();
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
});
it('lets a rider walk into the tapped Bellows drain and respawn', () => {
  const m = match(undefined, bellows.id);
  m.add('rider', 6, 2.2);
  m.advance(12);
  const { frames, jumps } = playTap(m, bellows.hazards[0], 70);
  expect(frames.some(s => s.players[0].respawnTick > 0)).toBe(true);
  expect(jumps).toBe(0);
});

it('supports mid-air sideways double-jump tap and refuses high taps behind a closed cavern gate', () => {
  // 1. Jump straight up, then tap diagonally up-right mid-air -> fires a clean sideways double-jump.
  const m = match(undefined, bellows.id);
  m.add('rider', -52, 1.9);
  const grounded = m.advance(20).players[0];
  playTap(m, { x: grounded.x, y: grounded.y - 2.0 }, 8);
  const midAir = m.sim.readSnapshot().players[0];
  expect(midAir.y).toBeLessThan(grounded.y - 0.5);
  const dbl = playTap(m, { x: midAir.x + 4, y: midAir.y - 1.6 }, 25);
  expect(dbl.jumps).toBe(1);
  expect(dbl.frames.some(s => s.players[0].x > midAir.x + 1.5 && s.players[0].y < midAir.y - 1.0)).toBe(true);

  // 2. Grounded high tap behind closed cavern-gate in Tidal Caverns -> stays put with 0 jumps.
  const c = match(undefined, caverns.id);
  c.add('rider', -10, 5.2);
  const before = c.advance(15).players[0];
  const blocked = playTap(c, { x: -1.5, y: 2.5 }, 30);
  expect(blocked.jumps).toBe(0);
  expect(Math.abs(blocked.frames.at(-1)!.players[0].x - before.x)).toBeLessThan(0.2);
});

it.each([
  ['far deck tap', { x: 8, y: 2.29 }],
  ['mid-air right tap', { x: 6.5, y: -0.3 }],
  ['mid-air up-right tap', { x: 6.5, y: -1.8 }],
] as const)('crosses the Sluice Vault chasm by tethering chasm-ring then %s', (_label, tapTarget) => {
  const m = match(undefined, vault.id);
  m.add('rider', -6.2, 2.2);
  m.advance(8);
  const start = m.sim.readSnapshot().players[0];
  const dx = 0 - start.x;
  const dy = -0.8 - (start.y - 0.15);
  const len = Math.hypot(dx, dy);
  m.input('rider', 0, false, 0, { aimDx: dx / len, aimDy: dy / len, slotPresses: [1], slotReleases: [1] });
  // Advance until the rider has zipped right near chasm-ring over the 12 m chasm.
  until(m, s => s.players[0].x > -1.2 && s.players[0].y < 0.2, 25);
  const { frames } = playTap(m, tapTarget, 65);
  const end = frames.at(-1)!.players[0];
  expect(frames.every(s => s.players[0].respawnTick === 0)).toBe(true);
  expect(end.x).toBeGreaterThanOrEqual(6.0);
  expect(end.y).toBeCloseTo(2.29, 1);
});

it('climbs onto Sluice Vault switch-shelf via tap-to-move from a crate underneath or with feather buff', () => {
  // 1. Standing on top of crate-chasm placed under switch-shelf -> tap surge-switch climbs onto switch-shelf.
  const base = match(undefined, vault.id);
  base.add('rider', 17.8, 1.33);
  const snap = base.sim.readSnapshot();
  const st = snap.gameState as PlatformerState;
  const fromCrate = match({
    ...snap,
    gameState: {
      ...st,
      crates: {
        ...st.crates!,
        'crate-chasm': { x: 17.8, y: 2.52, vx: 0, vy: 0 },
      },
    },
  }, vault.id);
  fromCrate.advance(6);
  const crateRun = playTap(fromCrate, { x: 19.5, y: -0.9 }, 70);
  expect(crateRun.frames.some(s => (s.gameState as PlatformerState).switches['surge-switch'] !== undefined)).toBe(true);

  // 2. With vault-feather active on center-deck floor -> tap surge-switch climbs onto switch-shelf.
  const withFeather = match(undefined, vault.id);
  withFeather.add('rider', 14, 0.5);
  withFeather.advance(4); // pick up vault-feather
  const fSnap = withFeather.sim.readSnapshot();
  const fState = fSnap.gameState as PlatformerState;
  expect((fState.riders[0].featherUntil ?? 0)).toBeGreaterThan(fSnap.tick);
  const floorRun = match({
    ...fSnap,
    players: [{ ...fSnap.players[0], x: 17.8, y: 2.29, vx: 0, vy: 0 }],
  }, vault.id);
  floorRun.advance(4);
  const featherClimb = playTap(floorRun, { x: 19.5, y: -0.9 }, 80);
  expect(featherClimb.frames.some(s => (s.gameState as PlatformerState).switches['surge-switch'] !== undefined)).toBe(true);
});

it('takes both riders through the gallery, over its spillway and through the timed presses to the final beacon', () => {
  const m = match(); m.add('keeper', -17.3, 1.8); m.add('rider', -2.35, 2.2);
  until(m, s => s.players[1].x >= 6.7);
  m.input('rider', 1);
  const gallery = until(m, s => s.gameState?.levelId === 'bellows');
  expect(gallery.players.map(p => p.x)).toEqual(bellows.spawns.map(p => p.x));
  expect(gallery.match.finished).toBe(false);
  expect(m.bodyCount()).toEqual(match(gallery).bodyCount());
  expect(gallery.players.every(p => p.respawnTick === gallery.tick)).toBe(true);
  const lifted = until(m, s => s.players[1].vy < -13);
  expect(lifted.players[1].x).toBeLessThan(-30);
  const vent = until(m, s => !!(s.gameState as PlatformerState).switches.vent);
  expect(vent.players[1].y).toBeCloseTo(-1.45, 1);
  const beforeGap = until(m, s => s.players[1].x >= 6.8);
  expect((beforeGap.gameState as PlatformerState).riders[1].checkpoint).toBe('spillway');
  m.input('rider', 1, true);
  until(m, s => s.gameState?.levelId === 'pressworks');
  const intoVault = until(m, s => s.gameState?.levelId === 'vault', 2000);
  expect(intoVault.match.finished).toBe(false);
  expect(intoVault.players.map(p => p.x)).toEqual(vault.spawns.map(p => p.x));
  // Floodgate Ferry is the default game in the lobby registry.
  expect(listGameDescriptors()[0].id).toBe(platformer.id);

  // Reaching vault-beacon with all Sluice Vault switches active advances into Stage 5 (Tidal Caverns).
  const vaultBase = match(undefined, vault.id);
  vaultBase.add('rider', 40.5, 0.2);
  const vSnap = vaultBase.sim.readSnapshot();
  const vState = vSnap.gameState as PlatformerState;
  const intoCavernsRun = match({
    ...vSnap,
    gameState: {
      ...vState,
      crates: {
        ...vState.crates!,
        'crate-west': { x: -20, y: 2.5, vx: 0, vy: 0 },
        'crate-shelf': { x: -15, y: 2.5, vx: 0, vy: 0 },
        'crate-chasm': { x: 19.5, y: -0.9, vx: 0, vy: 0 },
      },
    },
  }, vault.id);
  intoCavernsRun.input('rider', 1);
  const intoCaverns = until(intoCavernsRun, s => s.gameState?.levelId === caverns.id, 40);
  expect(intoCaverns.match.finished).toBe(false);
  expect(intoCaverns.players.map(p => p.x)).toEqual([caverns.spawns[0].x]);

  // Reaching cavern-beacon with grotto-plate weighted advances into Stage 6 (The Gatekeeper).
  const cavernsBase = match(undefined, caverns.id);
  cavernsBase.add('rider', 39.6, 0.8);
  const cSnap = cavernsBase.sim.readSnapshot();
  const cState = cSnap.gameState as PlatformerState;
  const intoBossRun = match({
    ...cSnap,
    gameState: {
      ...cState,
      crates: {
        ...cState.crates!,
        'east-crate': { x: 20, y: 5.5, vx: 0, vy: 0 },
      },
    },
  }, caverns.id);
  intoBossRun.input('rider', 1);
  const intoBoss = until(intoBossRun, s => s.gameState?.levelId === gatekeeper.id, 40);
  expect(intoBoss.match.finished).toBe(false);
  expect(intoBoss.players.map(p => p.x)).toEqual([gatekeeper.spawns[0].x]);

  // Reaching gatekeeper-beacon after defeating The Gatekeeper advances into Stage 7 (Powderworks).
  const bossBase = match(undefined, gatekeeper.id);
  bossBase.add('rider', 20.5, 5.2);
  const bSnap = bossBase.sim.readSnapshot();
  const bState = bSnap.gameState as PlatformerState;
  const intoPowderworksRun = match({
    ...bSnap,
    gameState: {
      ...bState,
      switches: { 'gatekeeper-warden': 1 },
      boss: { ...bState.boss!, hp: 0, state: 'defeated' },
    },
  }, gatekeeper.id);
  intoPowderworksRun.input('rider', 1);
  const intoPowderworks = until(intoPowderworksRun, s => s.gameState?.levelId === powderworks.id, 40);
  expect(intoPowderworks.match.finished).toBe(false);
  expect(intoPowderworks.players.map(p => p.x)).toEqual([powderworks.spawns[0].x]);

  // Reaching powder-beacon with foundry-switch active completes the 7-stage campaign.
  const powderBase = match(undefined, powderworks.id);
  powderBase.add('rider', 41.5, 0.8);
  const pSnap = powderBase.sim.readSnapshot();
  const pState = pSnap.gameState as PlatformerState;
  const finishRun = match({
    ...pSnap,
    gameState: {
      ...pState,
      switches: { 'foundry-switch': 1 },
    },
  }, powderworks.id);
  finishRun.input('rider', 1);
  const finished = until(finishRun, s => s.match.finished, 40);
  expect(finished.gameState?.levelId).toBe(powderworks.id);
});

it('replicates wide positions and restores a moving spring on its original cycle', () => {
  const m = match(undefined, pressworks.id);
  m.add('rider', -69, 2);
  const frame = m.advance(32);
  const setup = { gameId: platformer.id, version: platformer.version, config: platformer.createDefaultConfig() };
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, 'platformer');
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(frame)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  expect(decoded?.players[0].x).toBeCloseTo(-69, 2);
  const restored = match(decoded!);
  expect(restored.sim.readSnapshot().gameState).toEqual(frame.gameState);
  const at = (s: EngineSnapshot) => (s.gameState as PlatformerState).presses!['forge-press'];
  expect(Math.abs(at(frame).vy)).toBeGreaterThan(1);
  const actual = at(restored.advance(7)), expected = at(m.advance(7));
  expect(actual.y).toBeCloseTo(expected.y, 3);
  expect(actual.vy).toBeCloseTo(expected.vy, 3);
  for (const presses of [undefined, {}, { ...frame.gameState?.presses as object, 'forge-press': { y: 1e4, vy: 0 } }]) {
    expect(() => match({ ...frame, gameState: { ...frame.gameState, presses } })).toThrow(/Invalid platformer checkpoint/);
  }
  expect(createGameClientModule(setup).sceneForSnapshot?.(frame)?.worldBounds).toEqual(pressworks.worldBounds);
  expect(resolveSetupWorldBounds({ ...setup, version: 1 })).toEqual(floodgate.worldBounds);
});

it('samples a recorded Counterweight press between ticks and preserves the current stage on a backward seek', () => {
  const m = match(undefined, pressworks.id);
  m.add('rider', -69, 2);
  const a = m.advance(31), b = m.advance(4);
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: pressworks.id } };
  const recorder = new ReplayRecorder({ version: 1, setup, source: 'host', recordedAt: 0 });
  recorder.record(a);
  recorder.record(b);
  const next = match(undefined, bellows.id);
  next.add('rider', bellows.spawns[0].x, bellows.spawns[0].y);
  const c = next.advance(b.tick + 2);
  recorder.record(c);
  const player = new ReplayPlayer(parseReplay(serializeReplay(recorder.clip()!).buffer));
  const motion = (s: EngineSnapshot) => (s.gameState as PlatformerState).presses!['forge-press'];
  const frameAtTick = (tick: number) => {
    player.seek((tick - a.tick) * 1000 / platformer.tickRate);
    return player.frame(0);
  };
  expect(frameAtTick(c.tick).snapshot.gameState?.levelId).toBe(bellows.id);
  const boundary = frameAtTick(c.tick - 0.5);
  expect(boundary.snapshot.gameState?.levelId).toBe(pressworks.id);
  expect(boundary.visualTick).toBe(b.tick);
  expect(boundary.snapshot.players[0].x).toBeCloseTo(b.players[0].x, 2);
  const between = frameAtTick(a.tick + 1.5);
  expect(between.snapshot.tick).toBe(a.tick);
  expect(between.visualTick).toBeCloseTo(a.tick + 1.5);
  for (const field of ['y', 'vy'] as const) {
    expect(motion(between.snapshot)[field]).toBeCloseTo(motion(a)[field] + (motion(b)[field] - motion(a)[field]) * 0.375, 4);
  }
});

it('respawns a rider struck by a loaded spring press at the last checkpoint', () => {
  const m = match(undefined, pressworks.id);
  m.add('rider', -43, 2); m.advance(4); m.input('rider', 1);
  until(m, s => s.players[0].x >= -38.8);
  m.input('rider', 0);
  const crushed = until(m, s => s.players[0].respawnTick > 0, 150);
  expect(crushed.players[0].x).toBeCloseTo(-43, 2);
  expect(crushed.events?.some(e => e.kind === 'hazard')).toBe(true);
});

it('plays the original single-stage archive with its 42 m coordinate range and finish condition', () => {
  const m = match(undefined, 'floodgate', singleCrossingModule);
  m.add('keeper', -17.3, 1.8);
  m.add('rider', -2.35, 2.2);
  until(m, s => s.players[1].x >= 6.7);
  m.input('rider', 1);
  const end = until(m, s => s.match.finished);
  expect(end.gameState?.levelId).toBe('floodgate');
  const setup = { gameId: 'platformer', version: 1, config: { levelId: 'floodgate' } };
  const recorder = new ReplayRecorder({ version: 1, setup, source: 'host', recordedAt: 0 });
  recorder.record(end);
  const clip = parseReplay(serializeReplay(recorder.clip()!).buffer);
  const last = new ReplayPlayer(clip).frame(0).snapshot;
  expect(createGameClientModule(clip.metadata.setup!).version).toBe(1);
  expect(last.match.finished).toBe(true);
  expect(last.players[1].x).toBeCloseTo(end.players[1].x, 2);
});

it('validates entity references, rotated geometry and the whole ferry route', () => {
  for (const level of [floodgate, bellows, pressworks, vault, caverns, gatekeeper]) expect(() => validatePlatformerLevel(level)).not.toThrow();
  expect(() => validatePlatformerLevel({ ...pressworks, presses: [{ ...pressworks.presses[0], stroke: 40 }] })).toThrow();
  for (const changes of [{ doors: [{ ...floodgate.doors[0], opensWhen: 'absent' }] },
    { movingPlatforms: [{ ...floodgate.movingPlatforms[0], toX: 21 }] }, { hazards: [...floodgate.switches] }])
    expect(() => validatePlatformerLevel({ ...floodgate, ...changes })).toThrow();
  expect(() => platformer.validateConfig({ levelId: 'absent' })).toThrow();
});

it('climbs the switch ramp, latches the gate, jumps and lands', () => {
  const m = match(); m.add('a', -13, 2); m.advance(12); m.input('a', -1);
  const ramp = m.advance(20);
  expect(ramp.players[0].y).toBeLessThan(2);
  expect((ramp.gameState as PlatformerState).switches.sluice).toBeGreaterThan(0);
  m.input('a', 0, true);
  expect(m.advance(7).players[0].y).toBeLessThan(ramp.players[0].y - 1);
  expect(m.advance(21).events?.some(e => e.kind === 'land')).toBe(true);
});

it('blocks a closed door and respawns a fall at the last checkpoint', () => {
  const m = match(); m.add('rider', -9, 2); m.input('rider', 1);
  expect(m.advance(28).players[0].x).toBeLessThan(-7.8);
  m.add('keeper', -17.3, 1.8);
  m.advance(13); m.input('rider', 0);
  expect((m.sim.readSnapshot().gameState as PlatformerState).riders[0].checkpoint).toBe('dock');
  m.advance(150); m.input('rider', 1); m.advance(12); m.input('rider', 0);
  const saved = m.advance(40);
  expect(saved.players[0].respawnTick).toBeGreaterThan(0);
  expect(saved.players[0].x).toBeCloseTo(-5.3, 1);
});

it('restores a rider mid-crossing from an acknowledged v4 delta and continues in phase', () => {
  const m = match(); m.add('keeper', -17.3, 1.8); m.add('rider', -2.35, 2.2);
  const encoder = new SnapshotEncoder(floodgate.worldBounds, 120);
  const decoder = new SnapshotDecoder(floodgate.worldBounds, 0, 4);
  function wire(snapshot: EngineSnapshot) {
    let next: EngineSnapshot | undefined;
    for (const packet of encoder.encode(snapshot)) next = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? next;
    expect(next).toBeDefined(); encoder.acknowledge(snapshot.tick);
    return next!;
  }
  wire(m.advance(32));
  const carried = wire(m.advance(82));
  const state = carried.gameState as PlatformerState;
  expect(state.riders[1].support).toBe('ferry');
  expect(carried.players[1].x).toBeCloseTo(ferryX(floodgate.movingPlatforms[0], carried.tick, state.switches.sluice), 1);
  const successor = match(carried);
  const original = m.advance(32), resumed = successor.advance(32);
  expect(resumed.gameState).toEqual(original.gameState);
  expect(resumed.players[1].x).toBeCloseTo(original.players[1].x, 2);
});

it('preserves opaque numeric fields across both full snapshots and acknowledged deltas', () => {
  const encoder = new SnapshotEncoder(floodgate.worldBounds, 120);
  const decoder = new SnapshotDecoder(floodgate.worldBounds);
  const m = match();
  for (const n of [3.987654, 3.987655]) {
    const snapshot = { ...m.advance(1), gameId: 'state-probe', gameState: { rows: [{ x: n, vx: n, aimDx: 0.123456 }] } };
    let decoded: EngineSnapshot | undefined;
    for (const packet of encoder.encode(snapshot)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
    expect(decoded?.gameState).toEqual(snapshot.gameState);
    expect(encoder.acknowledge(snapshot.tick)).toBe(true);
  }
});

it('predicts unacknowledged movement against the gate using the active switch state', async () => {
  const m = match(); m.add('rider', -8.2, 2); const baseline = m.advance(14);
  const predictor = await createPlatformerPredictor(platformer.createDefaultConfig());
  const pending = Array.from({ length: 6 }, (_, i) => ({ sequence: i + 1, moveX: 1, moveY: 0,
    aimDx: 1, aimDy: 0, sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [] }));
  try {
    const predict = (s: EngineSnapshot) => predictor.predictLocalPlayer!(s.players[0], pending, 1 / 30, s);
    expect(predict(baseline).x).toBeLessThan(-7.9);
    m.add('keeper', -17.3, 1.8);
    expect(predict(m.advance(2)).x).toBeGreaterThan(-7.1);
  } finally { predictor.destroy(); }
});

it('rejects a wrong module and a platformer snapshot missing a rider before acknowledging it', () => {
  const m = match(); m.add('rider', -8, 2);
  const valid = m.advance(3);
  const decoder = new SnapshotDecoder(floodgate.worldBounds, 0, 4, 'platformer');
  for (const bad of [{ ...valid, gameId: 'arena-classic' },
    { ...valid, gameState: { ...valid.gameState, riders: [] } }]) {
    const encoder = new SnapshotEncoder(floodgate.worldBounds, 120);
    for (const packet of encoder.encode(bad)) expect(decoder.receive(Uint8Array.from(packet).buffer).ackTick).toBeUndefined();
  }
});

it('draws a predicted rider at their walking offset on the visible deck', async () => {
  const m = match(); m.add('keeper', -17.3, 1.8); m.add('rider', -2.35, 2.2);
  const s = m.advance(106), p = s.players[1];
  const predictor = await createPlatformerPredictor(platformer.createDefaultConfig());
  const input = { sequence: 1, moveX: 0, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [] };
  try {
    expect(predictor.predictLocalPlayer!(p, [input], 1 / 30, s).x).toBeCloseTo(p.x, 3);
    const walking = { ...input, sequence: 2, moveX: 1 };
    expect(predictor.predictLocalPlayer!(p, [input, walking], 1 / 30, s).x).toBeCloseTo(p.x + 6.4 / 30, 2);
  } finally { predictor.destroy(); }
});

it('aligns interpolated remote ferry riders to the drawn deck and clamps on join or packet loss', () => {
  const m = match();
  m.add('keeper', -17.3, 1.8);
  m.add('rider', -2.35, 2.2);
  // Advance until the ferry is actively crossing east with rider aboard.
  let snap = m.advance(104);
  const smoother = new SnapshotSmoother(platformer.tickRate, 'keeper', platformerFrameSampling);
  try {
    let nowMs = 1_000;
    const stepMs = 1_000 / platformer.tickRate;

    // 1. First frame (history.length === 1): remoteRenderTick clamps to latest.tick (no forward jump).
    smoother.pushAuthoritative(snap, nowMs);
    const firstFrame = smoother.render(nowMs)!;
    const firstState = firstFrame.gameState as PlatformerState;
    const firstRemote = firstFrame.players.find(p => p.playerId === 'rider')!;
    expect(smoother.remoteRenderTick()).toBe(firstFrame.tick);
    expect(alignRemoteRiderX(firstRemote.x, firstState.riders[1].support, floodgate, firstState.switches, firstFrame.tick, smoother.remoteRenderTick()))
      .toBeCloseTo(firstRemote.x, 4);

    // 2. Steady-state interpolation: renderTick lags latest.tick by ~2 ticks while ferry moves east.
    for (let i = 0; i < 6; i++) {
      nowMs += stepMs;
      snap = m.advance(1);
      smoother.pushAuthoritative(snap, nowMs);
    }
    const midFrame = smoother.render(nowMs + stepMs * 0.4)!;
    const midState = midFrame.gameState as PlatformerState;
    const authRemote = snap.players.find(p => p.playerId === 'rider')!;
    const interpRemote = midFrame.players.find(p => p.playerId === 'rider')!;
    const rt = smoother.remoteRenderTick()!;
    expect(rt).toBeLessThan(midFrame.tick);
    // Raw interpolated x trails the drawn deck at midFrame.tick.
    expect(interpRemote.x).toBeLessThan(authRemote.x - 0.05);
    // Shifted remote x locks right onto the authoritative deck position at midFrame.tick.
    expect(alignRemoteRiderX(interpRemote.x, midState.riders[1].support, floodgate, midState.switches, midFrame.tick, rt))
      .toBeCloseTo(authRemote.x, 2);
    // Replay / no renderTick leaves position untouched.
    expect(alignRemoteRiderX(interpRemote.x, midState.riders[1].support, floodgate, midState.switches, midFrame.tick, undefined))
      .toBe(interpRemote.x);

    // 3. Packet-loss hold (renderTick runs past latest.tick): remoteRenderTick clamps to latest.tick (no backward slide).
    const stallFrame = smoother.render(nowMs + stepMs * 8)!;
    const stallState = stallFrame.gameState as PlatformerState;
    const stallRemote = stallFrame.players.find(p => p.playerId === 'rider')!;
    expect(smoother.remoteRenderTick()).toBe(stallFrame.tick);
    expect(alignRemoteRiderX(stallRemote.x, stallState.riders[1].support, floodgate, stallState.switches, stallFrame.tick, smoother.remoteRenderTick()))
      .toBeCloseTo(authRemote.x, 2);
  } finally { smoother.destroy(); }
});

it('syncs lowered press colliders into Rapier queries on tick 1 for both restore and prediction', async () => {
  const m = match(undefined, pressworks.id);
  m.add('rider', -39.75, 2.31);
  // Advance until intake-press (x = -38, w = 2.7, left face = -39.35) is down across the rider's path.
  const lowered = until(m, s => ((s.gameState as PlatformerState).presses!['intake-press'].y) > 2.0, 120);
  const loweredY = (lowered.gameState as PlatformerState).presses!['intake-press'].y;
  const loweredVy = (lowered.gameState as PlatformerState).presses!['intake-press'].vy;

  // 1. Restored worker must preserve press pose without advancing and block tick-1 movement.
  const restored = match(lowered, pressworks.id);
  const restoredPress = (restored.sim.readSnapshot().gameState as PlatformerState).presses!['intake-press'];
  expect(restoredPress.y).toBeCloseTo(loweredY, 4);
  expect(restoredPress.vy).toBeCloseTo(loweredVy, 4);
  restored.input('rider', 1);
  expect(restored.advance(1).players[0].x).toBeLessThan(-39.62);

  // 2. Client predictor (which starts with presses raised at tick 0) must also block on prediction tick 1.
  const predictor = await createPlatformerPredictor({ levelId: pressworks.id });
  const pending = [{ sequence: lowered.players[0].lastInputSequence + 1, moveX: 1, moveY: 0,
    aimDx: 1, aimDy: 0, sampledAtMs: 0, slotPresses: [], slotReleases: [], castSlots: [] }];
  try {
    expect(predictor.predictLocalPlayer!(lowered.players[0], pending, 1 / 30, lowered).x).toBeLessThan(-39.62);
  } finally { predictor.destroy(); }
});

it('rejects v2 multi-stage frames when decoding against a v1 single-crossing setup', () => {
  const m = match(undefined, bellows.id);
  m.add('rider', -56, 1.9);
  const frame = m.advance(2);
  const bounds = resolveSetupWorldBounds({ gameId: platformer.id, version: platformer.version, config: { levelId: bellows.id } });
  const encoder = new SnapshotEncoder(bounds, 120);
  const packets = encoder.encode(frame);

  const v1Decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id, 1);
  for (const packet of packets) {
    const res = v1Decoder.receive(Uint8Array.from(packet).buffer);
    expect(res.snapshot).toBeUndefined();
    expect(res.ackTick).toBeUndefined();
  }

  const v2Decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id, 2);
  let decoded: EngineSnapshot | undefined;
  for (const packet of packets) decoded = v2Decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  expect(decoded?.gameState?.levelId).toBe(bellows.id);
});

it('glides local rider, ferry deck, and client prediction smoothly across 144 Hz frames without snapping', async () => {
  const m = match();
  m.add('keeper', -17.3, 1.8);
  m.add('rider', -2.35, 2.2);
  // Advance until the ferry is actively moving east with rider standing on deck.
  const tickA = m.advance(105);
  const tickB = m.advance(1);
  const stepMs = 1_000 / platformer.tickRate;
  const frameDt = 1 / 144;

  // 1. Solo/Host LocalSnapshotInterpolator keeps rider locked to ferryX(visualTick) at every 144 Hz frame.
  const interp = new LocalSnapshotInterpolator(platformer.tickRate, platformerFrameSampling);
  interp.push(tickA, 1_000);
  interp.push(tickB, 1_000 + stepMs);
  const start = (tickB.gameState as PlatformerState).switches.sluice;
  const offsetA = tickA.players[1].x - ferryX(floodgate.movingPlatforms[0], tickA.tick, start);
  let prevX = -Infinity;
  for (let f = 1; f <= 4; f++) {
    const sample = interp.sample(1_000 + stepMs + f * frameDt * 1_000)!;
    const x = sample.players[1].x;
    const deckX = ferryX(floodgate.movingPlatforms[0], interp.visualTick()!, start);
    expect(x).toBeGreaterThan(prevX);
    expect(x - deckX).toBeCloseTo(offsetA, 3);
    prevX = x;
  }

  // 2. Client predictor blends smoothly across 144 Hz frames instead of returning a frozen 30 Hz pose.
  const predictor = await createPlatformerPredictor(platformer.createDefaultConfig());
  try {
    const pose0 = predictor.predictLocalPlayer!(tickA.players[1], [], frameDt, tickA);
    expect(pose0.x).toBeCloseTo(tickA.players[1].x, 4);
    const subXs: number[] = [];
    for (let f = 1; f <= 4; f++) {
      subXs.push(predictor.predictLocalPlayer!(tickB.players[1], [], frameDt, tickB).x);
    }
    for (let i = 1; i < subXs.length; i++) {
      expect(subXs[i]).toBeGreaterThan(subXs[i - 1]);
    }
    expect(subXs[0]).toBeGreaterThan(tickA.players[1].x);
    expect(subXs[subXs.length - 1]).toBeLessThan(tickB.players[1].x);
  } finally { predictor.destroy(); }
});

it('steps smoothly off both ferry dock seams without snagging or getting dragged by a departing boat', () => {
  // 1. Walk west off the west-docked ferry onto west-quay without jumping, even starting slightly below flush.
  const west = match();
  west.add('rider', -2.35, 2.31);
  west.advance(3);
  expect((west.sim.readSnapshot().gameState as PlatformerState).riders[0].support).toBe('ferry');
  west.input('rider', -1);
  const onWestQuay = until(west, s => s.players[0].x < -4.8, 60);
  expect((onWestQuay.gameState as PlatformerState).riders[0].support).toBe('');
  expect(onWestQuay.players[0].y).toBeCloseTo(2.29, 1);

  // 2. Ride east to the east dock, walk off onto east-quay without jumping, and verify departing ferry does not drag rider back.
  const east = match();
  east.add('keeper', -17.3, 1.8);
  east.add('rider', -2.35, 2.29);
  until(east, s => s.players[1].x >= 7.25, 260);
  east.input('rider', 1);
  const onEastQuay = until(east, s => s.players[1].x > 9.6, 40);
  expect((onEastQuay.gameState as PlatformerState).riders[1].support).toBe('');
  // Stop walking on east-quay and let the ferry depart west; rider stays firmly on east-quay.
  east.input('rider', 0);
  const afterDepart = east.advance(100);
  expect(afterDepart.players[1].x).toBeGreaterThan(9.5);
  expect(afterDepart.players[1].respawnTick).toBe(0);
});

it('supports mid-air double jump with grounded reset and prevents triple jump without feather buff', () => {
  const m = match();
  m.add('rider', -12, 2.2);
  m.advance(8);
  // First (ground) jump.
  m.input('rider', 0, true);
  m.advance(10);
  m.input('rider', 0, false);
  const peak1 = m.advance(4);
  const yBeforeAirJump = peak1.players[0].y;
  // Second (air) jump.
  m.input('rider', 0, true);
  const afterAirJump = m.advance(6);
  expect(afterAirJump.players[0].y).toBeLessThan(yBeforeAirJump - 0.5);
  expect((afterAirJump.gameState as PlatformerState).riders[0].airJumpsLeft).toBe(0);
  // Third jump attempt in same airtime must not boost upward again.
  m.input('rider', 0, false);
  m.advance(6);
  const vyBeforeThird = m.sim.readSnapshot().players[0].vy;
  m.input('rider', 0, true);
  const afterThird = m.advance(1);
  expect(afterThird.players[0].vy).toBeGreaterThanOrEqual(vyBeforeThird);
  // Landing resets airJumpsLeft back to 1.
  m.input('rider', 0, false);
  const landed = until(m, s => (s.gameState as PlatformerState).riders[0].airJumpsLeft === 1 && s.players[0].vy === 0, 80);
  expect(landed.players[0].y).toBeCloseTo(2.29, 1);
});

it('wall-slides down solid vertical walls and kicks away on wall-jump', () => {
  // Use bellows' solid vertical wall on bank-top (x=40, w=7.2, left face=36.4, top=1.35..3.35) or closed gate in floodgate (x=-7.4).
  const m = match();
  m.add('rider', -8.3, 2.2);
  m.advance(6);
  // Jump up next to the closed sluice gate (left face = -7.675) while holding right against it.
  m.input('rider', 1, true);
  m.advance(12);
  m.input('rider', 1, false);
  // Fall while pressing right into the vertical gate -> fall speed clamps to wall-slide <= 3.3 m/s.
  const sliding = until(m, s => s.players[0].vy > 0.5 && (s.gameState as PlatformerState).riders[0].wallDir === 1, 25);
  const afterSlide = m.advance(6);
  expect(afterSlide.players[0].vy).toBeLessThanOrEqual(3.3);
  expect(sliding.players[0].x).toBeLessThan(-7.6);
  // Press jump while sliding on the right wall -> kicks left (negative vx) and upward (negative vy).
  m.input('rider', 1, true);
  const kicked = m.advance(2);
  expect(kicked.players[0].vx).toBeLessThan(-4);
  expect(kicked.players[0].vy).toBeLessThan(-5);
  expect(kicked.events?.some(e => e.kind === 'wallJump')).toBe(true);
});

it('drops through one-way ledges when pressing down', () => {
  const m = match(undefined, bellows.id);
  // Spawn right on top of the 'gallery' one-way ledge (x = -26, y = -0.6, height = 0.28 -> top = -0.74).
  m.add('rider', -26, -1.45);
  const settled = m.advance(8);
  expect(settled.players[0].y).toBeCloseTo(-1.45, 1);
  // Press down (moveY = 1) to drop cleanly through the one-way ledge.
  m.input('rider', 0, false, 1);
  const dropped = until(m, s => s.players[0].y > 0.5, 30);
  expect(dropped.players[0].y).toBeGreaterThan(0.5);
});

it('applies temporary swift and feather pickups, tracks respawn cooldown, and survives checkpoint restore', () => {
  // 1. Feather pickup in bellows grants an extra air jump and survives checkpoint restore.
  const b = match(undefined, bellows.id);
  b.add('rider', -20, -2.2);
  const picked = b.advance(2);
  const bState = picked.gameState as PlatformerState;
  expect(picked.events?.some(e => e.kind === 'pickup')).toBe(true);
  expect(bState.pickups?.['gallery-feather']).toBeGreaterThan(picked.tick);
  expect(bState.riders[0].featherUntil).toBeGreaterThan(picked.tick);
  expect(bState.riders[0].airJumpsLeft).toBe(2);
  const restored = match(picked, bellows.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(picked.gameState);

  // 2. Swift pickup in pressworks increases horizontal run speed above baseline RUN_SPEED (6.4 m/s).
  const p = match(undefined, pressworks.id);
  p.add('rider', -20, 0.5);
  const boosted = p.advance(2);
  expect((boosted.gameState as PlatformerState).riders[0].boostUntil).toBeGreaterThan(boosted.tick);
  p.input('rider', 1);
  const running = p.advance(4);
  expect(running.players[0].vx).toBeGreaterThan(8.0);
});

it('drops only the departing carrier’s object when a successor restores the room', () => {
  const m = match(undefined, vault.id);
  m.add('porter', -32, 2.2);
  m.add('keeper', -24, 2.2);
  const snapshot = m.sim.readSnapshot();
  const state = snapshot.gameState as PlatformerState;
  state.riders.find(r => r.playerId === 'porter')!.heldCrate = 'crate-west';
  state.riders.find(r => r.playerId === 'keeper')!.heldNpc = 'courtyard-beetle';
  Object.assign(state.crates!['crate-west'], { heldBy: 'porter', x: -32, y: 1 });
  Object.assign(state.npcs!['courtyard-beetle'], { heldBy: 'keeper', x: -24, y: 1, stunUntil: 80 });

  for (const [departing, successor] of [['porter', 'keeper'], ['keeper', 'porter']]) {
    const ongoing = match(snapshot, vault.id);
    ongoing.sim.removePlayer(departing);
    const roster = promotionRoster(snapshot, successor, successor, departing);
    const promoted = match(roster.snapshot, vault.id);
    expect(promoted.sim.readSnapshot().gameState).toEqual(ongoing.sim.readSnapshot().gameState);
    const resumed = promoted.advance(3).gameState as PlatformerState;
    const released = departing === 'porter' ? resumed.crates!['crate-west'] : resumed.npcs!['courtyard-beetle'];
    expect(released.heldBy).toBeUndefined();
    expect(released.y).toBeGreaterThan(1);
  }
});

it('tethers, carries overhead, throws, and pushes dynamic crates with checkpoint & codec parity', () => {
  const m = match(undefined, vault.id);
  m.add('rider', -38.5, 2.2);
  m.advance(6);

  // 1. Press slot 1 to aim (charging indicator), then release to latch onto crate-west at x = -35.
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1] });
  const aiming = m.advance(1);
  expect((aiming.gameState as PlatformerState).riders[0].aimingTether).toBe(true);
  expect(aiming.players[0].charging?.slot).toBe(1);

  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotReleases: [1] });
  const latched = m.advance(1);
  expect((latched.gameState as PlatformerState).riders[0].tether?.kind).toBe('crate');

  // Reels smoothly into overhead carry.
  const carried = until(m, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'crate-west', 20);
  const carriedState = carried.gameState as PlatformerState;
  expect(carriedState.crates?.['crate-west']?.heldBy).toBe('rider');
  expect(carriedState.crates?.['crate-west']?.y).toBeLessThan(carried.players[0].y - 0.9);

  // Codec v4 encode/decode + checkpoint restore preserves carried crate state verbatim.
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: vault.id } };
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(carried)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, vault.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(carried.gameState);

  // 2. Aim forward-up and release slot 1 to lob the crate right across the courtyard.
  m.input('rider', 0, false, 0, { aimDx: 0.92, aimDy: -0.38, slotPresses: [1], slotReleases: [1] });
  const thrown = m.advance(2);
  expect((thrown.gameState as PlatformerState).riders[0].heldCrate).toBeUndefined();
  expect((thrown.gameState as PlatformerState).crates?.['crate-west']?.vx).toBeGreaterThan(6);
  const landed = m.advance(30);
  expect((landed.gameState as PlatformerState).crates?.['crate-west']?.x).toBeGreaterThan(-34);

  // 3. Walking into a free crate pushes it horizontally.
  const push = match(undefined, vault.id);
  push.add('rider', -36.2, 2.2);
  push.advance(4);
  const xBeforePush = (push.sim.readSnapshot().gameState as PlatformerState).crates!['crate-west'].x;
  push.input('rider', 1);
  const afterPush = push.advance(18);
  expect((afterPush.gameState as PlatformerState).crates!['crate-west'].x).toBeGreaterThan(xBeforePush + 0.5);

  // 4. Crate positions interpolate smoothly between ticks for 144 Hz rendering.
  const frameA = m.advance(1);
  const frameB = m.advance(1);
  const blended = platformerFrameSampling.interpolateState!(frameB.gameState, frameA.gameState, 0.5) as PlatformerState;
  expect(blended.crates?.['crate-west']).toBeDefined();
});

it('requires both pressure plates to open a multi-switch gate and closes when weight is removed', () => {
  const m = match(undefined, vault.id);
  // Spawn rider between the pressure plates (-20, -15) and vault-gate (-9.5).
  m.add('rider', -12.5, 2.2);
  m.advance(4);
  const base = m.sim.readSnapshot();
  const baseState = base.gameState as PlatformerState;
  const oneWeighted = match({
    ...base,
    gameState: {
      ...baseState,
      crates: {
        ...baseState.crates!,
        'crate-west': { x: -20, y: 2.5, vx: 0, vy: 0 },
      },
    },
  }, vault.id);
  oneWeighted.advance(4);
  const sOne = oneWeighted.sim.readSnapshot().gameState as PlatformerState;
  expect(sOne.switches['west-plate']).toBeDefined();
  expect(sOne.switches['east-plate']).toBeUndefined();
  // Walk right toward vault-gate (x = -9.5) — gate must remain closed with only 1 of 2 plates active!
  oneWeighted.input('rider', 1);
  oneWeighted.advance(40);
  expect(oneWeighted.sim.readSnapshot().players[0].x).toBeLessThan(-9.7);

  // Now weight BOTH plates -> vault-gate opens and rider walks straight through!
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
  }, vault.id);
  bothWeighted.advance(4);
  const sBoth = bothWeighted.sim.readSnapshot().gameState as PlatformerState;
  expect(sBoth.switches['west-plate']).toBeDefined();
  expect(sBoth.switches['east-plate']).toBeDefined();
  bothWeighted.input('rider', 1);
  const passed = until(bothWeighted, s => s.players[0].x > -8.5, 40);
  expect(passed.players[0].x).toBeGreaterThan(-8.5);

  // Lifting crate-west off west-plate deactivates west-plate immediately.
  const liftBase = match(undefined, vault.id);
  liftBase.add('rider', -22, 2.2);
  liftBase.advance(4);
  const liftSnap = liftBase.sim.readSnapshot();
  const liftState = liftSnap.gameState as PlatformerState;
  const lift = match({
    ...liftSnap,
    gameState: {
      ...liftState,
      crates: {
        ...liftState.crates!,
        'crate-west': { x: -20, y: 2.5, vx: 0, vy: 0 },
      },
    },
  }, vault.id);
  lift.advance(4);
  expect((lift.sim.readSnapshot().gameState as PlatformerState).switches['west-plate']).toBeDefined();
  lift.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  const lifted = until(lift, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'crate-west', 20);
  expect((lifted.gameState as PlatformerState).switches['west-plate']).toBeUndefined();
});

it('zips to grapple anchors across the chasm, expires timed switches, and respawns drowned crates', () => {
  // 1. Grapple anchor zip across chasm-water from x = -5.6 aiming at chasm-ring (0, -0.8).
  const m = match(undefined, vault.id);
  m.add('rider', -5.6, 2.2);
  m.advance(4);
  const aimX = 5.6, aimY = -2.85;
  const len = Math.hypot(aimX, aimY);
  m.input('rider', 0, false, 0, { aimDx: aimX / len, aimDy: aimY / len, slotPresses: [1], slotReleases: [1] });
  const zipped = until(m, s => s.players[0].x > -1.0, 20);
  expect(zipped.players[0].y).toBeLessThan(0.5);

  // 2. Timed surge-switch activates and then expires after durationTicks (210 ticks).
  const t = match(undefined, vault.id);
  t.add('rider', 19.5, -1.0);
  t.advance(3);
  expect((t.sim.readSnapshot().gameState as PlatformerState).switches['surge-switch']).toBeDefined();
  // Move rider off the timed switch shelf and wait past durationTicks.
  t.input('rider', -1);
  t.advance(30);
  t.input('rider', 0);
  const expired = t.advance(215);
  expect((expired.gameState as PlatformerState).switches['surge-switch']).toBeUndefined();

  // 3. Dropping a crate into chasm-water respawns it back at its starting coordinates.
  const base = m.sim.readSnapshot();
  const baseState = base.gameState as PlatformerState;
  const drowned = match({
    ...base,
    gameState: {
      ...baseState,
      crates: {
        ...baseState.crates!,
        'crate-chasm': { x: 0, y: 6.9, vx: 0, vy: 2 },
      },
    },
  }, vault.id);
  const recovered = drowned.advance(3);
  const crate = (recovered.gameState as PlatformerState).crates!['crate-chasm'];
  expect(crate.x).toBeCloseTo(11, 1);
  expect(crate.y).toBeCloseTo(2.5, 1);
});

it('patrols walkers safely, stuns on stomp, and lets riders tether-grab, carry, and throw stunned NPCs with codec parity', () => {
  // 1. Headless patrol soak: courtyard-beetle stays safely on west-hall for 150 ticks without falling into chasm-water.
  const soak = match(undefined, vault.id);
  soak.add('observer', -44, 2.2);
  for (let i = 0; i < 150; i++) {
    const s = soak.advance(1);
    const beetle = (s.gameState as PlatformerState).npcs!['courtyard-beetle'];
    expect(beetle.x).toBeGreaterThan(-34);
    expect(beetle.x).toBeLessThan(-24);
    expect(beetle.y).toBeLessThan(3.2);
  }

  // 2. Stomp courtyard-beetle from above -> bounces rider upward and stuns beetle without hurting rider.
  const m = match(undefined, vault.id);
  m.add('rider', -29, 0.9);
  const stomped = until(m, s => ((s.gameState as PlatformerState).npcs!['courtyard-beetle'].stunUntil ?? 0) > s.tick, 30);
  expect(stomped.players[0].respawnTick).toBe(0);
  expect(stomped.players[0].vy).toBeLessThan(-4);

  // 3. Tether-grab stunned beetle overhead, verify Codec v4 & checkpoint parity, then set it onto a pressure plate.
  const bx = (stomped.gameState as PlatformerState).npcs!['courtyard-beetle'].x;
  const by = (stomped.gameState as PlatformerState).npcs!['courtyard-beetle'].y;
  const dx = bx - stomped.players[0].x;
  const dy = by - (stomped.players[0].y - 0.15);
  const len = Math.hypot(dx, dy) || 1;
  m.input('rider', 0, false, 0, { aimDx: dx / len, aimDy: dy / len, slotPresses: [1], slotReleases: [1] });
  const carried = until(m, s => (s.gameState as PlatformerState).riders[0].heldNpc === 'courtyard-beetle', 20);
  expect((carried.gameState as PlatformerState).npcs!['courtyard-beetle'].heldBy).toBe('rider');

  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: vault.id } };
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(carried)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, vault.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(carried.gameState);

  // Stunned beetle resting on west-plate activates the pressure plate just like a crate.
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
  }, vault.id);
  const plateSnap = weighted.advance(3);
  expect((plateSnap.gameState as PlatformerState).switches['west-plate']).toBeDefined();
});

it('steers hover drones with Context Steering, fires lead-aimed bolts, and allows tether-yank out of the air', () => {
  // 1. Drone charges and fires a lead-aimed energy bolt when rider enters East Spire sector.
  const m = match(undefined, vault.id);
  m.add('rider', 24.5, 2.2);
  const fired = until(m, s => ((s.gameState as PlatformerState).bolts?.length ?? 0) > 0, 45);
  const bolt = (fired.gameState as PlatformerState).bolts![0];
  expect(Math.hypot(bolt.vx, bolt.vy)).toBeGreaterThan(8);

  // 2. Rider can tether-yank an active hover drone straight into overhead carry.
  const yank = match(undefined, vault.id);
  yank.add('rider', 26, 1.6);
  const settled = yank.advance(3);
  const drone = (settled.gameState as PlatformerState).npcs!['spire-sentinel'];
  const dx = drone.x - settled.players[0].x;
  const dy = drone.y - (settled.players[0].y - 0.15);
  const len = Math.hypot(dx, dy) || 1;
  yank.input('rider', 0, false, 0, { aimDx: dx / len, aimDy: dy / len, slotPresses: [1], slotReleases: [1] });
  const grabbed = until(yank, s => (s.gameState as PlatformerState).riders[0].heldNpc === 'spire-sentinel', 20);
  expect((grabbed.gameState as PlatformerState).npcs!['spire-sentinel'].heldBy).toBe('rider');
  expect(((grabbed.gameState as PlatformerState).npcs!['spire-sentinel'].stunUntil ?? 0)).toBeGreaterThan(grabbed.tick);
});

it('does not rocket a crate and NPC off screen on impact and produces a valid replay across late joins', () => {
  const m = match(undefined, vault.id);
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: vault.id } };
  const recorder = new ReplayRecorder({ version: 1, setup, source: 'host', recordedAt: 0 });
  m.add('host', -33, 2.2);
  for (let i = 0; i < 10; i++) recorder.record(m.advance(1));

  // Late joiner enters mid-recording.
  m.add('friend', -35, 2.2);
  const beforeDrop = m.advance(4);
  recorder.record(beforeDrop);

  // Test crate landing on top of both walker and drone NPCs across throw angles/velocities.
  const baseState = beforeDrop.gameState as PlatformerState;
  let stunned = false;
  for (const trial of [
    { target: 'courtyard-beetle' as const, dx: 0, dy: -0.88, vx: -4.5, vy: 2.0 },
    { target: 'courtyard-beetle' as const, dx: 0, dy: -0.88, vx: -6.0, vy: 2.5 },
    { target: 'spire-sentinel' as const, dx: 0, dy: -0.86, vx: 4.5, vy: 3.5 },
  ]) {
    const npc = baseState.npcs![trial.target];
    const dropMatch = match({
      ...beforeDrop,
      gameState: {
        ...baseState,
        crates: {
          ...baseState.crates!,
          'crate-west': { x: npc.x + trial.dx, y: npc.y + trial.dy, vx: trial.vx, vy: trial.vy },
        },
      },
    }, vault.id);
    for (let i = 0; i < 160; i++) {
      const snap = dropMatch.advance(1);
      const st = snap.gameState as PlatformerState;
      const c = st.crates!['crate-west'];
      const n = st.npcs![trial.target];
      if ((n.stunUntil ?? 0) > snap.tick) stunned = true;
      if (trial.target === 'spire-sentinel') recorder.record(snap);
      expect(Math.abs(c.x)).toBeLessThanOrEqual(vault.worldBounds.width / 2);
      expect(Math.abs(n.x)).toBeLessThanOrEqual(vault.worldBounds.width / 2);
      expect(Math.abs(c.y)).toBeLessThanOrEqual(vault.worldBounds.height / 2);
      expect(Math.abs(n.y)).toBeLessThanOrEqual(vault.worldBounds.height / 2);
      expect(Math.abs(n.x - npc.x)).toBeLessThan(12);
      expect(platformer.isSnapshotState!(snap)).toBe(true);
    }
  }
  expect(stunned).toBe(true);

  // Full recording (including late joiner + crate-on-drone impact) must import cleanly.
  const clip = recorder.clip()!;
  const parsed = parseReplay(serializeReplay(clip).buffer);
  expect(parsed.frames.length).toBe(clip.frames.length);
});

it('runs A*-guided climber NPCs across Tidal Caverns tiers, supports stomp/tether/codec parity, and exposes planNavPath', () => {
  const m = match(undefined, caverns.id);
  // Rider starts on upper-gallery above cavern-stalker (which starts on top of low-ceiling at -22, 1.75).
  m.add('rider', -18, -2.3);
  const initial = m.advance(4);
  const stalkerStart = (initial.gameState as PlatformerState).npcs!['cavern-stalker'];

  // Client planNavPath obeys live door state in Tidal Caverns.
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: caverns.id } };
  const client = createGameClientModule(setup);
  expect(client.planNavPath?.({ x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, initial)).toBeUndefined();
  const openedSnap: EngineSnapshot = {
    ...initial,
    gameState: {
      ...(initial.gameState as PlatformerState),
      switches: { 'echo-switch': 1 },
    },
  };
  const openedRoute = client.planNavPath?.({ x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, openedSnap);
  expect(openedRoute).toBeDefined();
  expect(openedRoute!.length).toBeGreaterThan(0);

  // Let cavern-stalker pursue across the shaft and actually land on upper-gallery in real Rapier physics.
  let movedTowardShaft = false;
  let reachedUpperGallery = false;
  let minY = Infinity;
  let lastPos = { x: stalkerStart.x, y: stalkerStart.y };
  for (let i = 0; i < 240; i++) {
    const snap = m.advance(1);
    const stalker = (snap.gameState as PlatformerState).npcs!['cavern-stalker'];
    expect(Math.abs(stalker.x)).toBeLessThanOrEqual(caverns.worldBounds.width / 2);
    expect(Math.abs(stalker.y)).toBeLessThanOrEqual(caverns.worldBounds.height / 2);
    expect(stalker.y).toBeLessThan(8.5);
    minY = Math.min(minY, stalker.y);
    lastPos = { x: stalker.x, y: stalker.y };
    if (stalker.x > stalkerStart.x + 2.5) movedTowardShaft = true;
    if (stalker.y < -1.85 && stalker.x < -14) reachedUpperGallery = true;
  }
  expect(movedTowardShaft).toBe(true);
  expect(reachedUpperGallery, JSON.stringify({ minY, lastPos })).toBe(true);

  // Stomp + tether-grab + Codec v4 & checkpoint parity for climber NPCs (no extra wire-state keys).
  const stompMatch = match(undefined, caverns.id);
  stompMatch.add('rider', -22, 0.2);
  const stomped = until(stompMatch, s => ((s.gameState as PlatformerState).npcs!['cavern-stalker'].stunUntil ?? 0) > s.tick, 35);
  expect(stomped.players[0].respawnTick).toBe(0);
  const stNpc = (stomped.gameState as PlatformerState).npcs!['cavern-stalker'];
  // Verify transient A* fields never leak onto replicated NpcState.
  expect(Object.keys(stNpc).every(k => ['x', 'y', 'vx', 'vy', 'facing', 'stunUntil', 'heldBy'].includes(k))).toBe(true);

  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(stomped)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, caverns.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(stomped.gameState);
});

it('prevents climber wall-glue and bounce-pad lip snagging, and lets stunned stalker hold echo-switch as a living gate timer', () => {
  // 1. Regression (auto route stuck.beat): climber pressed against low-ceiling right face (-14.55, 3.2) never glues mid-air to the wall.
  const wallBase = match(undefined, caverns.id);
  wallBase.add('rider', -24, 1.49);
  const wallSnap = wallBase.advance(2);
  const wallState = wallSnap.gameState as PlatformerState;
  const wallTest = match({
    ...wallSnap,
    gameState: {
      ...wallState,
      npcs: {
        ...wallState.npcs!,
        'cavern-stalker': { x: -14.55, y: 3.2, vx: -3.3, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  const afterWall = wallTest.advance(25);
  const freedStalker = (afterWall.gameState as PlatformerState).npcs!['cavern-stalker'];
  // With zero effective wall friction it cleanly leaves the vertical wall (climbs onto low-ceiling y~1.81 or drops to floor y>4.8).
  expect(freedStalker.y < 2.05 || freedStalker.y > 4.8).toBe(true);

  // 2. Regression (beat-replay-1.beat): sanctum-stalker on the right lip of chimney-pad (30.65, 5.61) hops cleanly onto/past the pad.
  const padBase = match(undefined, caverns.id);
  padBase.add('rider', 23.38, 5.29);
  const padSnap = padBase.advance(2);
  const padState = padSnap.gameState as PlatformerState;
  const padTest = match({
    ...padSnap,
    gameState: {
      ...padState,
      crates: { ...padState.crates!, 'east-crate': { x: 20, y: 5.5, vx: 0, vy: 0 } },
      npcs: {
        ...padState.npcs!,
        'sanctum-stalker': { x: 30.65, y: 5.61, vx: 0, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  let clearedLip = false;
  for (let i = 0; i < 45; i++) {
    const s = padTest.advance(1);
    const stalker = (s.gameState as PlatformerState).npcs!['sanctum-stalker'];
    if (stalker.x < 29.8 || stalker.y < 4.5) clearedLip = true;
  }
  expect(clearedLip).toBe(true);

  // 3. Stunned cavern-stalker placed on echo-switch holds cavern-gate open until it wakes up and walks off.
  const timerBase = match(undefined, caverns.id);
  timerBase.add('rider', -10, 5.29);
  const timerSnap = timerBase.advance(2);
  const timerState = timerSnap.gameState as PlatformerState;
  const timerTest = match({
    ...timerSnap,
    gameState: {
      ...timerState,
      npcs: {
        ...timerState.npcs!,
        'cavern-stalker': { x: -21, y: -2.0, vx: 0, vy: 0, facing: 1, stunUntil: timerSnap.tick + 25 },
      },
    },
  }, caverns.id);
  const heldOpen = timerTest.advance(3);
  expect((heldOpen.gameState as PlatformerState).switches['echo-switch']).toBeDefined();
  // After stun expires and stalker patrols off the plate, echo-switch releases automatically.
  const released = until(timerTest, s => (s.gameState as PlatformerState).switches['echo-switch'] === undefined, 90);
  expect((released.gameState as PlatformerState).switches['echo-switch']).toBeUndefined();

  // 4. Regression (stuck-otherside.beat @ tick 3720): returning home out-of-aggro from the left of chimney-pad climbs back up instead of stalling at x = 27.35.
  const returnBase = match(undefined, caverns.id);
  returnBase.add('rider', 9.57, 5.29);
  const returnSnap = returnBase.advance(2);
  const returnState = returnSnap.gameState as PlatformerState;
  const returnTest = match({
    ...returnSnap,
    gameState: {
      ...returnState,
      crates: { ...returnState.crates!, 'east-crate': { x: 20, y: 5.5, vx: 0, vy: 0 } },
      npcs: {
        ...returnState.npcs!,
        'sanctum-stalker': { x: 26.8, y: 5.61, vx: 3.16, vy: 0, facing: 1 },
      },
    },
  }, caverns.id);
  let climbedHome = false;
  for (let i = 0; i < 80; i++) {
    const s = returnTest.advance(1);
    const stalker = (s.gameState as PlatformerState).npcs!['sanctum-stalker'];
    if (stalker.x > 28.5 && stalker.y < 3.5) climbedHome = true;
  }
  expect(climbedHome).toBe(true);

  // 5. Regression (flyoff.beat @ tick 2935): landing on an already-stunned NPC never pinches or rockets it across the level.
  const pinchBase = match(undefined, vault.id);
  pinchBase.add('rider', -32.54, 1.38);
  const pinchSnap = pinchBase.advance(1);
  const pinchState = pinchSnap.gameState as PlatformerState;
  const pinchTest = match({
    ...pinchSnap,
    players: [{ ...pinchSnap.players[0], x: -32.54, y: 1.38, vx: 0, vy: 8.5 }],
    gameState: {
      ...pinchState,
      npcs: {
        ...pinchState.npcs!,
        'courtyard-beetle': { x: -32.09, y: 2.61, vx: 0, vy: 0, facing: -1, stunUntil: pinchSnap.tick + 120 },
      },
    },
  }, vault.id);
  for (let i = 0; i < 30; i++) {
    const s = pinchTest.advance(1);
    const beetle = (s.gameState as PlatformerState).npcs!['courtyard-beetle'];
    expect(Math.hypot(beetle.vx, beetle.vy)).toBeLessThan(10);
    expect(Math.abs(beetle.x - -32.09)).toBeLessThan(1.5);
  }

  // 6. Regression (end-jump.beat @ tick 3276): sanctum-stalker at (31.42, 5.61) chasing rider on sanctum-ledge (34.94, 0.79)
  // lands cleanly on chimney-pad and launches up to sanctum-ledge instead of mid-air replanning into an infinite jump loop.
  const endJumpBase = match(undefined, caverns.id);
  endJumpBase.add('rider', 34.94, 0.79);
  const endJumpSnap = endJumpBase.advance(2);
  const endJumpState = endJumpSnap.gameState as PlatformerState;
  const endJumpTest = match({
    ...endJumpSnap,
    gameState: {
      ...endJumpState,
      crates: { ...endJumpState.crates!, 'east-crate': { x: 20, y: 5.5, vx: 0, vy: 0 } },
      npcs: {
        ...endJumpState.npcs!,
        'sanctum-stalker': { x: 31.42, y: 5.61, vx: -3.16, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  let reachedLedge = false;
  for (let i = 0; i < 90; i++) {
    const s = endJumpTest.advance(1);
    const stalker = (s.gameState as PlatformerState).npcs!['sanctum-stalker'];
    if (stalker.y < 1.8 && stalker.x > 30.5) reachedLedge = true;
  }
  expect(reachedLedge).toBe(true);
});

it('backs off A* replanning and patrols safely when a climber target is behind a closed gate', () => {
  // Rider sits just west of closed sanctum-gate (x = 25), inside sanctum-stalker's aggroRange (10).
  const m = match(undefined, caverns.id);
  m.add('rider', 24.0, 5.29);
  const startSnap = m.advance(4);
  const startX = (startSnap.gameState as PlatformerState).npcs!['sanctum-stalker'].x;
  let minX = startX;
  let maxX = startX;
  for (let i = 0; i < 60; i++) {
    const snap = m.advance(1);
    const stalker = (snap.gameState as PlatformerState).npcs!['sanctum-stalker'];
    minX = Math.min(minX, stalker.x);
    maxX = Math.max(maxX, stalker.x);
    // Stays safely up on sanctum-ledge instead of throwing itself at the closed gate.
    expect(stalker.y).toBeLessThan(2.0);
    expect(stalker.x).toBeGreaterThan(31.0);
  }
  // Actively patrols on its home ledge while destination is unreachable.
  expect(maxX - minX).toBeGreaterThan(1.0);

  // Direct oracle on failed-search cooldown: 60 ticks behind closed sanctum-gate triggers 3-4 searches (not 60),
  // and opening the gate immediately wakes the climber out of cooldown on the next tick.
  const world = new RAPIER.World({ x: 0, y: 0 });
  cleanup.push(() => world.free());
  const spec = caverns.npcs!.find(n => n.id === 'sanctum-stalker')!;
  const actor = new NpcActor({ rapier: RAPIER, world }, spec, { x: 32.0, y: 1.09, vx: 0, vy: 0, facing: -1 });
  const rider = [{ id: 'r', x: 24.0, y: 5.29, vx: 0, vy: 0 }];
  for (let tick = 1; tick <= 60; tick++) {
    actor.step(tick, 1 / 30, caverns, {}, rider, [], false, () => false, () => {});
  }
  expect(actor.navSearchCount).toBeGreaterThanOrEqual(2);
  expect(actor.navSearchCount).toBeLessThanOrEqual(4);
  const beforeOpen = actor.navSearchCount;
  // Open sanctum-gate right in the middle of cooldown -> must replan immediately on tick 61.
  actor.step(61, 1 / 30, caverns, { 'grotto-plate': 61 }, rider, [], false, () => false, () => {});
  expect(actor.navSearchCount).toBe(beforeOpen + 1);
});

it('does not fire an extra jump after landing on an upper floor when targeting a distant point along that floor', () => {
  // 1. In Tidal Caverns, climb from shaft-step-2 (-11, -0.35) to a distant point on upper-gallery (-30, -2.31):
  const c3 = match(undefined, caverns.id);
  c3.add('rider', -11, -0.35);
  c3.advance(10);
  const r3 = playTap(c3, { x: -30, y: -2.31 }, 160);
  const end3 = r3.frames.at(-1)!.players[0];
  let galleryJumps = 0;
  let reachedGallery = false;
  const jumpFrames3: Array<[number, number, number]> = [];
  for (let i = 1; i < r3.frames.length; i++) {
    const prev = r3.frames[i - 1].players[0];
    const cur = r3.frames[i].players[0];
    if (prev.y <= -2.1 && prev.x <= -14.2) reachedGallery = true;
    if (cur.vy < -5 && prev.vy >= -0.5) {
      jumpFrames3.push([i, Number(prev.x.toFixed(2)), Number(prev.y.toFixed(2))]);
      if (reachedGallery) galleryJumps++;
    }
  }
  expect(end3.y, JSON.stringify({ end3: [end3.x, end3.y], jumpFrames3 })).toBeCloseTo(-2.31, 1);
  expect(end3.x).toBeLessThan(-28.5);
  expect(galleryJumps, JSON.stringify({ jumps: r3.jumps, galleryJumps, jumpFrames3 })).toBe(0);

  // 2. In Tidal Caverns, climb from floor (-10, 5.29) to a distant point on upper-gallery (-30, -2.31)
  // (using a snapshot with cavern-stalker stunned out of the way so we measure pure traversal).
  const c2Base = match(undefined, caverns.id);
  c2Base.add('rider', -10, 5.29);
  const c2Snap = c2Base.advance(6);
  const c2State = c2Snap.gameState as PlatformerState;
  const c2 = match({
    ...c2Snap,
    gameState: {
      ...c2State,
      npcs: {
        ...c2State.npcs!,
        'cavern-stalker': { x: -31, y: 1.75, vx: 0, vy: 0, facing: -1, stunUntil: 999 },
      },
    },
  }, caverns.id);
  const r2 = playTap(c2, { x: -30, y: -2.31 }, 200);
  const end2 = r2.frames.at(-1)!.players[0];
  let upperJumps2 = 0;
  let reachedUpper2 = false;
  const jumpFrames2: Array<[number, number, number]> = [];
  for (let i = 1; i < r2.frames.length; i++) {
    const prev = r2.frames[i - 1].players[0];
    const cur = r2.frames[i].players[0];
    if (prev.y <= -2.1 && prev.x <= -14.2) reachedUpper2 = true;
    if (cur.vy < -5 && prev.vy >= -0.5) {
      jumpFrames2.push([i, Number(prev.x.toFixed(2)), Number(prev.y.toFixed(2))]);
      if (reachedUpper2) upperJumps2++;
    }
  }
  expect(end2.y, JSON.stringify({ end2: [end2.x, end2.y], jumpFrames2, route: r2.route })).toBeCloseTo(-2.31, 1);
  expect(end2.x).toBeLessThan(-28.5);
  expect(upperJumps2, JSON.stringify({ jumps: r2.jumps, upperJumps2, jumpFrames2 })).toBe(0);

  // 3. In Tidal Caverns, climb from floor (-10, 5.29) to a distant point on low-ceiling (-26, 1.49):
  const c1 = match({
    ...c2Snap,
    gameState: {
      ...c2State,
      npcs: {
        ...c2State.npcs!,
        'cavern-stalker': { x: -31, y: 5.2, vx: 0, vy: 0, facing: -1, stunUntil: 999 },
      },
    },
  }, caverns.id);
  const r1 = playTap(c1, { x: -26, y: 1.49 }, 160);
  const end1 = r1.frames.at(-1)!.players[0];
  let upperJumps1 = 0;
  let reachedUpper1 = false;
  const jumpFrames1: Array<[number, number, number]> = [];
  for (let i = 1; i < r1.frames.length; i++) {
    const prev = r1.frames[i - 1].players[0];
    const cur = r1.frames[i].players[0];
    if (prev.y <= 1.6 && prev.x <= -15.2) reachedUpper1 = true;
    if (cur.vy < -5 && prev.vy >= -0.5) {
      jumpFrames1.push([i, Number(prev.x.toFixed(2)), Number(prev.y.toFixed(2))]);
      if (reachedUpper1) upperJumps1++;
    }
  }
  expect(end1.y, JSON.stringify({ end1: [end1.x, end1.y], jumpFrames1 })).toBeCloseTo(1.49, 1);
  expect(end1.x).toBeLessThan(-24.5);
  expect(upperJumps1, JSON.stringify({ jumps: r1.jumps, upperJumps1, jumpFrames1 })).toBe(0);

  // 4. sanctum-stalker approaching chimney-pad from the RIGHT (x = 34.5, y = 5.61) walks to the safe side of the pad
  // and launches cleanly onto sanctum-ledge without bonking the underside corner.
  const padRightBase = match(undefined, caverns.id);
  padRightBase.add('rider', 37.0, 0.79);
  const prSnap = padRightBase.advance(2);
  const prState = prSnap.gameState as PlatformerState;
  const padRight = match({
    ...prSnap,
    gameState: {
      ...prState,
      npcs: {
        ...prState.npcs!,
        'sanctum-stalker': { x: 34.5, y: 5.61, vx: 0, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  let reachedFromRight = false;
  const trace: Array<[number, number, number]> = [];
  for (let i = 0; i < 150; i++) {
    const s = padRight.advance(1);
    const stalker = (s.gameState as PlatformerState).npcs!['sanctum-stalker'];
    if (i % 10 === 0 || stalker.y < 3.0) trace.push([i, Number(stalker.x.toFixed(2)), Number(stalker.y.toFixed(2))]);
    if (stalker.y < 1.5 && stalker.x > 31.0) reachedFromRight = true;
  }
  expect(reachedFromRight, JSON.stringify(trace.slice(0, 20))).toBe(true);
});

it('runs The Gatekeeper 3-phase boss fight with intro, volley/slam/charge attacks, crate & crown damage, codec parity, and victory gate', () => {
  const m = match(undefined, gatekeeper.id);
  m.add('rider', -22, 5.2);
  // Boss stays dormant while rider is west of triggerX (-14.5).
  const dormant = m.advance(8);
  expect((dormant.gameState as PlatformerState).boss?.state).toBe('dormant');

  // Crossing triggerX wakes The Gatekeeper into its scripted intro, then Phase 1 volley -> leap -> slam -> vulnerable.
  m.input('rider', 1);
  const intro = until(m, s => (s.gameState as PlatformerState).boss?.state === 'intro', 50);
  expect(intro.events?.some(e => e.kind === 'bossIntro')).toBe(true);
  m.input('rider', 0);

  // Move rider onto west-catwalk safely above the chamber floor while observing Phase 1 volley & slam shockwaves.
  const introState = intro.gameState as PlatformerState;
  const safeBase = match({
    ...intro,
    players: [{ ...intro.players[0], x: -11.5, y: 1.15, vx: 0, vy: 0 }],
    gameState: {
      ...introState,
      riders: [{ ...introState.riders[0], move: 0 }],
    },
  }, gatekeeper.id);
  const firedVolley = until(safeBase, s => (s.gameState as PlatformerState).boss?.state === 'volley' && ((s.gameState as PlatformerState).bolts?.length ?? 0) >= 2, 120);
  expect((firedVolley.gameState as PlatformerState).bolts!.length).toBeGreaterThanOrEqual(2);

  const slammed = until(safeBase, s => (s.gameState as PlatformerState).boss?.state === 'vulnerable', 180);
  expect((slammed.gameState as PlatformerState).boss?.state).toBe('vulnerable');

  // 1. Stomping the boss during vulnerable deals 1 HP damage and bounces rider cleanly upward.
  const b1 = (slammed.gameState as PlatformerState).boss!;
  const stompRun = match({
    ...slammed,
    players: [{ ...slammed.players[0], x: b1.x, y: b1.y - 2.0, vx: 0, vy: 6.0 }],
  }, gatekeeper.id);
  const afterStomp = until(stompRun, s => (s.gameState as PlatformerState).boss!.hp === 5, 15);
  expect(afterStomp.players[0].respawnTick).toBe(0);
  expect(afterStomp.players[0].vy).toBeLessThan(-6);
  expect(afterStomp.events?.some(e => e.kind === 'bossHit')).toBe(true);

  // 2. Stomping while armored (patrol) bounces rider safely upward without killing them or damaging the boss.
  const armored = until(
    stompRun,
    s => (s.gameState as PlatformerState).boss?.state === 'patrol' && (s.gameState as PlatformerState).boss?.invulnUntil === undefined,
    80,
  );
  const ba = (armored.gameState as PlatformerState).boss!;
  const bounceRun = match({
    ...armored,
    players: [{ ...armored.players[0], x: ba.x, y: ba.y - 2.0, vx: 0, vy: 6.0 }],
  }, gatekeeper.id);
  const bounced = bounceRun.advance(4);
  expect(bounced.players[0].respawnTick).toBe(0);
  expect(bounced.players[0].vy).toBeLessThan(-4);
  expect((bounced.gameState as PlatformerState).boss!.hp).toBe(5);

  // 2b. Boss leaping or charging right through a stationary crate on a catwalk must NEVER self-damage.
  const leapPastCrate = match({
    ...armored,
    players: [{ ...armored.players[0], x: -16, y: 5.2, vx: 0, vy: 0 }],
    gameState: {
      ...(armored.gameState as PlatformerState),
      boss: {
        ...(armored.gameState as PlatformerState).boss!,
        x: -9.5,
        y: 1.5,
        vx: -8.0,
        vy: -10.0,
        state: 'leap',
        invulnUntil: undefined,
      },
      crates: {
        ...(armored.gameState as PlatformerState).crates!,
        'boss-crate-west': { x: -9.5, y: 1.35, vx: 0, vy: 0 },
      },
    },
  }, gatekeeper.id);
  const afterLeap = leapPastCrate.advance(6);
  expect((afterLeap.gameState as PlatformerState).boss!.hp).toBe(5);

  // 3. Throwing a crate into the boss deals 1 HP damage, transitions to Phase 2 (HP 4), and rebounds physically off the boss.
  const bThrow = (armored.gameState as PlatformerState).boss!;
  const crateRun = match({
    ...armored,
    players: [{ ...armored.players[0], x: -16, y: 5.2, vx: 0, vy: 0 }],
    gameState: {
      ...(armored.gameState as PlatformerState),
      crates: {
        ...(armored.gameState as PlatformerState).crates!,
        'boss-crate-west': { x: bThrow.x - 1.9, y: bThrow.y, vx: 11.5, vy: 0 },
      },
    },
  }, gatekeeper.id);
  const afterCrate = until(crateRun, s => (s.gameState as PlatformerState).boss!.hp === 4, 20);
  expect((afterCrate.gameState as PlatformerState).boss!.phase).toBe(2);
  // Crate rebounded away from the boss onto the arena floor instead of teleporting back to west-catwalk (-9.5, 1.35).
  const rebounded = (afterCrate.gameState as PlatformerState).crates!['boss-crate-west'];
  expect(rebounded.vx).toBeLessThan(0);
  expect(rebounded.vy).toBeLessThan(0);
  expect(rebounded.y).toBeGreaterThan(2.5);

  // 4. Codec v4 encode/decode + checkpoint restore + 144 Hz interpolation preserve BossState verbatim.
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: gatekeeper.id } };
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(afterCrate)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, gatekeeper.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(afterCrate.gameState);
  const nextFrame = crateRun.advance(1);
  const blended = platformerFrameSampling.interpolateState!(nextFrame.gameState, afterCrate.gameState, 0.5) as PlatformerState;
  expect(blended.boss?.hp).toBe(4);

  // 5. Final killing blow (HP 1 -> 0) triggers bossDefeat, auto-latches gatekeeper-defeated, and opens boss-gate.
  const finalBase = match({
    ...afterCrate,
    players: [{ ...afterCrate.players[0], x: 14.5, y: 5.2, vx: 0, vy: 0 }],
    gameState: {
      ...(afterCrate.gameState as PlatformerState),
      boss: { ...(afterCrate.gameState as PlatformerState).boss!, hp: 1, phase: 3, state: 'patrol', invulnUntil: undefined },
      crates: {
        ...(afterCrate.gameState as PlatformerState).crates!,
        'boss-crate-east': { x: (afterCrate.gameState as PlatformerState).boss!.x - 1.8, y: (afterCrate.gameState as PlatformerState).boss!.y, vx: 11.5, vy: 0 },
      },
    },
  }, gatekeeper.id);
  const defeated = until(finalBase, s => (s.gameState as PlatformerState).boss?.state === 'defeated', 20);
  expect((defeated.gameState as PlatformerState).switches['gatekeeper-warden']).toBeDefined();
  expect(defeated.events?.some(e => e.kind === 'bossDefeat')).toBe(true);
  // Rider walks straight through the opened boss-gate to gatekeeper-beacon to advance to Powderworks!
  finalBase.input('rider', 1);
  const nextStage = until(finalBase, s => s.gameState?.levelId === powderworks.id, 80);
  expect(nextStage.match.finished).toBe(false);
});

it('detonates powder barrels to shatter cracked walls, refills via timer and switch/boss triggers, and preserves state across codec & prediction', async () => {
  // 1. Resting crates zero out tiny residual velocities so idle crates emit zero delta jitter.
  const m = match(undefined, powderworks.id);
  m.add('rider', -31.5, 5.2);
  const settled = m.advance(10);
  const restingBarrel = (settled.gameState as PlatformerState).crates!['intro-barrel'];
  expect(restingBarrel.vx).toBe(0);
  expect(restingBarrel.vy).toBe(0);

  // Before breach-wall is blasted, client planNavPath blocks routing from Room 1 to Room 2.
  const setup = { gameId: platformer.id, version: platformer.version, config: { levelId: powderworks.id } };
  const client = createGameClientModule(setup);
  expect(client.planNavPath?.({ x: -31.5, y: 5.29 }, { x: -19, y: 5.29 }, settled)).toBeUndefined();

  // 2. Tether-grab intro-barrel and throw it east into breach-wall -> detonates, shatters wall, and sets respawnAt.
  m.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  const carried = until(m, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'intro-barrel', 20);
  expect((carried.gameState as PlatformerState).crates!['intro-barrel'].heldBy).toBe('rider');

  // Walk close enough so thrown barrel impacts breach-wall cleanly.
  m.input('rider', 1);
  until(m, s => s.players[0].x >= -26.5, 60);
  m.input('rider', 0, false, 0, { aimDx: 0.98, aimDy: -0.2, slotPresses: [1], slotReleases: [1] });
  const blasted = until(m, s => (s.gameState as PlatformerState).broken?.['breach-wall'] !== undefined, 45);
  const bState = blasted.gameState as PlatformerState;
  expect(bState.broken!['breach-wall']).toBeGreaterThan(0);
  expect(bState.crates!['intro-barrel'].respawnAt).toBeGreaterThan(blasted.tick);

  // Dynamic A* immediately routes through the breached wall with zero graph rebuild.
  const openedRoute = client.planNavPath?.({ x: -26, y: 5.29 }, { x: -19, y: 5.29 }, blasted);
  expect(openedRoute).toBeDefined();

  // Codec v4 encode/decode + checkpoint restore preserves broken wall and barrel respawnAt verbatim.
  const bounds = resolveSetupWorldBounds(setup);
  const encoder = new SnapshotEncoder(bounds, 120), decoder = new SnapshotDecoder(bounds, 0, 4, platformer.id);
  let decoded: EngineSnapshot | undefined;
  for (const packet of encoder.encode(blasted)) decoded = decoder.receive(Uint8Array.from(packet).buffer).snapshot ?? decoded;
  const restored = match(decoded!, powderworks.id);
  expect(restored.sim.readSnapshot().gameState).toEqual(blasted.gameState);

  // Client predictor walks smoothly through the breached wall without colliding with the old collider.
  const predictor = await createPlatformerPredictor({ levelId: powderworks.id });
  try {
    const nearBreachSnap: EngineSnapshot = {
      ...blasted,
      players: [{ ...blasted.players[0], x: -23.1, y: 5.29, vx: 0, vy: 0 }],
    };
    const pending = Array.from({ length: 6 }, (_, i) => ({
      sequence: nearBreachSnap.players[0].lastInputSequence + i + 1,
      moveX: 1,
      moveY: 0,
      aimDx: 1,
      aimDy: 0,
      sampledAtMs: 0,
      slotPresses: [],
      slotReleases: [],
      castSlots: [],
    }));
    expect(predictor.predictLocalPlayer!(nearBreachSnap.players[0], pending, 1 / 30, nearBreachSnap).x).toBeGreaterThan(-22.2);
  } finally {
    predictor.destroy();
  }

  // 3. Timed barrel respawns cleanly once tick reaches respawnAt.
  const respawned = until(m, s => (s.gameState as PlatformerState).crates!['intro-barrel'].respawnAt === undefined, 110);
  expect(respawned.events?.some(e => e.kind === 'crateRespawn')).toBe(true);

  // 4. Pure trigger-refilled barrel (east-barrel, respawnWhen: east-dispenser, no respawnTicks) stays spent until switch is pulsed!
  const dispBase = match(undefined, powderworks.id);
  dispBase.add('rider', 23.0, 5.2);
  const dSnap = dispBase.advance(4);
  const dState = dSnap.gameState as PlatformerState;
  const spentMatch = match({
    ...dSnap,
    gameState: {
      ...dState,
      crates: {
        ...dState.crates!,
        'east-barrel': { x: 27.8, y: 5.5, vx: 0, vy: 0, respawnAt: 0 },
      },
    },
  }, powderworks.id);
  // Waiting without hitting east-dispenser keeps east-barrel spent indefinitely (respawnAt === 0).
  const stillSpent = spentMatch.advance(30);
  expect((stillSpent.gameState as PlatformerState).crates!['east-barrel'].respawnAt).toBe(0);
  // Walk right onto east-dispenser (x = 25.5, toggle) -> immediately refills east-barrel!
  spentMatch.input('rider', 1);
  const refilled = until(spentMatch, s => (s.gameState as PlatformerState).crates!['east-barrel'].respawnAt === undefined, 45);
  expect(refilled.events?.some(e => e.kind === 'crateRespawn')).toBe(true);

  // 5. Generalized boss-slam refill: a crate/barrel with respawnWhen pointing at a boss refills when bossSlam fires!
  const world = new RAPIER.World({ x: 0, y: 0 });
  const queue = new RAPIER.EventQueue(true);
  cleanup.push(() => { queue.free(); world.free(); });
  world.timestep = 1 / platformer.tickRate;
  const slamLevel = {
    ...gatekeeper,
    crates: gatekeeper.crates!.map(c => ({ ...c, respawnWhen: gatekeeper.boss!.id })),
  };
  const { PlatformerWorld } = await import('./physics');
  const slamScene = new PlatformerWorld(
    { rapier: RAPIER, world, tickRate: platformer.tickRate },
    slamLevel,
    10,
    {},
    undefined,
    {
      'boss-crate-west': { x: -9.5, y: 1.35, vx: 0, vy: 0, respawnAt: 0 },
      'boss-crate-east': { x: 9.5, y: 1.35, vx: 0, vy: 0 },
    },
    undefined,
    undefined,
    {
      x: 13.8, y: 4.5, vx: 12, vy: 0, facing: 1, hp: 4, maxHp: 6, phase: 2,
      state: 'charge', stateUntil: 40, attackIndex: 1,
    },
  );
  slamScene.add({ playerId: 'rider', peerId: 'rider', displayName: 'rider', local: true, hue: 20, spawnPoint: { x: -15, y: 5.2 } });
  const sw: Record<string, number> = {};
  let refilledByBoss = false;
  for (let t = 11; t < 25; t++) {
    slamScene.advance(t, sw);
    world.step(queue);
    slamScene.resolveNpcAndBoltInteractions(t);
    slamScene.triggerCrateRespawns(new Set(), t);
    if (!slamScene.crates.get('boss-crate-west')!.isSpent()) {
      refilledByBoss = true;
      break;
    }
  }
  expect(refilledByBoss).toBe(true);
  slamScene.dispose();
});

it('lets riders and NPCs pass freely through spent barrel pads and keeps resting crates 0-delta across ticks', () => {
  // 1. Resting crate produces identical pose and exact zero velocity across consecutive ticks (0 delta bytes on wire).
  const rest = match(undefined, powderworks.id);
  rest.add('rider', -42, 5.2);
  const frameA = rest.advance(25);
  const frameB = rest.advance(1);
  const crateA = (frameA.gameState as PlatformerState).crates!['intro-barrel'];
  const crateB = (frameB.gameState as PlatformerState).crates!['intro-barrel'];
  expect(crateA.vx).toBe(0);
  expect(crateA.vy).toBe(0);
  expect(crateB).toEqual(crateA);

  // 2. Rider walks straight through a spent/respawning barrel placeholder without colliding or stopping.
  const m = match(undefined, powderworks.id);
  m.add('rider', 26.2, 5.2);
  const base = m.advance(4);
  const baseState = base.gameState as PlatformerState;
  const spent = match({
    ...base,
    gameState: {
      ...baseState,
      crates: {
        ...baseState.crates!,
        'east-barrel': { x: 27.8, y: 5.5, vx: 0, vy: 0, respawnAt: 0 },
      },
      npcs: {
        ...baseState.npcs!,
        'east-beetle': { x: 29.2, y: 5.5, vx: 0, vy: 0, facing: -1 },
      },
    },
  }, powderworks.id);
  // Rider walks right across x = 27.8 (spent east-barrel pad) without getting blocked.
  spent.input('rider', 1);
  const passedRider = until(spent, s => s.players[0].x > 28.6, 35);
  expect(passedRider.players[0].x).toBeGreaterThan(28.6);

  // 3. NPC (east-beetle) walks left straight through x = 27.8 (spent east-barrel pad) without getting blocked.
  const npcTest = match({
    ...base,
    players: [{ ...base.players[0], x: 22.0, y: 5.2 }],
    gameState: {
      ...baseState,
      crates: {
        ...baseState.crates!,
        'east-barrel': { x: 27.8, y: 5.5, vx: 0, vy: 0, respawnAt: 0 },
      },
      npcs: {
        ...baseState.npcs!,
        'east-beetle': { x: 29.1, y: 5.5, vx: -2.7, vy: 0, facing: -1 },
      },
    },
  }, powderworks.id);
  const passedNpc = until(npcTest, s => (s.gameState as PlatformerState).npcs!['east-beetle'].x < 26.8, 60);
  expect((passedNpc.gameState as PlatformerState).npcs!['east-beetle'].x).toBeLessThan(26.8);

  // 3b. Live-shattered barrel (not just checkpoint-restored) also lets riders walk right across its pad immediately.
  const live = match(undefined, powderworks.id);
  live.add('rider', -31.5, 5.2);
  live.advance(6);
  live.input('rider', 0, false, 0, { aimDx: 1, aimDy: 0, slotPresses: [1], slotReleases: [1] });
  until(live, s => (s.gameState as PlatformerState).riders[0].heldCrate === 'intro-barrel', 20);
  live.input('rider', 0, false, 0, { aimDx: 1, aimDy: -0.2, slotPresses: [1], slotReleases: [1] });
  until(live, s => (s.gameState as PlatformerState).crates!['intro-barrel'].respawnAt !== undefined, 45);
  live.input('rider', 1);
  const passedLivePad = until(live, s => s.players[0].x > -27.8, 45);
  expect(passedLivePad.players[0].x).toBeGreaterThan(-27.8);

  // 4. Every stage plants its level-name signpost flush onto its spawn floor (never floating in mid-air).
  for (const { id } of startingLevels) {
    const level = levelById(id);
    const signX = level.spawns[0].x + 3;
    const floor = level.solids.find(s => (s.angle ?? 0) === 0 && signX >= s.x - s.width / 2 && signX <= s.x + s.width / 2 && s.y - s.height / 2 >= level.spawns[0].y - 0.1)!;
    expect(wayfindingPostTopY(level) + 2.6).toBeCloseTo(floor.y - floor.height / 2, 3);
  }
});

it('boards Floodgate Ferry cleanly via tap-to-move and lets cavern-stalker climb up to riders standing directly above it', () => {
  // 1. Tap-to-move boards Floodgate Ferry when clicking the far side of the deck or comfortably above it.
  for (const tap of [{ x: -1.2, y: 2.5 }, { x: -2.35, y: 0.9 }]) {
    const m = match(undefined, floodgate.id);
    m.add('rider', -5.5, 2.26);
    m.advance(6);
    const res = playTap(m, tap, 60);
    const endSnap = res.frames.at(-1)!;
    expect((endSnap.gameState as PlatformerState).riders[0].support, JSON.stringify({ tap, route: res.route, end: endSnap.players[0] })).toBe('ferry');
    expect(endSnap.players[0].x).toBeGreaterThan(-3.8);
  }

  // 2. cavern-stalker reaches riders directly above on upper-gallery (-22), west on upper-gallery (-28),
  // and across all three tiers from the cavern floor (-16, 5.5 -> -16, -2.31) without early-jump bonks or aggro drops.
  for (const [label, stalkerStart, riderPos, budget] of [
    ['direct-above', undefined, { x: -22, y: -2.31 }, 240],
    ['west-gallery', undefined, { x: -28, y: -2.31 }, 280],
    ['floor-three-tier', { x: -16, y: 5.5 }, { x: -16, y: -2.31 }, 240],
  ] as const) {
    const base = match(undefined, caverns.id);
    base.add('rider', riderPos.x, riderPos.y);
    let run = base;
    if (stalkerStart) {
      const s0 = base.sim.readSnapshot();
      const st0 = s0.gameState as PlatformerState;
      run = match({
        ...s0,
        gameState: {
          ...st0,
          npcs: {
            ...st0.npcs!,
            'cavern-stalker': { ...st0.npcs!['cavern-stalker'], x: stalkerStart.x, y: stalkerStart.y },
          },
        },
      }, caverns.id);
    }
    const caught = until(run, s => s.players[0].respawnTick > 0, budget);
    expect(caught.players[0].respawnTick, label).toBeGreaterThan(0);
  }
});

it('descends cleanly from shaft-step-2 overhang (stuck_npc.beat) and jumps directly from Gatekeeper crown-perch to lower catwalks', () => {
  // 1. Regression (stuck_npc.beat): cavern-stalker overhanging shaft-step-2 left lip (-13.54, 0.11)
  // must read as grounded on the shelf, execute its descent without ping-ponging, and either drop through
  // to chase a floor rider or return home cleanly to low-ceiling.
  const chaseBase = match(undefined, caverns.id);
  chaseBase.add('rider', -20, 5.29);
  const c0 = chaseBase.sim.readSnapshot();
  const c0State = c0.gameState as PlatformerState;
  const chaseRun = match({
    ...c0,
    gameState: {
      ...c0State,
      npcs: {
        ...c0State.npcs!,
        'cavern-stalker': { x: -13.54, y: 0.11, vx: -3.3, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  const droppedAndCaught = until(chaseRun, s => s.players[0].respawnTick > 0, 120);
  expect(droppedAndCaught.players[0].respawnTick).toBeGreaterThan(0);

  const homeBase = match(undefined, caverns.id);
  homeBase.add('rider', -41, 5.29);
  const h0 = homeBase.sim.readSnapshot();
  const h0State = h0.gameState as PlatformerState;
  const homeRun = match({
    ...h0,
    gameState: {
      ...h0State,
      npcs: {
        ...h0State.npcs!,
        'cavern-stalker': { x: -13.54, y: 0.11, vx: -3.3, vy: 0, facing: -1 },
      },
    },
  }, caverns.id);
  const returnedHome = until(
    homeRun,
    s => {
      const n = (s.gameState as PlatformerState).npcs!['cavern-stalker'];
      return Math.abs(n.x - (-22)) < 4.5 && Math.abs(n.y - 1.8) < 0.4;
    },
    140,
  );
  expect((returnedHome.gameState as PlatformerState).npcs!['cavern-stalker'].y).toBeCloseTo(1.8, 1);

  // 2. Real-Rapier tap-to-move from Gatekeeper crown-perch directly to east-catwalk & west-catwalk
  // jumps cleanly across the gap without dropping to the chamber floor / bounce pad.
  for (const tap of [{ x: 6.85, y: 1.15 }, { x: 6.85, y: 0.7 }, { x: -6.85, y: 1.15 }]) {
    const g = match(undefined, gatekeeper.id);
    g.add('rider', tap.x > 0 ? 2.3 : -2.3, -1.85);
    g.advance(6);
    const res = playTap(g, tap, 45);
    const end = res.frames.at(-1)!.players[0];
    const maxY = Math.max(...res.frames.map(f => f.players[0].y));
    expect(end.x, JSON.stringify({ tap, route: res.route, end })).toBeCloseTo(tap.x, 0);
    expect(end.y, JSON.stringify({ tap, route: res.route, end })).toBeLessThan(1.4);
    expect(maxY, JSON.stringify({ tap, route: res.route, maxY })).toBeLessThan(2.0);
  }
});
