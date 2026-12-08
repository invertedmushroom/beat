import { solveInterceptLead } from '../../engine/contextSteering';
import type { BossSpec } from './levelSchema';
import type { TargetPose } from './npcs';
import type { BoltState, BossActionState, BossState } from './state';

export type BossCueKind = 'bossIntro' | 'bossSlam' | 'bossHit' | 'bossDefeat' | 'boltFire';
export type BossCue = { kind: BossCueKind; x: number; y: number };
export type BossAttackKind = 'volley' | 'charge' | 'leap';

const BOSS_GRAVITY = 30;
const SLAM_GRAVITY = 40;
const SHOCKWAVE_SPEED = 8.4;
const SHOCKWAVE_LIFETIME = 72;
const VOLLEY_LIFETIME = 78;

export function phaseForHp(hp: number, maxHp: number): 1 | 2 | 3 {
  if (hp <= Math.max(1, Math.ceil(maxHp / 3))) return 3;
  if (hp <= Math.max(2, Math.ceil((maxHp * 2) / 3))) return 2;
  return 1;
}

export function plannedBossAttack(phase: 1 | 2 | 3, attackIndex: number): BossAttackKind {
  if (phase === 1) return attackIndex % 2 === 0 ? 'volley' : 'leap';
  if (phase === 2) return (['volley', 'charge', 'leap'] as const)[attackIndex % 3];
  return (['leap', 'leap', 'charge', 'volley'] as const)[attackIndex % 4];
}

export class GatekeeperBoss {
  x: number;
  y: number;
  vx: number;
  vy: number;
  facing: -1 | 1;
  hp: number;
  readonly maxHp: number;
  phase: 1 | 2 | 3;
  state: BossActionState;
  stateUntil: number;
  invulnUntil: number | undefined;
  attackIndex: number;
  aimDx: number;
  aimDy: number;
  targetX: number;
  private readonly floorY: number;

  constructor(readonly spec: BossSpec, restored?: BossState) {
    this.floorY = spec.y;
    this.maxHp = spec.maxHp;
    this.x = restored?.x ?? spec.x;
    this.y = restored?.y ?? spec.y;
    this.vx = restored?.vx ?? 0;
    this.vy = restored?.vy ?? 0;
    this.facing = restored?.facing ?? -1;
    this.hp = restored?.hp ?? spec.maxHp;
    this.phase = restored?.phase ?? phaseForHp(this.hp, spec.maxHp);
    this.state = restored?.state ?? 'dormant';
    this.stateUntil = restored?.stateUntil ?? 0;
    this.invulnUntil = restored?.invulnUntil;
    this.attackIndex = restored?.attackIndex ?? 0;
    this.aimDx = restored?.aimDx ?? this.facing;
    this.aimDy = restored?.aimDy ?? 0;
    this.targetX = restored?.targetX ?? spec.x;
  }

  get halfW(): number { return this.spec.width / 2; }
  get halfH(): number { return this.spec.height / 2; }

  private minX(): number { return this.spec.arenaMinX + this.halfW; }
  private maxX(): number { return this.spec.arenaMaxX - this.halfW; }

  isActive(): boolean {
    return this.state !== 'dormant' && this.state !== 'defeated';
  }

  isHarmless(): boolean {
    return this.state === 'dormant' || this.state === 'intro' || this.state === 'vulnerable' || this.state === 'hurt' || this.state === 'defeated';
  }

  isVulnerableToStomp(): boolean {
    return this.state === 'vulnerable';
  }

  canTakeDamage(tick: number): boolean {
    return this.state !== 'dormant'
      && this.state !== 'intro'
      && this.state !== 'defeated'
      && (this.invulnUntil === undefined || tick >= this.invulnUntil);
  }

  applyDamage(tick: number, knockDir: number, emitCue: (cue: BossCue) => void): boolean {
    if (!this.canTakeDamage(tick)) return false;
    this.hp = Math.max(0, this.hp - 1);
    this.invulnUntil = tick + 34;
    if (this.hp <= 0) {
      this.state = 'defeated';
      this.vx = 0;
      this.vy = Math.max(0, this.vy);
      this.stateUntil = tick + 60;
      emitCue({ kind: 'bossDefeat', x: this.x, y: this.y });
      return true;
    }
    this.phase = phaseForHp(this.hp, this.maxHp);
    this.state = 'hurt';
    this.stateUntil = tick + 22;
    this.vx = (knockDir || -this.facing) * 3.5;
    this.vy = Math.min(this.vy, -3.2);
    emitCue({ kind: 'bossHit', x: this.x, y: this.y - this.halfH * 0.4 });
    return true;
  }

  step(
    tick: number,
    dt: number,
    riders: readonly TargetPose[],
    spawnBolt: (bolt: Omit<BoltState, 'id'>) => void,
    emitCue: (cue: BossCue) => void,
  ): { defeatedSwitch?: string } {
    if (this.invulnUntil !== undefined && tick >= this.invulnUntil) {
      this.invulnUntil = undefined;
    }

    const target = nearestRider(this.x, this.y, riders);
    if (this.state === 'defeated') {
      this.integrateOnFloor(dt);
      return { defeatedSwitch: this.spec.id };
    }

    if (this.state === 'dormant') {
      this.vx = 0;
      this.vy = 0;
      this.y = this.floorY;
      if (riders.some(r => r.x >= this.spec.triggerX)) {
        this.state = 'intro';
        this.stateUntil = tick + 42;
        this.facing = -1;
        emitCue({ kind: 'bossIntro', x: this.x, y: this.y });
      }
      return {};
    }

    if (this.state === 'intro') {
      this.vx = 0;
      this.integrateOnFloor(dt);
      if (tick >= this.stateUntil) {
        this.state = 'patrol';
        this.stateUntil = tick + 20;
      }
      return {};
    }

    if (this.state === 'hurt') {
      this.vx *= 0.86;
      this.integrateOnFloor(dt);
      if (tick >= this.stateUntil) {
        this.state = 'patrol';
        this.stateUntil = tick + (this.phase === 3 ? 12 : 18);
      }
      return {};
    }

    if (this.state === 'vulnerable') {
      this.vx *= 0.82;
      this.integrateOnFloor(dt);
      if (tick >= this.stateUntil) {
        this.state = 'patrol';
        this.stateUntil = tick + (this.phase === 3 ? 14 : 20);
      }
      return {};
    }

    if (this.state === 'patrol') {
      const patrolSpeed = this.phase === 1 ? 3.1 : this.phase === 2 ? 3.8 : 4.4;
      if (target) {
        const dx = target.x - this.x;
        if (Math.abs(dx) > 1.2) {
          this.facing = dx < 0 ? -1 : 1;
          this.vx = this.facing * patrolSpeed;
        } else {
          this.vx = 0;
        }
      } else {
        this.vx = 0;
      }
      this.integrateOnFloor(dt);
      if (tick >= this.stateUntil && target) {
        this.enterTelegraph(tick, target);
      }
      return {};
    }

    if (this.state === 'telegraph') {
      this.vx = 0;
      this.integrateOnFloor(dt);
      const upcoming = plannedBossAttack(this.phase, this.attackIndex);
      if (target) {
        this.facing = target.x < this.x ? -1 : 1;
        if (upcoming === 'volley') {
          const boltSpeed = this.phase === 1 ? 10.6 : this.phase === 2 ? 11.4 : 12.2;
          const lead = solveInterceptLead({ x: this.x, y: this.y - 0.35 }, target, { x: target.vx, y: target.vy }, boltSpeed, 1.35);
          if (lead) {
            this.aimDx = lead.x;
            this.aimDy = lead.y;
          }
        } else if (upcoming === 'leap') {
          this.targetX = Math.max(this.minX(), Math.min(this.maxX(), target.x));
        }
      }
      if (tick >= this.stateUntil) {
        if (upcoming === 'volley') {
          this.fireVolley(tick, spawnBolt, emitCue);
          this.attackIndex += 1;
          this.state = 'volley';
          this.stateUntil = tick + (this.phase === 3 ? 14 : 18);
        } else if (upcoming === 'charge') {
          const chargeSpeed = 10.2 + this.phase * 1.1;
          this.vx = this.facing * chargeSpeed;
          this.attackIndex += 1;
          this.state = 'charge';
          this.stateUntil = tick + 42;
        } else {
          // Leap toward targetX and slam down onto the arena floor.
          const flightTicks = this.phase === 3 ? 28 : 32;
          const flightSec = flightTicks * dt;
          const dx = this.targetX - this.x;
          this.vx = Math.max(-10.5, Math.min(10.5, dx / Math.max(0.45, flightSec)));
          this.vy = -14.8;
          this.state = 'leap';
          this.stateUntil = tick + flightTicks;
        }
      }
      return {};
    }

    if (this.state === 'volley') {
      this.vx = 0;
      this.integrateOnFloor(dt);
      if (tick >= this.stateUntil) {
        this.state = 'patrol';
        this.stateUntil = tick + (this.phase === 1 ? 26 : this.phase === 2 ? 20 : 14);
      }
      return {};
    }

    if (this.state === 'charge') {
      this.vy = Math.min(18, this.vy + BOSS_GRAVITY * dt);
      const nextX = this.x + this.vx * dt;
      const hitWall = nextX <= this.minX() || nextX >= this.maxX();
      this.x = Math.max(this.minX(), Math.min(this.maxX(), nextX));
      this.y = Math.min(this.floorY, this.y + this.vy * dt);
      if (this.y >= this.floorY) this.vy = 0;
      if (hitWall || tick >= this.stateUntil) {
        this.vx = hitWall ? -this.facing * 2.6 : 0;
        if (hitWall) {
          emitCue({ kind: 'bossSlam', x: this.x, y: this.y });
        }
        this.state = 'vulnerable';
        this.stateUntil = tick + (this.phase === 3 ? 52 : 60);
      }
      return {};
    }

    if (this.state === 'leap') {
      this.vy = Math.min(20, this.vy + BOSS_GRAVITY * dt);
      this.x = Math.max(this.minX(), Math.min(this.maxX(), this.x + this.vx * dt));
      this.y = Math.max(this.floorY - 9.5, this.y + this.vy * dt);
      if (this.vy >= 1.5) {
        this.state = 'slam';
        this.vx *= 0.2;
      }
      return {};
    }

    if (this.state === 'slam') {
      this.vy = Math.min(24, this.vy + SLAM_GRAVITY * dt);
      this.x = Math.max(this.minX(), Math.min(this.maxX(), this.x + this.vx * dt));
      this.y += this.vy * dt;
      if (this.y >= this.floorY) {
        this.y = this.floorY;
        this.vx = 0;
        this.vy = 0;
        emitCue({ kind: 'bossSlam', x: this.x, y: this.y + this.halfH });
        // Emit two low ground shockwaves travelling left and right along the chamber floor.
        const waveY = this.floorY + this.halfH - 0.34;
        for (const dir of [-1, 1] as const) {
          spawnBolt({
            x: this.x + dir * (this.halfW + 0.25),
            y: waveY,
            vx: dir * SHOCKWAVE_SPEED,
            vy: 0,
            expiresAt: tick + SHOCKWAVE_LIFETIME,
          });
        }
        const chainSecondSlam = this.phase === 3 && this.attackIndex % 4 === 0;
        this.attackIndex += 1;
        if (chainSecondSlam && target) {
          this.targetX = Math.max(this.minX(), Math.min(this.maxX(), target.x));
          this.facing = target.x < this.x ? -1 : 1;
          this.state = 'telegraph';
          this.stateUntil = tick + 14;
        } else {
          this.state = 'vulnerable';
          this.stateUntil = tick + (this.phase === 3 ? 52 : 58);
        }
      }
      return {};
    }

    return {};
  }

  private enterTelegraph(tick: number, target: TargetPose) {
    this.facing = target.x < this.x ? -1 : 1;
    this.targetX = Math.max(this.minX(), Math.min(this.maxX(), target.x));
    const telegraphTicks = this.phase === 1 ? 24 : this.phase === 2 ? 20 : 17;
    this.state = 'telegraph';
    this.stateUntil = tick + telegraphTicks;
  }

  private fireVolley(
    tick: number,
    spawnBolt: (bolt: Omit<BoltState, 'id'>) => void,
    emitCue: (cue: BossCue) => void,
  ) {
    const boltSpeed = this.phase === 1 ? 10.6 : this.phase === 2 ? 11.4 : 12.2;
    const baseAngle = Math.atan2(this.aimDy, this.aimDx);
    const spread = this.phase === 1 ? [-0.11, 0.11] : [-0.2, 0, 0.2];
    const originX = this.x + this.aimDx * (this.halfW + 0.2);
    const originY = this.y - 0.35 + this.aimDy * 0.5;
    for (const offset of spread) {
      const a = baseAngle + offset;
      spawnBolt({
        x: originX,
        y: originY,
        vx: Math.cos(a) * boltSpeed,
        vy: Math.sin(a) * boltSpeed,
        expiresAt: tick + VOLLEY_LIFETIME,
      });
    }
    emitCue({ kind: 'boltFire', x: originX, y: originY });
  }

  private integrateOnFloor(dt: number) {
    this.vy = Math.min(20, this.vy + BOSS_GRAVITY * dt);
    this.x = Math.max(this.minX(), Math.min(this.maxX(), this.x + this.vx * dt));
    this.y += this.vy * dt;
    if (this.y >= this.floorY) {
      this.y = this.floorY;
      this.vy = 0;
    }
  }

  readState(): BossState {
    return {
      x: this.x,
      y: this.y,
      vx: this.vx,
      vy: this.vy,
      facing: this.facing,
      hp: this.hp,
      maxHp: this.maxHp,
      phase: this.phase,
      state: this.state,
      stateUntil: this.stateUntil,
      ...(this.invulnUntil !== undefined ? { invulnUntil: this.invulnUntil } : {}),
      attackIndex: this.attackIndex,
      aimDx: this.aimDx,
      aimDy: this.aimDy,
      targetX: this.targetX,
    };
  }
}

function nearestRider(x: number, y: number, riders: readonly TargetPose[]): TargetPose | undefined {
  let best: TargetPose | undefined;
  let bestDist = Infinity;
  for (const r of riders) {
    const d = Math.hypot(r.x - x, r.y - y);
    if (d < bestDist) {
      bestDist = d;
      best = r;
    }
  }
  return best;
}
