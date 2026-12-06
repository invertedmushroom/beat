import RAPIER from '@dimforge/rapier2d-compat';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultRuleset } from '../engine/defaultRules';
import { createSeededRng } from '../engine/prng';
import type { EngineSnapshot, PlayerInput, PlayerSnapshot } from '../engine/protocol';
import { initializeRapier } from '../engine/rapier';
import { ColliderMetadataRegistry, drainRapierEvents } from '../engine/rapierEvents';
import { decodeHostMessage, encodeMessage } from '../net/messages';
import { SNAPSHOT_WIRE_VERSION } from '../net/snapshotBinary';
import { SnapshotDecoder, SnapshotEncoder } from '../net/snapshotCodec';
import { SnapshotSmoother } from '../net/snapshotSmoothing';
import { parseReplay, ReplayRecorder, serializeReplay } from '../replay/archive';
import { ReplayPlayer } from '../replay/player';
import { ARENA_CLASSIC_GAME_ID, createArenaClassicSetup } from './arenaClassic/descriptor';
import { createGameClientModule, hashGameSetup, registerGame, resolveGameSetup, resolveSetupOrLegacyRuleset } from './registry';
import type { ClientPredictor } from './types';

function makePlayer(playerId: string, x: number, y: number): PlayerSnapshot {
  return {
    playerId,
    displayName: playerId,
    x,
    y,
    vx: 0,
    vy: 0,
    hue: 150,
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
    lastInputSequence: 1,
  };
}

function makeSnapshot(tick: number, rulesetId: string, extras: Partial<EngineSnapshot> = {}): EngineSnapshot {
  return {
    tick,
    nowMs: tick * 33,
    gameId: ARENA_CLASSIC_GAME_ID,
    rulesetId,
    match: { elapsedTicks: tick, remainingTicks: 1000 - tick, durationTicks: 1000, scoreLimit: 3, finished: false, teams: [] },
    players: [makePlayer('p1', 0, 0)],
    objectives: [],
    projectiles: [],
    physicsBodies: [],
    constraints: [],
    effects: [],
    combatTexts: [],
    mechanicTraces: [],
    aiTraces: [],
    ...extras,
  };
}

describe('Milestone M3: Rapier EventQueue, PRNG handoff, and GameModule seam', () => {
  it('fires real Rapier2D WASM contact start/stop, sensor enter/exit, and contact-force events', async () => {
    await initializeRapier();
    const world = new RAPIER.World({ x: 0, y: 20 });
    world.integrationParameters.dt = 1 / 60;
    const eventQueue = new RAPIER.EventQueue(true);
    const registry = new ColliderMetadataRegistry();

    try {
      // Static floor at y = 4 with contact & contact-force events enabled.
      const floorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 4));
      const floorCollider = world.createCollider(
        RAPIER.ColliderDesc.cuboid(10, 0.5)
          .setRestitution(0.85)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS | RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS),
        floorBody,
      );
      registry.register(floorCollider.handle, { kind: 'floor', id: 'ground' });

      // Sensor trigger band mid-air at y = 1.5.
      const sensorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, 1.5));
      const sensorCollider = world.createCollider(
        RAPIER.ColliderDesc.cuboid(5, 0.25)
          .setSensor(true)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS),
        sensorBody,
      );
      registry.register(sensorCollider.handle, { kind: 'sensor', id: 'midair-gate' });

      // Dynamic ball dropped from y = 0 with collision + contact force reporting.
      const ballBody = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 0).setCcdEnabled(true));
      const ballCollider = world.createCollider(
        RAPIER.ColliderDesc.ball(0.4)
          .setMass(2)
          .setRestitution(0.85)
          .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS | RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS)
          .setContactForceEventThreshold(0.1),
        ballBody,
      );
      registry.register(ballCollider.handle, { kind: 'ball', id: 'hero' });

      let sawSensorEnter = false;
      let sawSensorExit = false;
      let sawSolidStart = false;
      let sawSolidStop = false;
      let maxContactForce = 0;

      for (let step = 0; step < 90; step++) {
        world.step(eventQueue);
        const events = drainRapierEvents(world, eventQueue);
        for (const c of events.contacts) {
          const [metaA, metaB] = registry.resolvePair(c.handleA, c.handleB);
          const ids = [metaA?.id, metaB?.id].sort();
          if (c.sensor && ids[0] === 'hero' && ids[1] === 'midair-gate') {
            if (c.started) sawSensorEnter = true;
            else sawSensorExit = true;
          }
          if (!c.sensor && ids[0] === 'ground' && ids[1] === 'hero') {
            if (c.started) sawSolidStart = true;
            else sawSolidStop = true;
          }
        }
        for (const f of events.contactForces) {
          maxContactForce = Math.max(maxContactForce, f.totalForceMagnitude);
        }
      }

      expect(sawSensorEnter).toBe(true);
      expect(sawSensorExit).toBe(true);
      expect(sawSolidStart).toBe(true);
      expect(sawSolidStop).toBe(true);
      expect(maxContactForce).toBeGreaterThan(0.1);
    } finally {
      eventQueue.free();
      world.free();
    }
  });

  it('preserves bit-exact PRNG continuation across a wire v4 keyframe -> delta handoff', () => {
    const rules = createDefaultRuleset();
    const originalRng = createSeededRng(424242);
    const encoder = new SnapshotEncoder(rules.arena, 60, SNAPSHOT_WIRE_VERSION, 1n);
    const decoder = new SnapshotDecoder(rules.arena, 1n, SNAPSHOT_WIRE_VERSION);

    // 1. Send wire v4 keyframe at tick 1 with initial PRNG state and acknowledge it.
    const keySnap = makeSnapshot(1, rules.id, { rngState: originalRng.state() });
    const keyPackets = encoder.encode(keySnap);
    let decodedKey: EngineSnapshot | undefined;
    for (const pkt of keyPackets) decodedKey = decoder.receive(pkt.buffer as ArrayBuffer).snapshot ?? decodedKey;
    expect(decodedKey?.tick).toBe(1);
    expect(decodedKey?.rngState).toBe(originalRng.state());
    expect(encoder.acknowledge(1)).toBe(true);

    // 2. Advance the seeded generator and emit a v4 delta against baseline tick 1.
    for (let i = 0; i < 7; i++) originalRng.next();
    const deltaSnap = makeSnapshot(2, rules.id, {
      rngState: originalRng.state(),
      events: [{ id: 1, tick: 2, kind: 'jump', x: 1.5, y: -0.5, actorId: 'p1', color: '#ffe66d', scale: 1 }],
    });
    deltaSnap.players[0].anim = { clip: 'jump', startTick: 2, flipX: true };

    const deltaPackets = encoder.encode(deltaSnap);
    // Confirm this frame is a delta referencing tick 1 (not a keyframe).
    expect(new DataView(deltaPackets[0].buffer).getUint32(8)).toBe(1);

    let decodedDelta: EngineSnapshot | undefined;
    for (const pkt of deltaPackets) decodedDelta = decoder.receive(pkt.buffer as ArrayBuffer).snapshot ?? decodedDelta;
    expect(decodedDelta?.tick).toBe(2);
    expect(decodedDelta?.rngState).toBe(originalRng.state());
    expect(decodedDelta?.players[0].anim).toEqual({ clip: 'jump', startTick: 2, flipX: true });
    expect(decodedDelta?.events).toHaveLength(1);
    expect(decodedDelta?.events?.[0].kind).toBe('jump');

    // Compare the next draws from two generators across the decoded delta.
    const expectedDraws = Array.from({ length: 10 }, () => originalRng.next());
    const successorRng = createSeededRng(999);
    successorRng.setState(decodedDelta!.rngState!);
    const successorDraws = Array.from({ length: 10 }, () => successorRng.next());
    expect(successorDraws).toEqual(expectedDraws);
  });

  it('validates match setup through the game registry, welcome messages, and .beat replay archives', async () => {
    const rules = createDefaultRuleset();
    const setup = createArenaClassicSetup(rules);
    expect(resolveGameSetup(setup)).toEqual(setup);
    expect(resolveSetupOrLegacyRuleset(undefined, rules)).toEqual(setup);
    expect(() => resolveGameSetup({ gameId: 'missing-game', version: 1, config: {} })).toThrow(/Unknown game/);
    expect(() => resolveGameSetup({ gameId: ARENA_CLASSIC_GAME_ID, version: 99, config: rules })).toThrow(/Unsupported game version/);

    const hashA = await hashGameSetup(setup);
    const hashB = await hashGameSetup(createArenaClassicSetup(structuredClone(rules)));
    expect(hashA).toBe(hashB);

    const clientMod = createGameClientModule(setup);
    expect(clientMod.id).toBe(ARENA_CLASSIC_GAME_ID);
    expect(clientMod.worldBounds).toEqual(rules.arena);

    // Welcome control message validates explicit setup and rejects unknown games.
    const room = {
      roomId: 'r1', hostPeerId: 'h1', name: 'Arena', gameId: setup.gameId, gameVersion: setup.version, rulesetId: rules.id, rulesetHash: 'rh', contentHash: hashA,
      mapBundleId: rules.mapBundleId, playerCount: 1, maxPlayers: 4, transport: 'webrtc' as const, status: 'open' as const,
      createdAt: 1, lastHeartbeat: 1,
    };
    const wire = encodeMessage({
      type: 'welcome', playerId: 'p1', room, ruleset: rules, setup, snapshotWireVersion: SNAPSHOT_WIRE_VERSION,
    });
    const validWelcome = decodeHostMessage(wire);
    expect(validWelcome?.type).toBe('welcome');
    expect(JSON.parse(wire)).not.toHaveProperty('ruleset');
    expect(decodeHostMessage(JSON.stringify({ ...JSON.parse(wire), ruleset: { ...rules, name: 'Conflicting rules' } }))).toBeUndefined();
    const badWelcome = decodeHostMessage(JSON.stringify({
      type: 'welcome', playerId: 'p1', room, ruleset: rules,
      setup: { gameId: 'nonexistent', version: 1, config: {} },
      snapshotWireVersion: SNAPSHOT_WIRE_VERSION,
    }));
    expect(badWelcome).toBeUndefined();

    // Replay archive preserves setup, anim state, and presentation events cleanly.
    const recorder = new ReplayRecorder({ version: 1, ruleset: rules, setup, source: 'solo', recordedAt: 123 });
    const s1 = makeSnapshot(1, rules.id, {
      rngState: 777,
      events: [{ id: 1, tick: 1, kind: 'dash', x: 2, y: 0, actorId: 'p1' }],
    });
    s1.players[0].anim = { clip: 'run', startTick: 1, flipX: false };
    recorder.record(s1);
    const parsed = parseReplay(serializeReplay(recorder.clip()!).buffer);
    expect(parsed.metadata.setup).toEqual(setup);
    const replaySnapshot = new ReplayPlayer(parsed).frame(0).snapshot;
    expect(replaySnapshot.players[0].anim).toEqual(s1.players[0].anim);
    expect(replaySnapshot.events?.[0]).toMatchObject({ id: 1, tick: 1, kind: 'dash' });
  });

  it('joins and replays a level-only game using its own tick rate and world bounds', () => {
    const id = 'wide-replay-test';
    const bounds = { width: 200, height: 100 };
    const tickRate = 60;
    const config = { levelId: 'bridge' };
    registerGame({
      id, name: 'Bridge', version: 1, tickRate, maxPlayers: 4, worldBounds: bounds, camera: { mode: 'fit-world' },
      createDefaultConfig: () => config, resolveWorldBounds: () => bounds,
      validateConfig(raw) {
        if (!raw || typeof raw !== 'object' || !('levelId' in raw) || raw.levelId !== 'bridge') throw new Error('Unknown level');
        return { levelId: raw.levelId };
      },
    },
      () => ({ id, version: 1, camera: { mode: 'fit-world' }, worldBounds: bounds, render() {} }));
    const setup = resolveGameSetup({ gameId: id, version: 1, config });
    const welcome = encodeMessage({ type: 'welcome', setup, playerId: 'p1', snapshotWireVersion: SNAPSHOT_WIRE_VERSION,
      room: { roomId: 'r1', hostPeerId: 'h1', name: 'Bridge', gameId: id, gameVersion: 1, rulesetId: id, rulesetHash: '', contentHash: 'hash',
        mapBundleId: 'bridge', playerCount: 1, maxPlayers: 4, transport: 'webrtc', status: 'open', createdAt: 1, lastHeartbeat: 1 } });
    expect(JSON.parse(welcome)).not.toHaveProperty('ruleset');
    expect(decodeHostMessage(welcome)).toMatchObject({ type: 'welcome', setup });
    const recorder = new ReplayRecorder({ version: 1, setup, source: 'client', localPlayerId: 'p1', recordedAt: 0 });
    expect(() => recorder.record(makeSnapshot(1, id))).toThrow(/game/);
    for (const tick of [1, 3, 5, 7]) {
      recorder.record(makeSnapshot(tick, id, { gameId: id, players: [makePlayer('p1', 60 + tick, 30)] }), {
        predictedPosition: { x: 65 + tick, y: 30 }, pendingInputs: 1, predictionError: 1, snapCorrections: 0,
      });
    }
    const clip = parseReplay(serializeReplay(recorder.clip()!).buffer);
    expect(clip.metadata.setup).toEqual(setup);
    expect(clip.metadata.ruleset).toBeUndefined();
    expect(clip.durationMs).toBe(100);
    const replay = new ReplayPlayer(clip);
    replay.seek(50);
    expect(replay.frame(0).snapshot.players[0].x).toBeCloseTo(64, 2);
    replay.seek(clip.durationMs);
    expect(replay.frame(0).snapshot.players[0].x).toBeCloseTo(67, 2);
    replay.seek(0);
    const first = replay.frame(0);
    expect(first.snapshot.players[0].x).toBeCloseTo(61, 2);
    expect(first.predictionGhost?.x).toBeCloseTo(66, 2);
  });

  it('retains the authoritative local position when the custom predictor is loading or only predicts remote players', async () => {
    const rules = createDefaultRuleset();
    const smoother = new SnapshotSmoother(rules.tickRate, 'p1', { createClientPredictor: async () => ({ destroy: vi.fn() }) });
    const pending = { sequence: 2, sampledAtMs: 1, moveX: 1, moveY: 0, aimDx: 1, aimDy: 0, castSlots: [], slotPresses: [], slotReleases: [] };
    try {
      smoother.pushAuthoritative(makeSnapshot(0, rules.id), 0);
      expect(smoother.render(0, [pending])!.players[0].x).toBe(0);
      await smoother.ready;
      expect(smoother.render(33, [pending])!.players[0].x).toBe(0);
    } finally { smoother.destroy(); }
  });

  it('delegates local and remote prediction to an optional per-game ClientPredictor in SnapshotSmoother', async () => {
    const rules = createDefaultRuleset();
    const predictLocalPlayer = vi.fn((auth: PlayerSnapshot, _pending: readonly PlayerInput[], _dt: number) => ({
      x: auth.x + 1.25,
      y: auth.y,
      vx: 5,
      vy: 0,
      aimDx: 1,
      aimDy: 0,
      facingDx: 1,
      facingDy: 0,
    }));
    const predictRemotePlayer = vi.fn((player: PlayerSnapshot, sec: number) => ({
      x: player.x + sec * 4,
      y: player.y,
      vx: 4,
      vy: 0,
    }));
    const destroy = vi.fn();
    const predictor: ClientPredictor = { predictLocalPlayer, predictRemotePlayer, destroy };

    const smoother = new SnapshotSmoother(rules.tickRate, 'p1', { createClientPredictor: async () => predictor });
    await smoother.ready;
    smoother.pushAuthoritative(makeSnapshot(1, rules.id, { players: [makePlayer('p1', 0, 0), makePlayer('p2', 2, 0)] }), 0);
    smoother.pushAuthoritative(makeSnapshot(2, rules.id, { players: [makePlayer('p1', 0.2, 0), makePlayer('p2', 2.2, 0)] }), 33);

    const rendered = smoother.render(233, [])!;
    expect(predictLocalPlayer).toHaveBeenCalled();
    expect(predictRemotePlayer).toHaveBeenCalled();
    expect(rendered.players.find((p) => p.playerId === 'p1')?.x).toBeCloseTo(1.45, 4);
    expect(rendered.players.find((p) => p.playerId === 'p2')?.x).toBeGreaterThan(2.2);

    smoother.destroy();
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
