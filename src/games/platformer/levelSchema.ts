import type { Vec2, WorldBounds } from '../../render/camera';

// Metres from the centre of worldBounds. X increases right, Y increases down.
// Rectangles use centre coordinates and full extents. Angles are radians.
export type Rect = Vec2 & { id: string; width: number; height: number; angle?: number };
export type Ferry = Rect & { toX: number; travelTicks: number; dockTicks: number; startsWhen: string };
// A vertically guided press follows its motor anchor on a Rapier spring.
export type SpringPress = Rect & { stroke: number; cycleTicks: number; impactForce: number };
export type PickupKind = 'swift' | 'feather';
export type PickupSpec = Rect & { kind: PickupKind; durationTicks: number; respawnTicks: number };
export type PlatformerLevel = {
  id: string; name: string; worldBounds: WorldBounds; spawns: Vec2[];
  solids: Rect[]; switches: Rect[]; doors: (Rect & { opensWhen: string })[];
  movingPlatforms: Ferry[]; checkpoints: Rect[]; hazards: Rect[]; exit: Rect;
  oneWay: Rect[]; bouncePads: Rect[]; presses: SpringPress[];
  pickups?: PickupSpec[];
  goal: { locked: string; open: string };
  sky: [zenith: string, horizon: string, glow: string];
};

function fits(rect: Rect, bounds: WorldBounds): boolean {
  const angle = rect.angle ?? 0;
  const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
  const width = rect.width * cos + rect.height * sin;
  const height = rect.height * cos + rect.width * sin;
  return rect.width > 0 && rect.height > 0 && Math.abs(rect.x) * 2 + width <= bounds.width
    && Math.abs(rect.y) * 2 + height <= bounds.height;
}

export function validatePlatformerLevel(level: PlatformerLevel): void {
  if (!level.spawns.length || ![level.worldBounds.width, level.worldBounds.height].every(n => Number.isFinite(n) && n > 0)) throw new Error('Invalid level bounds or spawns');
  const ids = new Set<string>();
  const rects = [...level.solids, ...level.switches, ...level.doors, ...level.movingPlatforms, ...level.checkpoints, ...level.hazards,
    ...level.oneWay, ...level.bouncePads, ...level.presses, ...(level.pickups ?? []), level.exit];
  for (const rect of rects) {
    if (!rect.id || ids.has(rect.id)) throw new Error('Duplicate or empty level entity ID: ' + rect.id);
    if (!fits(rect, level.worldBounds)) throw new Error('Geometry outside level: ' + rect.id);
    ids.add(rect.id);
  }
  for (const spawn of level.spawns) {
    if (!fits({ ...spawn, width: 0.7, height: 1.4, id: 'spawn' }, level.worldBounds)) throw new Error('Spawn outside level');
  }
  validateRoutes(level);
  if (level.oneWay.some(ledge => (ledge.angle ?? 0) !== 0)) throw new Error('One-way ledges must be horizontal');
  validatePresses(level);
  validatePickups(level);
}

function validatePresses(level: PlatformerLevel) {
  for (const press of level.presses) {
    if (!(press.stroke > 0 && Number.isFinite(press.impactForce) && press.impactForce > 0 && Number.isSafeInteger(press.cycleTicks) && press.cycleTicks > 0)
      || (press.angle ?? 0) !== 0
      || !fits({ ...press, y: press.y + press.stroke }, level.worldBounds)) throw new Error('Invalid spring press: ' + press.id);
  }
}

function validatePickups(level: PlatformerLevel) {
  for (const pickup of level.pickups ?? []) {
    if ((pickup.kind !== 'swift' && pickup.kind !== 'feather')
      || !Number.isSafeInteger(pickup.durationTicks) || pickup.durationTicks <= 0
      || !Number.isSafeInteger(pickup.respawnTicks) || pickup.respawnTicks <= 0) {
      throw new Error('Invalid pickup: ' + pickup.id);
    }
  }
}

function validateRoutes(level: PlatformerLevel): void {
  const switches = new Set(level.switches.map(s => s.id));
  for (const ref of [...level.doors.map(d => d.opensWhen), ...level.movingPlatforms.map(p => p.startsWhen)]) {
    if (!switches.has(ref)) throw new Error('Unknown switch: ' + ref);
  }
  for (const ferry of level.movingPlatforms) {
    if (![ferry.travelTicks, ferry.dockTicks].every(n => Number.isSafeInteger(n) && n > 0)
      || !fits({ ...ferry, x: ferry.toX }, level.worldBounds)) throw new Error('Invalid platform travel: ' + ferry.id);
  }
}

export function ferryX(platform: Ferry, tick: number, switchedAt: number | undefined): number {
  if (switchedAt === undefined) return platform.x;
  const { travelTicks, dockTicks } = platform;
  const half = travelTicks + dockTicks;
  const phase = Math.max(0, tick - switchedAt) % (2 * half);
  const progress = phase < half ? Math.max(0, phase - dockTicks) : Math.min(travelTicks, 2 * half - phase);
  return platform.x + (platform.toX - platform.x) * progress / travelTicks;
}
