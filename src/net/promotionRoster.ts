import type { EngineSnapshot, PlayerSnapshot } from '../engine/protocol';

function withoutDepartedHost(snapshot: EngineSnapshot, peerId: string, localPlayerId: string): EngineSnapshot {
  const removedPlayers = new Set(snapshot.players
    .filter(actor => actor.role === 'player' && actor.peerId === peerId && actor.playerId !== localPlayerId)
    .map(actor => actor.playerId));
  if (!removedPlayers.size) return snapshot;
  const hasDepartedOwner = (entity: { ownerId?: string }) => entity.ownerId !== undefined && removedPlayers.has(entity.ownerId);
  const removedBodies = new Set(snapshot.physicsBodies.filter(hasDepartedOwner).map(body => body.bodyId));
  return {
    ...snapshot,
    players: snapshot.players.filter(actor => !removedPlayers.has(actor.playerId)),
    physicsBodies: snapshot.physicsBodies.filter(body => !removedBodies.has(body.bodyId)),
    constraints: snapshot.constraints.filter(joint => !hasDepartedOwner(joint) && !removedPlayers.has(joint.targetId) &&
      (joint.anchorBodyId === undefined || !removedBodies.has(joint.anchorBodyId))),
  };
}

export function promotionRoster(snapshot: EngineSnapshot, localPeerId: string, localPlayerId: string, departedHostPeerId?: string) {
  const checkpoint = departedHostPeerId ? withoutDepartedHost(snapshot, departedHostPeerId, localPlayerId) : snapshot;
  const owners = new Map<string, string>();
  const sequences = new Map<string, number>();
  const players: PlayerSnapshot[] = [];
  for (const actor of checkpoint.players) {
    if (actor.role !== 'player') {
      players.push(actor);
      continue;
    }
    const peerId = actor.playerId === localPlayerId ? localPeerId : actor.peerId;
    if (!peerId || owners.has(peerId) || sequences.has(actor.playerId)) continue;
    if (peerId === localPeerId && actor.playerId !== localPlayerId) continue;
    owners.set(peerId, actor.playerId);
    sequences.set(actor.playerId, actor.lastInputSequence);
    players.push({ ...actor, peerId });
  }
  return { snapshot: { ...checkpoint, players }, restoredPeerPlayers: Object.fromEntries(owners), restoredPlayerSequences: Object.fromEntries(sequences) };
}
