import type { Vec2, WorldBounds } from '../../render/camera';

// Metres from the centre of worldBounds. X increases right, Y increases down.
// Rectangles use centre coordinates and full extents. Angles are radians.
export type Rect = Vec2 & { id: string; width: number; height: number; angle?: number };
export type Ferry = Rect & { toX: number; travelTicks: number; dockTicks: number; startsWhen: string };
// A vertically guided press follows its motor anchor on a Rapier spring.
export type SpringPress = Rect & { stroke: number; cycleTicks: number; impactForce: number };
export type PickupKind = 'swift' | 'feather';
export type PickupSpec = Rect & { kind: PickupKind; durationTicks: number; respawnTicks: number };
export type SwitchMode = 'latch' | 'pressure' | 'timed' | 'toggle';
export type SwitchSpec = Rect & { mode?: SwitchMode; durationTicks?: number };
export type DoorSpec = Rect & { opensWhen: string | readonly string[] };
export type ExitSpec = Rect & { requires?: readonly string[] };
export type CrateKind = 'crate' | 'barrel';
export type CrateSpec = Rect & {
  kind?: CrateKind;
  mass?: number;
  respawnTicks?: number;
  respawnWhen?: string | readonly string[];
  blastRadius?: number;
};
export type AnchorSpec = Vec2 & { id: string; radius?: number };
export type NpcKind = 'walker' | 'drone' | 'climber';
export type NpcSpec = Rect & {
  kind: NpcKind;
  patrolRadius: number;
  aggroRange?: number;
  speed?: number;
  fireCooldownTicks?: number;
};
export type BossSpec = Rect & {
  name: string;
  maxHp: number;
  arenaMinX: number;
  arenaMaxX: number;
  triggerX: number;
};
export type EncounterTone = 'npc' | 'boss' | 'system';
export type EncounterTriggerSpec = Rect & {
  encounterId: string;
  speakerId?: string;
  speakerName?: string;
  text?: string;
  tone?: EncounterTone;
  durationTicks?: number;
  requires?: string;
};
export type PlatformerLevel = {
  id: string; name: string; worldBounds: WorldBounds; spawns: Vec2[];
  solids: Rect[]; switches: SwitchSpec[]; doors: DoorSpec[];
  movingPlatforms: Ferry[]; checkpoints: Rect[]; hazards: Rect[]; exit: ExitSpec;
  oneWay: Rect[]; bouncePads: Rect[]; presses: SpringPress[];
  pickups?: PickupSpec[];
  crates?: CrateSpec[];
  breakables?: Rect[];
  anchors?: AnchorSpec[];
  npcs?: NpcSpec[];
  boss?: BossSpec;
  encounters?: EncounterTriggerSpec[];
  goal: { locked: string; open: string };
  sky: [zenith: string, horizon: string, glow: string];
};

export function doorRequirements(door: DoorSpec): readonly string[] {
  return typeof door.opensWhen === 'string' ? [door.opensWhen] : door.opensWhen;
}

export function crateRespawnTriggers(crate: CrateSpec): readonly string[] {
  if (!crate.respawnWhen) return [];
  return typeof crate.respawnWhen === 'string' ? [crate.respawnWhen] : crate.respawnWhen;
}

export function isSwitchActive(spec: SwitchSpec, switches: Readonly<Record<string, number>>, tick: number): boolean {
  const activeAt = switches[spec.id];
  if (activeAt === undefined) return false;
  if (spec.mode === 'timed') {
    const duration = spec.durationTicks ?? 150;
    return tick - activeAt < duration;
  }
  return true;
}

export function isDoorOpen(door: DoorSpec, level: PlatformerLevel, switches: Readonly<Record<string, number>>, tick: number): boolean {
  return doorRequirements(door).every(id => {
    const spec = level.switches.find(s => s.id === id);
    return spec ? isSwitchActive(spec, switches, tick) : switches[id] !== undefined;
  });
}

export function areExitSwitchesActive(level: PlatformerLevel, switches: Readonly<Record<string, number>>, tick: number): boolean {
  const requiredIds = level.exit.requires;
  if (requiredIds) {
    return requiredIds.every(id => {
      const sw = level.switches.find(s => s.id === id);
      return sw ? isSwitchActive(sw, switches, tick) : switches[id] !== undefined;
    });
  }
  const switchesReady = level.switches.every(s => isSwitchActive(s, switches, tick));
  const bossReady = !level.boss || switches[level.boss.id] !== undefined;
  return switchesReady && bossReady;
}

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
    ...level.oneWay, ...level.bouncePads, ...level.presses, ...(level.pickups ?? []), ...(level.crates ?? []), ...(level.breakables ?? []), ...(level.npcs ?? []),
    ...(level.boss ? [level.boss] : []), ...(level.encounters ?? []), level.exit];
  for (const rect of rects) {
    if (!rect.id || ids.has(rect.id)) throw new Error('Duplicate or empty level entity ID: ' + rect.id);
    if (!fits(rect, level.worldBounds)) throw new Error('Geometry outside level: ' + rect.id);
    ids.add(rect.id);
  }
  for (const anchor of level.anchors ?? []) {
    if (!anchor.id || ids.has(anchor.id)) throw new Error('Duplicate or empty level entity ID: ' + anchor.id);
    const radius = anchor.radius ?? 0.45;
    if (!(radius > 0 && Number.isFinite(radius)) || !fits({ ...anchor, width: radius * 2, height: radius * 2 }, level.worldBounds)) {
      throw new Error('Invalid grapple anchor: ' + anchor.id);
    }
    ids.add(anchor.id);
  }
  for (const spawn of level.spawns) {
    if (!fits({ ...spawn, width: 0.7, height: 1.4, id: 'spawn' }, level.worldBounds)) throw new Error('Spawn outside level');
  }
  validateRoutes(level);
  if (level.oneWay.some(ledge => (ledge.angle ?? 0) !== 0)) throw new Error('One-way ledges must be horizontal');
  validatePresses(level);
  validatePickups(level);
  validateSwitchesAndCrates(level);
  validateBoss(level);
  validateEncounters(level);
}

function validateEncounters(level: PlatformerLevel) {
  for (const trigger of level.encounters ?? []) {
    if (
      !trigger.encounterId
      || (trigger.angle ?? 0) !== 0
      || (trigger.tone !== undefined && trigger.tone !== 'npc' && trigger.tone !== 'boss' && trigger.tone !== 'system')
      || (trigger.durationTicks !== undefined && (!Number.isSafeInteger(trigger.durationTicks) || trigger.durationTicks <= 0 || trigger.durationTicks > 1800))
    ) {
      throw new Error('Invalid encounter trigger: ' + trigger.id);
    }
    if (trigger.requires && !level.switches.some(s => s.id === trigger.requires) && level.boss?.id !== trigger.requires) {
      throw new Error('Unknown encounter requirement: ' + trigger.requires);
    }
  }
}

function validateBoss(level: PlatformerLevel) {
  const boss = level.boss;
  if (!boss) return;
  if (
    !boss.name
    || (boss.angle ?? 0) !== 0
    || !Number.isSafeInteger(boss.maxHp) || boss.maxHp <= 0 || boss.maxHp > 30
    || !Number.isFinite(boss.arenaMinX) || !Number.isFinite(boss.arenaMaxX) || boss.arenaMinX >= boss.arenaMaxX
    || Math.abs(boss.arenaMinX) > level.worldBounds.width / 2 || Math.abs(boss.arenaMaxX) > level.worldBounds.width / 2
    || !Number.isFinite(boss.triggerX) || Math.abs(boss.triggerX) > level.worldBounds.width / 2
  ) {
    throw new Error('Invalid boss: ' + boss.id);
  }
}

function validateSwitchesAndCrates(level: PlatformerLevel) {
  for (const sw of level.switches) {
    const mode = sw.mode ?? 'latch';
    if (mode !== 'latch' && mode !== 'pressure' && mode !== 'timed' && mode !== 'toggle') {
      throw new Error('Invalid switch mode: ' + sw.id);
    }
    if (mode === 'timed' && (!Number.isSafeInteger(sw.durationTicks) || (sw.durationTicks ?? 0) <= 0)) {
      throw new Error('Timed switch requires positive integer durationTicks: ' + sw.id);
    }
  }
  for (const crate of level.crates ?? []) {
    const kind = crate.kind ?? 'crate';
    if (
      (kind !== 'crate' && kind !== 'barrel')
      || (crate.angle ?? 0) !== 0
      || (crate.mass !== undefined && !(Number.isFinite(crate.mass) && crate.mass > 0))
      || (crate.respawnTicks !== undefined && (!Number.isSafeInteger(crate.respawnTicks) || crate.respawnTicks <= 0))
      || (crate.blastRadius !== undefined && !(Number.isFinite(crate.blastRadius) && crate.blastRadius > 0 && crate.blastRadius <= 10))
    ) {
      throw new Error('Invalid crate: ' + crate.id);
    }
  }
  for (const block of level.breakables ?? []) {
    if ((block.angle ?? 0) !== 0) {
      throw new Error('Breakable blocks must be axis-aligned: ' + block.id);
    }
  }
  for (const npc of level.npcs ?? []) {
    if ((npc.kind !== 'walker' && npc.kind !== 'drone' && npc.kind !== 'climber')
      || (npc.angle ?? 0) !== 0
      || !(Number.isFinite(npc.patrolRadius) && npc.patrolRadius >= 0)
      || (npc.aggroRange !== undefined && !(Number.isFinite(npc.aggroRange) && npc.aggroRange >= 0))
      || (npc.speed !== undefined && !(Number.isFinite(npc.speed) && npc.speed > 0))
      || (npc.fireCooldownTicks !== undefined && (!Number.isSafeInteger(npc.fireCooldownTicks) || npc.fireCooldownTicks <= 0))) {
      throw new Error('Invalid NPC: ' + npc.id);
    }
  }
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
  const triggers = new Set([...switches, ...(level.boss ? [level.boss.id] : [])]);
  for (const door of level.doors) {
    const reqs = doorRequirements(door);
    if (!reqs.length) throw new Error('Door missing opensWhen: ' + door.id);
    for (const ref of reqs) {
      if (!triggers.has(ref)) throw new Error('Unknown switch or boss: ' + ref);
    }
  }
  for (const ref of level.movingPlatforms.map(p => p.startsWhen)) {
    if (!triggers.has(ref)) throw new Error('Unknown switch or boss: ' + ref);
  }
  for (const ref of level.exit.requires ?? []) {
    if (!triggers.has(ref)) throw new Error('Unknown exit switch or boss: ' + ref);
  }
  for (const crate of level.crates ?? []) {
    for (const ref of crateRespawnTriggers(crate)) {
      if (!triggers.has(ref)) throw new Error('Unknown crate respawn trigger: ' + ref);
    }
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
