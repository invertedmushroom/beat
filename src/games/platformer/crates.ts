import type RAPIER from '@dimforge/rapier2d-compat';
import type { WorldBounds } from '../../render/camera';
import type { GameInitContext } from '../types';
import type { CrateSpec, Rect } from './levelSchema';
import type { CrateState, CrateStates } from './state';

type Context = Pick<GameInitContext, 'world' | 'rapier'>;
const CRATE_GRAVITY = 28;
const CRATE_MAX_FALL = 16;
const CRATE_MAX_SPEED = 20;

export class CrateBody {
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  heldBy: string | undefined;
  private ignoreRiderId: string | undefined;
  private ignoreRiderUntil = -10;

  constructor(private readonly ctx: Context, readonly spec: CrateSpec, restored?: CrateState) {
    const { world, rapier } = ctx;
    const x = restored?.x ?? spec.x;
    const y = restored?.y ?? spec.y;
    this.heldBy = restored?.heldBy;
    this.body = world.createRigidBody(
      rapier.RigidBodyDesc.dynamic()
        .lockRotations()
        .setCanSleep(false)
        .setLinearDamping(0.35)
        .setTranslation(x, y)
        .setLinvel(restored?.vx ?? 0, restored?.vy ?? 0),
    );
    this.collider = world.createCollider(
      rapier.ColliderDesc.cuboid(spec.width / 2, spec.height / 2)
        .setFriction(0.85)
        .setRestitution(0.06)
        .setDensity(spec.mass ?? 1.5)
        .setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL)
        .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS),
      this.body,
    );
    if (this.heldBy) this.collider.setEnabled(false);
  }

  read(): CrateState {
    const p = this.body.translation();
    const v = this.body.linvel();
    return {
      x: p.x,
      y: p.y,
      vx: v.x,
      vy: v.y,
      ...(this.heldBy ? { heldBy: this.heldBy } : {}),
    };
  }

  reset(state: CrateState) {
    this.heldBy = state.heldBy;
    this.ignoreRiderId = undefined;
    this.ignoreRiderUntil = -10;
    this.collider.setEnabled(!this.heldBy);
    this.body.setTranslation({ x: state.x, y: state.y }, true);
    this.body.setLinvel({ x: state.vx, y: state.vy }, true);
  }

  setHeld(playerId: string | undefined, pos?: { x: number; y: number }, vel?: { x: number; y: number }) {
    this.heldBy = playerId;
    this.collider.setEnabled(!playerId);
    if (pos) this.body.setTranslation(pos, true);
    this.body.setLinvel(vel ?? { x: 0, y: 0 }, true);
  }

  followCarrier(x: number, y: number) {
    this.body.setTranslation({ x, y }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
  }

  reelToward(targetX: number, targetY: number, speed: number, dt: number): boolean {
    this.collider.setEnabled(false);
    const pos = this.body.translation();
    const dx = targetX - pos.x;
    const dy = targetY - pos.y;
    const dist = Math.hypot(dx, dy);
    const step = speed * dt;
    if (dist <= Math.max(0.75, step)) {
      this.body.setTranslation({ x: targetX, y: targetY }, true);
      this.body.setLinvel({ x: 0, y: 0 }, true);
      return true;
    }
    this.body.setTranslation({ x: pos.x + (dx / dist) * step, y: pos.y + (dy / dist) * step }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
    return false;
  }

  ignoreRider(riderId: string, untilTick: number) {
    this.ignoreRiderId = riderId;
    this.ignoreRiderUntil = untilTick;
  }

  isIgnoringRider(riderId: string, tick: number): boolean {
    return this.ignoreRiderId === riderId && tick <= this.ignoreRiderUntil;
  }

  pushHorizontal(targetVx: number) {
    if (this.heldBy || !this.collider.isEnabled()) return;
    const v = this.body.linvel();
    const blended = Math.abs(targetVx) > Math.abs(v.x) || targetVx * v.x < 0 ? targetVx : v.x;
    this.body.setLinvel({ x: blended, y: v.y }, true);
  }

  stepFree(dt: number, bounds: WorldBounds, hazards: readonly Rect[], isBeingReeled: boolean) {
    if (this.heldBy || isBeingReeled) return;
    if (!this.collider.isEnabled()) this.collider.setEnabled(true);
    const pos = this.body.translation();
    if (pos.y > bounds.height / 2 + 0.4 || overlapsAny(pos.x, pos.y, this.spec.width, this.spec.height, hazards)) {
      this.respawn();
      return;
    }
    const v = this.body.linvel();
    const groundedLike = Math.abs(v.y) < 0.3;
    const nextVx = groundedLike ? (Math.abs(v.x) < 0.08 ? 0 : v.x * 0.84) : v.x * 0.99;
    const nextVy = Math.min(CRATE_MAX_FALL, v.y + CRATE_GRAVITY * dt);
    this.body.setLinvel({ x: nextVx, y: nextVy }, true);
    this.clampToBounds(bounds);
  }

  clampToBounds(bounds: WorldBounds) {
    const pos = this.body.translation();
    if (!this.heldBy && pos.y > bounds.height / 2 + 0.4) {
      this.respawn();
      return;
    }
    const maxX = bounds.width / 2 - this.spec.width / 2 - 0.05;
    const minY = -bounds.height / 2 + this.spec.height / 2 + 0.05;
    const maxY = bounds.height / 2 - this.spec.height / 2 - 0.05;
    const clampedX = Math.max(-maxX, Math.min(maxX, pos.x));
    const clampedY = this.heldBy
      ? Math.max(minY, Math.min(maxY, pos.y))
      : Math.max(minY, pos.y);
    const v = this.body.linvel();
    let vx = clampedX !== pos.x ? 0 : v.x;
    let vy = clampedY !== pos.y && v.y < 0 ? 0 : v.y;
    const speed = Math.hypot(vx, vy);
    if (speed > CRATE_MAX_SPEED) {
      const scale = CRATE_MAX_SPEED / speed;
      vx *= scale;
      vy *= scale;
    }
    if (clampedX !== pos.x || clampedY !== pos.y) {
      this.body.setTranslation({ x: clampedX, y: clampedY }, true);
    }
    if (vx !== v.x || vy !== v.y) {
      this.body.setLinvel({ x: vx, y: vy }, true);
    }
  }

  respawn() {
    this.heldBy = undefined;
    this.ignoreRiderId = undefined;
    this.ignoreRiderUntil = -10;
    this.collider.setEnabled(true);
    this.body.setTranslation({ x: this.spec.x, y: this.spec.y }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
  }

  overlapsRect(rect: Rect): boolean {
    if (this.heldBy || !this.collider.isEnabled()) return false;
    const pos = this.body.translation();
    return Math.abs(pos.x - rect.x) <= (this.spec.width + rect.width) / 2 + 0.05
      && Math.abs(pos.y - rect.y) <= (this.spec.height + rect.height) / 2 + 0.08;
  }

  dispose() {
    this.ctx.world.removeRigidBody(this.body);
  }
}

export function readCrateStates(crates: ReadonlyMap<string, CrateBody>): { crates?: CrateStates } {
  if (!crates.size) return {};
  return { crates: Object.fromEntries([...crates.entries()].map(([id, crate]) => [id, crate.read()])) };
}

function overlapsAny(x: number, y: number, w: number, h: number, rects: readonly Rect[]): boolean {
  return rects.some(r => Math.abs(x - r.x) < (w + r.width) / 2 && Math.abs(y - r.y) < (h + r.height) / 2);
}
