import { describe, expect, it, vi } from 'vitest';
import { SnapshotDecoder, SnapshotEncoder } from '../net/snapshotCodec';
import { promotionRoster } from '../net/promotionRoster';
import { createDefaultRuleset } from './defaultRules';
import type { EngineCheckpoint, EngineCommand, EngineEvent, EngineSnapshot } from './protocol';

describe('worker checkpoint export and hydration during active combat', () => {
  it('preserves live projectiles, active charges, and NPC AI configuration across checkpoint restore', async () => {
    const events: EngineEvent[] = [];
    const listeners: Array<(event: MessageEvent<EngineCommand>) => void> = [];
    const fakeSelf = Object.assign(Object.create(globalThis) as Record<string, unknown>, {
      postMessage: (message: EngineEvent) => {
        events.push(message);
      },
      addEventListener: (_type: string, listener: (event: MessageEvent<EngineCommand>) => void) => {
        listeners.push(listener);
      },
    });

    const originalSelf = globalThis.self;
    vi.stubGlobal('self', fakeSelf);
    try {
      await import('./worker');
      const send = (command: EngineCommand) => {
        for (const listener of listeners) {
          listener({ data: command } as MessageEvent<EngineCommand>);
        }
      };

      const rules = createDefaultRuleset();
      rules.obstacles = [];
      const projectileAbilityIndex = rules.loadout.abilityIds.findIndex((id) => {
        const ability = rules.abilities.find((a) => a.id === id);
        return ability?.shape === 'projectile' && !ability.charge;
      });
      const chargeAbilityIndex = rules.loadout.abilityIds.findIndex((id) => {
        const ability = rules.abilities.find((a) => a.id === id);
        return Boolean(ability?.charge);
      });
      const slash = rules.abilities.find(ability => ability.id === 'arc-slash');
      if (slash?.shape !== 'melee') throw new Error('Expected melee in default loadout');
      slash.windupTicks = 60;
      const meleeSlot = rules.loadout.abilityIds.indexOf(slash.id);
      expect(meleeSlot).toBeGreaterThanOrEqual(0);
      expect(projectileAbilityIndex).toBeGreaterThanOrEqual(0);
      expect(chargeAbilityIndex).toBeGreaterThanOrEqual(0);

      send({ type: 'export-checkpoint' });
      await vi.waitFor(() => expect(events).toContainEqual({ type: 'checkpoint-error', message: 'Cannot export checkpoint before engine initialization' }));
      send({ type: 'init', ruleset: rules, seed: 424242 });
      await vi.waitFor(() => expect(events.some((e) => e.type === 'ready')).toBe(true), { timeout: 5_000 });

      const seekerArchetype = rules.npcs.archetypes.find((a) => a.behavior.mode === 'seek') ?? rules.npcs.archetypes[0];
      send({
        type: 'add-player',
        player: { playerId: 'p1', peerId: 'peer-shooter', displayName: 'Shooter', hue: 140, local: false, team: 'players', spawnPoint: { x: -4, y: 0 } },
      });
      send({
        type: 'add-player',
        player: {
          playerId: 'p2',
          peerId: 'peer-target',
          displayName: 'Target',
          hue: 20,
          local: false,
          team: 'hostile',
          spawnPoint: { x: 4, y: 0 },
        },
      });
      send({
        type: 'add-player',
        player: {
          playerId: 'session-npc-bot1',
          displayName: seekerArchetype.name,
          hue: seekerArchetype.hue,
          local: false,
          role: 'npc',
          team: 'hostile',
          spawnPoint: { x: 0, y: 3 },
          npc: {
            archetypeId: seekerArchetype.id,
            team: 'hostile',
            hpMultiplier: seekerArchetype.hpMultiplier,
            speedMultiplier: Math.max(0.8, seekerArchetype.speedMultiplier),
            loadoutAbilityIds: seekerArchetype.loadout.abilityIds.slice(),
            behavior: { ...seekerArchetype.behavior, mode: 'seek', aggroRange: 20, preferredRange: 0.5 },
            casting: { ...seekerArchetype.casting },
          },
        },
      });

      // Fire a live projectile from p1 and begin a charge on p2.
      send({ type: 'set-player-latency', playerId: 'p1', rttMs: 84 });
      send({
        type: 'input',
        playerId: 'p1',
        input: {
          sequence: 1,
          moveX: 0,
          moveY: 0,
          aimDx: 1,
          aimDy: 0,
          castSlots: [projectileAbilityIndex, meleeSlot],
          slotPresses: [],
          slotReleases: [],
          sampledAtMs: 10,
        },
      });
      send({
        type: 'input',
        playerId: 'p2',
        input: {
          sequence: 1,
          moveX: 0,
          moveY: 0,
          aimDx: -1,
          aimDy: 0,
          castSlots: [],
          slotPresses: [chargeAbilityIndex],
          slotReleases: [],
          sampledAtMs: 10,
        },
      });

      // Wait until at least one snapshot shows the active projectile in flight.
      let beforeSnap: EngineSnapshot | undefined;
      await vi.waitFor(() => {
        beforeSnap = [...events].reverse().find((e): e is Extract<EngineEvent, { type: 'snapshot' }> =>
          e.type === 'snapshot' && e.snapshot.projectiles.length >= 1,
        )?.snapshot;
        expect(beforeSnap).toBeDefined();
      }, { timeout: 3_000 });

      send({ type: 'set-paused', paused: true });
      events.length = 0;
      send({ type: 'export-checkpoint' });
      let checkpoint: EngineCheckpoint | undefined;
      await vi.waitFor(() => {
        checkpoint = events.find((e): e is Extract<EngineEvent, { type: 'checkpoint' }> => e.type === 'checkpoint')?.checkpoint;
        expect(checkpoint).toBeDefined();
      }, { timeout: 2_000 });

      expect(checkpoint!.projectiles!.length).toBeGreaterThanOrEqual(1);
      expect(checkpoint!.npcConfigs!['session-npc-bot1']).toBeDefined();
      expect(checkpoint!.rngState).toBe(424242);
      expect(checkpoint!.snapshot.rngState).toBe(424242);
      expect(checkpoint!.snapshot.gameId).toBe('arena-classic');
      expect(checkpoint!.setup?.gameId).toBe('arena-classic');
      const projBeforeX = checkpoint!.projectiles![0].x;
      const npcBefore = checkpoint!.snapshot.players.find((p) => p.playerId === 'session-npc-bot1')!;

      // 1. Restore from full exported checkpoint at the exact same tick.
      events.length = 0;
      send({ type: 'restore-checkpoint', checkpoint: checkpoint!, localPlayerId: 'p2' });
      let restoredSnap: EngineSnapshot | undefined;
      await vi.waitFor(() => {
        restoredSnap = events.find((e): e is Extract<EngineEvent, { type: 'snapshot' }> => e.type === 'snapshot')?.snapshot;
        expect(restoredSnap).toBeDefined();
      }, { timeout: 2_000 });

      expect(restoredSnap!.tick).toBe(checkpoint!.tick);
      expect(restoredSnap!.rngState).toBe(checkpoint!.rngState);
      expect(restoredSnap!.gameId).toBe('arena-classic');
      expect(restoredSnap!.projectiles.length).toBe(checkpoint!.projectiles!.length);
      expect(restoredSnap!.players.find((p) => p.playerId === 'p2')?.charging).toBeDefined();

      // Let simulation tick forward: projectile must advance right and NPC AI must actively steer toward p1!
      await vi.waitFor(() => {
        const later = [...events].reverse().find((e): e is Extract<EngineEvent, { type: 'snapshot' }> =>
          e.type === 'snapshot' && e.snapshot.tick >= checkpoint!.tick + 4,
        )?.snapshot;
        expect(later).toBeDefined();
        const laterProj = later!.projectiles.find((p) => p.projectileId === checkpoint!.projectiles![0].projectileId);
        if (laterProj) {
          expect(laterProj.x).toBeGreaterThan(projBeforeX);
        }
        const laterNpc = later!.players.find((p) => p.playerId === 'session-npc-bot1')!;
        expect(Math.hypot(laterNpc.x - npcBefore.x, laterNpc.y - npcBefore.y)).toBeGreaterThan(0.05);
      }, { timeout: 3_000 });

      // A promotion receives a wire snapshot; the separate roster update may still be in flight.
      const sender = new SnapshotEncoder(rules.arena, 60, 4, 3);
      const receiver = new SnapshotDecoder(rules.arena, 3);
      const packets = sender.encode(checkpoint!.snapshot);
      let wireSnapshot: EngineSnapshot | undefined;
      for (const packet of packets.reverse()) {
        wireSnapshot = receiver.receive(packet.buffer as ArrayBuffer).snapshot ?? wireSnapshot;
      }
      expect(wireSnapshot).toBeDefined();
      expect(wireSnapshot!.rngState).toBe(checkpoint!.snapshot.rngState);
      expect(wireSnapshot!.gameId).toBe('arena-classic');
      const promotion = promotionRoster(wireSnapshot!, 'peer-target', 'p2');
      expect(promotion.restoredPeerPlayers).toEqual({ 'peer-shooter': 'p1', 'peer-target': 'p2' });
      events.length = 0;
      send({
        type: 'restore-checkpoint',
        checkpoint: { version: 1, tick: checkpoint!.tick, ruleset: rules, snapshot: promotion.snapshot },
        localPlayerId: 'p2',
      });
      let fallbackSnap: EngineSnapshot | undefined;
      await vi.waitFor(() => {
        fallbackSnap = events.find((e): e is Extract<EngineEvent, { type: 'snapshot' }> => e.type === 'snapshot')?.snapshot;
        expect(fallbackSnap).toBeDefined();
      }, { timeout: 2_000 });
      expect(fallbackSnap!.rngState).toBe(wireSnapshot!.rngState);
      expect(fallbackSnap!.gameId).toBe('arena-classic');
      expect(fallbackSnap!.projectiles[0].flight?.ageTicks).toBeGreaterThan(0);
      expect(fallbackSnap!.projectiles[0].flight?.rewindTicks).toBeGreaterThan(0);
      expect(fallbackSnap!.combat?.rewind?.frames[0].tick).toBe(checkpoint!.snapshot.combat!.rewind!.frames[0].tick);
      expect(fallbackSnap!.projectiles[0].flight).toEqual(checkpoint!.snapshot.projectiles[0].flight);
      expect(fallbackSnap!.combat?.melees).toHaveLength(1);
      expect(fallbackSnap!.combat?.melees).toEqual(checkpoint!.snapshot.combat?.melees);

      const lastTick = structuredClone(promotion.snapshot);
      const shot = lastTick.projectiles[0];
      const ability = rules.abilities.find(entry => entry.id === shot.abilityId);
      if (ability?.shape !== 'projectile' || !shot.flight) throw new Error('Expected projectile flight');
      Object.assign(shot.flight, { ageTicks: ability.lifetimeTicks - 1, damage: ability.damage * 1.5, hitBodies: ['already-hit'] });
      events.length = 0;
      send({ type: 'restore-checkpoint', checkpoint: { version: 1, tick: lastTick.tick, ruleset: rules, snapshot: lastTick } });
      await vi.waitFor(() => {
        const snapshots = events.filter(event => event.type === 'snapshot').map(event => event.snapshot);
        expect(snapshots[0].projectiles[0].flight).toEqual(shot.flight);
        const next = snapshots.find(snapshot => snapshot.tick === lastTick.tick + 1);
        expect(next).toBeDefined();
        expect(next!.projectiles.some(projectile => projectile.projectileId === shot.projectileId)).toBe(false);
      });
    } finally {
      for (const listener of listeners) {
        listener({ data: { type: 'stop' } } as MessageEvent<EngineCommand>);
      }
      vi.stubGlobal('self', originalSelf);
    }
  });
});
