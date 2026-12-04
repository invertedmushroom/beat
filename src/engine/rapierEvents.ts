import type RAPIER from '@dimforge/rapier2d-compat';
import type { ColliderRegistry, GameRapierContactEvent, GameRapierContactForceEvent, GameRapierEvents } from '../games/types';

export type ColliderEntityMeta = Readonly<{
  kind: string;
  id: string;
  tag?: string;
}>;

/**
 * Maps Rapier collider handles to domain entity metadata (players, walls, sensors,
 * moving platforms, switches, dynamic props) so game modules never rely on fragile handle order.
 */
export class ColliderMetadataRegistry<TMeta = ColliderEntityMeta> implements ColliderRegistry<TMeta> {
  private readonly entries = new Map<number, TMeta>();

  register(handle: number, meta: TMeta): void {
    this.entries.set(handle, meta);
  }

  get(handle: number): TMeta | undefined {
    return this.entries.get(handle);
  }

  unregister(handle: number): void {
    this.entries.delete(handle);
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }

  resolvePair(handleA: number, handleB: number): [TMeta | undefined, TMeta | undefined] {
    return [this.entries.get(handleA), this.entries.get(handleB)];
  }
}

/**
 * Drain Rapier's per-step collision and contact-force event queue into plain,
 * deterministic arrays consumed by GameModule.step().
 */
export function drainRapierEvents(world: RAPIER.World, eventQueue: RAPIER.EventQueue): GameRapierEvents {
  const contacts: GameRapierContactEvent[] = [];
  const contactForces: GameRapierContactForceEvent[] = [];

  eventQueue.drainCollisionEvents((handle1: number, handle2: number, started: boolean) => {
    const colliderA = world.getCollider(handle1);
    const colliderB = world.getCollider(handle2);
    const sensor = Boolean(colliderA?.isSensor() || colliderB?.isSensor());
    contacts.push({
      handleA: handle1,
      handleB: handle2,
      started,
      sensor,
    });
  });

  eventQueue.drainContactForceEvents((event) => {
    contactForces.push({
      handleA: event.collider1(),
      handleB: event.collider2(),
      totalForceMagnitude: event.totalForceMagnitude(),
    });
  });

  return { contacts, contactForces };
}
