import RAPIER from '@dimforge/rapier2d-compat';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { initializeRapier } from '../../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../../engine/rapierEvents';
import { createSeededRng } from '../../engine/prng';
import type { EngineSnapshot } from '../../engine/protocol';
import { SnapshotEncoder, SnapshotDecoder } from '../../net/snapshotCodec';
import { SnapshotSmoother } from '../../net/snapshotSmoothing';
import { platformer } from './descriptor';
import { platformerModule } from '.';
import { floodgate } from './levels/floodgate';
import { ferryX, validatePlatformerLevel } from './levelSchema';
import type { PlatformerState } from './state';
import { createPlatformerPredictor } from './predictor';
import { alignRemoteRiderX } from './render';

const cleanup: (() => void)[] = [];
beforeAll(initializeRapier);
afterEach(() => { for (const free of cleanup.splice(0)) free(); });

function match(restored?: EngineSnapshot) {
  const world = new RAPIER.World({ x: 0, y: 0 });
  const queue = new RAPIER.EventQueue(true);
  cleanup.push(() => { queue.free(); world.free(); });
  world.timestep = 1 / platformer.tickRate;
  const config = platformer.createDefaultConfig();
  const ctx = { rapier: RAPIER, world, rng: createSeededRng(1), config, tickRate: platformer.tickRate,
    colliders: new ColliderMetadataRegistry(), notice() {} };
  const setup = { gameId: platformer.id, version: 1, config };
  const sim = restored ? platformerModule.restoreCheckpoint(ctx, { version: 1, tick: restored.tick, setup, snapshot: restored }) : platformerModule.init(ctx);
  let seq = 0;
  return { sim, add(id: string, x: number, y: number) {
    sim.addPlayer({ playerId: id, peerId: id, displayName: id, local: true, hue: 23, spawnPoint: { x, y } });
  }, input(id: string, moveX: number, jump = false) {
    sim.submitInput(id, { sequence: ++seq, moveX, moveY: 0, aimDx: 1, aimDy: 0, sampledAtMs: 0,
      castSlots: [], slotPresses: jump ? [0] : [], slotReleases: [] });
  }, advance(n: number) {
    for (let i = 0; i < n; i++) { sim.beforePhysics?.(); world.step(queue); sim.step(drainRapierEvents(world, queue)); }
    return sim.readSnapshot();
  } };
}

it('validates entity references, rotated geometry and the whole ferry route', () => {
  expect(() => validatePlatformerLevel(floodgate)).not.toThrow();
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
  const smoother = new SnapshotSmoother({ tickRate: platformer.tickRate }, 'keeper');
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
