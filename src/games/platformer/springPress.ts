import type RAPIER from '@dimforge/rapier2d-compat';
import type { GameInitContext, GameRapierContactForceEvent } from '../types';
import type { SpringPress } from './levelSchema';

export type PressMotion = { y: number; vy: number };
export type PressStates = Record<string, PressMotion>;
type Context = Pick<GameInitContext, 'world' | 'rapier'>;
const origin = { x: 0, y: 0 };

function anchorAt(press: SpringPress, tick: number) {
  const phase = 2 * Math.PI * (tick % press.cycleTicks) / press.cycleTicks;
  return { x: press.x, y: press.y + press.stroke * (1 - Math.cos(phase)) / 2 };
}

export class GuidedPress {
  private readonly motor: RAPIER.RigidBody;
  private readonly ram: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  constructor(private readonly ctx: Context, readonly spec: SpringPress, tick: number, motion?: PressMotion) {
    const { world, rapier } = ctx;
    const target = anchorAt(spec, tick);
    this.motor = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(target.x, target.y));
    this.ram = world.createRigidBody(rapier.RigidBodyDesc.dynamic().enabledTranslations(false, true).lockRotations()
      .setCanSleep(false).setTranslation(spec.x, motion?.y ?? spec.y).setLinvel(0, motion?.vy ?? 0));
    this.collider = world.createCollider(rapier.ColliderDesc.cuboid(spec.width / 2, spec.height / 2)
      .setActiveEvents(rapier.ActiveEvents.CONTACT_FORCE_EVENTS).setContactForceEventThreshold(spec.impactForce), this.ram);
    world.createImpulseJoint(rapier.JointData.spring(0, 360, 24, origin, origin), this.motor, this.ram, true);
  }
  advance(tick: number) { this.motor.setNextKinematicTranslation(anchorAt(this.spec, tick)); }
  read(): PressMotion { return { y: this.ram.translation().y, vy: this.ram.linvel().y }; }
  reset(tick: number, motion: PressMotion) {
    const anchor = anchorAt(this.spec, tick);
    this.motor.setTranslation(anchor, true);
    this.motor.setNextKinematicTranslation(anchor);
    this.ram.setTranslation({ x: this.spec.x, y: motion.y }, true);
    this.ram.setLinvel({ x: 0, y: motion.vy }, true);
  }
  struck(hit: GameRapierContactForceEvent) {
    return hit.totalForceMagnitude >= this.spec.impactForce &&
      (hit.handleA === this.collider.handle || hit.handleB === this.collider.handle);
  }
  dispose() {
    this.ctx.world.removeRigidBody(this.ram);
    this.ctx.world.removeRigidBody(this.motor);
  }
}
