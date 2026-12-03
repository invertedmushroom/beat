import type { CheckpointMelee, CheckpointProjectile, EngineSnapshot, Ruleset } from './protocol';

type Direction = { dx: number; dy: number };

function legacyDirection(snapshot: EngineSnapshot, ownerId: string): Direction {
  const owner = snapshot.players.find(player => player.playerId === ownerId);
  const length = owner ? Math.hypot(owner.aimDx, owner.aimDy) : 0;
  return owner && length > 0.001 ? { dx: owner.aimDx / length, dy: owner.aimDy / length } : { dx: 1, dy: 0 };
}

export function projectilesFromSnapshot(snapshot: EngineSnapshot, ruleset: Ruleset): CheckpointProjectile[] {
  return snapshot.projectiles.flatMap(shot => {
    const base = ruleset.abilities.find(ability => ability.id === shot.abilityId);
    if (base?.shape !== 'projectile') return [];
    const flight = shot.flight;
    const direction = flight ?? legacyDirection(snapshot, shot.ownerId);
    return [{
      projectileId: shot.projectileId, ownerId: shot.ownerId, x: shot.x, y: shot.y,
      ability: { ...base, color: shot.color, radius: shot.radius, damage: flight?.damage ?? base.damage, range: flight?.range ?? base.range },
      dx: direction.dx, dy: direction.dy, traveled: flight?.traveled ?? 0, ageTicks: flight?.ageTicks ?? 0,
      rewindTicks: flight?.rewindTicks ?? 0, hitBodies: flight?.hitBodies ?? [],
    }];
  });
}

export function meleesFromSnapshot(snapshot: EngineSnapshot, ruleset: Ruleset): CheckpointMelee[] {
  return (snapshot.combat?.melees ?? []).flatMap(swing => {
    const base = ruleset.abilities.find(ability => ability.id === swing.abilityId);
    if (base?.shape !== 'melee') return [];
    return [{
      effectId: swing.effectId, ownerId: swing.ownerId, startedTick: swing.startedTick,
      ability: { ...base, damage: swing.damage, range: swing.range, radius: swing.radius },
      dx: swing.dx, dy: swing.dy, rewindTicks: swing.rewindTicks, hitPlayers: swing.hitPlayers, hitBodies: swing.hitBodies,
    }];
  });
}
