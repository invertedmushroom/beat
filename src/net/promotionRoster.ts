import type { EngineSnapshot, PlayerSnapshot } from '../engine/protocol';

export function promotionRoster(snapshot: EngineSnapshot, localPeerId: string, localPlayerId: string, departedHostPeerId?: string) {
  const owners = new Map<string, string>();
  const sequences = new Map<string, number>();
  const players: PlayerSnapshot[] = [];
  for (const actor of snapshot.players) {
    if (actor.role !== 'player') {
      players.push(actor);
      continue;
    }
    const peerId = actor.playerId === localPlayerId ? localPeerId : actor.peerId;
    if (!peerId || peerId === departedHostPeerId || owners.has(peerId) || sequences.has(actor.playerId)) continue;
    if (peerId === localPeerId && actor.playerId !== localPlayerId) continue;
    owners.set(peerId, actor.playerId);
    sequences.set(actor.playerId, actor.lastInputSequence);
    players.push({ ...actor, peerId });
  }
  return { snapshot: { ...snapshot, players }, restoredPeerPlayers: Object.fromEntries(owners), restoredPlayerSequences: Object.fromEntries(sequences) };
}
