import type { PlatformerLevel } from './levelSchema';
import { registerPlatformerLevel } from './levels';

/**
 * Self-contained inline fixture rooms for platformer mechanic, physics, nav, AI,
 * netcode, and boss tests so editing or deleting live Tiled `.tmj` campaign levels
 * never breaks mechanic tests.
 */

/** Ramp + latch gate + docked ferry + water hazard + east exit (42 x 18). */
export const ferryFixture: PlatformerLevel = {
  id: 'fixture-ferry',
  name: 'Fixture Ferry',
  worldBounds: { width: 42, height: 18 },
  sky: ['#1d283a', '#48556a', '#c99372'],
  goal: { locked: 'Locked', open: 'Open' },
  spawns: [{ x: -13, y: 2.2 }, { x: -11, y: 2.2 }],
  solids: [
    { id: 'west-quay', x: -12, y: 5, width: 16, height: 4 },
    { id: 'switch-ramp', x: -16.1, y: 2.95, width: 3.8, height: 0.7, angle: 0.18 },
    { id: 'gate-wall', x: -7.4, y: -4.6, width: 1.2, height: 8.8 },
    { id: 'east-quay', x: 14.5, y: 5, width: 11, height: 4 },
  ],
  oneWay: [],
  bouncePads: [],
  presses: [],
  movingPlatforms: [
    { id: 'ferry', x: -2.35, y: 3.24, width: 3.4, height: 0.48, toX: 7.35, travelTicks: 100, dockTicks: 84, startsWhen: 'sluice' },
  ],
  switches: [
    { id: 'sluice', mode: 'latch', x: -17.3, y: 1.8, width: 1.3, height: 1.3 },
  ],
  doors: [
    { id: 'gate', x: -7.4, y: 1.4, width: 0.55, height: 3.2, opensWhen: 'sluice' },
  ],
  checkpoints: [
    { id: 'dock', x: -5.3, y: 2.2, width: 1, height: 1.45 },
  ],
  hazards: [
    { id: 'water', x: 2.5, y: 7.0, width: 15, height: 1.4 },
  ],
  exit: { id: 'beacon', x: 15.4, y: 2.0, width: 1.6, height: 2 },
};

/** Wide machinery room: bounce pad, one-way ledge, spring press, feather/swift pickups, drain hazard (148 x 18). */
export const machineryFixture: PlatformerLevel = {
  id: 'fixture-machinery',
  name: 'Fixture Machinery',
  worldBounds: { width: 148, height: 18 },
  sky: ['#161c2d', '#284052', '#5b7e7f'],
  goal: { locked: 'Locked', open: 'Open' },
  spawns: [{ x: -69, y: 2.2 }, { x: -67, y: 2.2 }],
  solids: [
    { id: 'west-floor', x: -48, y: 5, width: 52, height: 4 },
    { id: 'east-floor', x: 20, y: 5, width: 64, height: 4 },
  ],
  oneWay: [
    { id: 'gallery', x: -26, y: -0.6, width: 14, height: 0.28 },
  ],
  bouncePads: [
    { id: 'pad', x: -32, y: 2.95, width: 2.4, height: 0.22 },
  ],
  presses: [
    { id: 'forge-press', x: -38, y: -2.0, width: 2.7, height: 1.4, stroke: 4.3, cycleTicks: 96, impactForce: 80 },
  ],
  movingPlatforms: [],
  switches: [
    { id: 'vent', mode: 'latch', x: -26, y: -1.5, width: 1.3, height: 1.3 },
  ],
  doors: [],
  pickups: [
    { id: 'gallery-feather', kind: 'feather', x: -20, y: -2.0, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 },
    { id: 'floor-swift', kind: 'swift', x: 6, y: 1.2, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 },
  ],
  checkpoints: [
    { id: 'pre-press', x: -43, y: 2.2, width: 1, height: 1.5 },
  ],
  hazards: [
    { id: 'drain', x: -17, y: 6.5, width: 10, height: 1.4 },
  ],
  exit: { id: 'beacon', x: 46, y: 2.0, width: 1.6, height: 2 },
};

/** Puzzles + NPC sandbox: multi-switch pressure plates, crates, grapple ring, timed switch, walker, hover drone (96 x 18). */
export const vaultFixture: PlatformerLevel = {
  id: 'fixture-vault',
  name: 'Fixture Vault',
  worldBounds: { width: 96, height: 18 },
  sky: ['#161c2d', '#284052', '#5b7e7f'],
  goal: { locked: 'Locked', open: 'Open' },
  spawns: [{ x: -42, y: 2.2 }, { x: -40, y: 2.2 }],
  solids: [
    { id: 'west-hall', x: -26.5, y: 5, width: 43, height: 4 },
    { id: 'center-deck', x: 14, y: 5, width: 20, height: 4 },
    { id: 'east-hall', x: 38, y: 5, width: 18, height: 4 },
  ],
  oneWay: [
    { id: 'shelf-ledge', x: -25.4, y: 0.2, width: 6.8, height: 0.28 },
    { id: 'switch-shelf', x: 19.5, y: -0.2, width: 4.2, height: 0.28 },
  ],
  bouncePads: [],
  presses: [],
  movingPlatforms: [],
  switches: [
    { id: 'west-plate', mode: 'pressure', x: -20, y: 2.5, width: 1.5, height: 1.1 },
    { id: 'east-plate', mode: 'pressure', x: -15, y: 2.5, width: 1.5, height: 1.1 },
    { id: 'surge-switch', mode: 'timed', x: 19.5, y: -1.0, width: 1.4, height: 1.3, durationTicks: 210 },
  ],
  doors: [
    { id: 'vault-gate', x: -9.5, y: 1.4, width: 0.65, height: 3.2, opensWhen: ['west-plate', 'east-plate'] },
    { id: 'surge-gate', x: 28, y: 1.4, width: 0.65, height: 3.2, opensWhen: 'surge-switch' },
  ],
  crates: [
    { id: 'crate-west', x: -35, y: 2.5, width: 0.96, height: 0.96 },
    { id: 'crate-shelf', x: -25, y: -0.5, width: 0.96, height: 0.96 },
    { id: 'crate-chasm', x: 11, y: 2.5, width: 0.96, height: 0.96 },
  ],
  anchors: [
    { id: 'chasm-ring', x: 0, y: -0.8, radius: 0.45 },
  ],
  npcs: [
    { id: 'courtyard-beetle', kind: 'walker', x: -29, y: 2.5, width: 0.9, height: 0.78, patrolRadius: 3.5, aggroRange: 6, speed: 2.6 },
    { id: 'spire-sentinel', kind: 'drone', x: 32, y: 0.2, width: 0.9, height: 0.9, patrolRadius: 3.5, aggroRange: 13, speed: 3.6 },
  ],
  pickups: [
    { id: 'vault-feather', kind: 'feather', x: 14, y: 1.8, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 },
  ],
  checkpoints: [
    { id: 'mid', x: 8, y: 2.2, width: 1, height: 1.5 },
  ],
  hazards: [
    { id: 'chasm-water', x: 0.5, y: 7.2, width: 11, height: 1.4 },
  ],
  exit: { id: 'vault-beacon', x: 42, y: 2.0, width: 1.6, height: 2, requires: ['west-plate', 'east-plate', 'surge-switch'] },
};

/** 3-tier vertical cave for Link-Graph A*, climbers, crate-hop, bounce-pad sanctum, and dynamic gates (92 x 22). */
export const cavernFixture: PlatformerLevel = {
  id: 'fixture-cavern',
  name: 'Fixture Cavern',
  worldBounds: { width: 92, height: 22 },
  sky: ['#161c2d', '#284052', '#5b7e7f'],
  goal: { locked: 'Locked', open: 'Open' },
  spawns: [{ x: -41, y: 5.2 }, { x: -39.5, y: 5.2 }],
  solids: [
    { id: 'cavern-floor-west', x: -22, y: 8, width: 48, height: 4 },
    { id: 'cavern-floor-east', x: 27, y: 8, width: 38, height: 4 },
    { id: 'cavern-roof', x: 0, y: -9.75, width: 92, height: 2.5 },
    { id: 'low-ceiling', x: -24, y: 3.0, width: 18, height: 1.6 },
    { id: 'upper-gallery', x: -24, y: -1.3, width: 20, height: 0.6 },
    { id: 'cavern-gate-lintel', x: -5.5, y: -3.15, width: 1.2, height: 10.7 },
    { id: 'sanctum-gate-lintel', x: 25, y: -3.15, width: 1.2, height: 10.7 },
    { id: 'sanctum-ledge', x: 37, y: 1.8, width: 12, height: 0.6 },
  ],
  oneWay: [
    { id: 'shaft-step-1', x: -11, y: 4.3, width: 4.2, height: 0.28 },
    { id: 'shaft-step-2', x: -11, y: 0.57, width: 4.2, height: 0.28 },
    { id: 'sump-bridge', x: 5, y: 3.8, width: 6.5, height: 0.28 },
  ],
  bouncePads: [
    { id: 'chimney-pad', x: 29, y: 5.9, width: 2.4, height: 0.22 },
  ],
  presses: [],
  movingPlatforms: [],
  switches: [
    { id: 'echo-switch', mode: 'pressure', x: -30, y: -2.15, width: 1.8, height: 1.1 },
    { id: 'grotto-plate', mode: 'pressure', x: 20, y: 5.45, width: 1.5, height: 1.1 },
  ],
  doors: [
    { id: 'cavern-gate', x: -5.5, y: 4.1, width: 0.65, height: 3.8, opensWhen: 'echo-switch' },
    { id: 'sanctum-gate', x: 25, y: 4.1, width: 0.65, height: 3.8, opensWhen: 'grotto-plate' },
  ],
  crates: [
    { id: 'east-crate', x: 14, y: 5.5, width: 0.96, height: 0.96 },
  ],
  anchors: [
    { id: 'sump-ring', x: 5, y: 1.4, radius: 0.45 },
  ],
  npcs: [
    { id: 'cavern-stalker', kind: 'climber', x: -22, y: 1.75, width: 0.9, height: 0.78, patrolRadius: 4.5, aggroRange: 13, speed: 3.3 },
    { id: 'sanctum-stalker', kind: 'climber', x: 36, y: 1.05, width: 0.9, height: 0.78, patrolRadius: 3.2, aggroRange: 10, speed: 3.2 },
  ],
  checkpoints: [
    { id: 'mid-cavern', x: -1.5, y: 5.15, width: 1, height: 1.5 },
  ],
  hazards: [
    { id: 'sump-water', x: 5, y: 9.8, width: 6, height: 1.4 },
  ],
  exit: { id: 'cavern-beacon', x: 41, y: 0.5, width: 1.6, height: 2, requires: ['grotto-plate'] },
};

/** Boss arena with crown-perch, staggered catwalks, bounce pads, and Gatekeeper boss (56 x 22). */
export const bossFixture: PlatformerLevel = {
  id: 'fixture-boss',
  name: 'Fixture Boss',
  worldBounds: { width: 56, height: 22 },
  sky: ['#161c2d', '#284052', '#5b7e7f'],
  goal: { locked: 'Defeat the warden', open: 'Victory' },
  spawns: [{ x: -22, y: 5.2 }, { x: -20, y: 5.2 }],
  solids: [
    { id: 'chamber-floor', x: 0, y: 8, width: 56, height: 4 },
    { id: 'gate-lintel', x: 19, y: -3.15, width: 1.2, height: 10.7 },
  ],
  oneWay: [
    { id: 'west-catwalk', x: -9.5, y: 2, width: 6.2, height: 0.28 },
    { id: 'east-catwalk', x: 9.5, y: 2, width: 6.2, height: 0.28 },
    { id: 'crown-perch', x: 0, y: -1, width: 6, height: 0.28 },
  ],
  bouncePads: [
    { id: 'west-pad', x: -13, y: 5.9, width: 2.4, height: 0.22 },
    { id: 'east-pad', x: 13, y: 5.9, width: 2.4, height: 0.22 },
  ],
  presses: [],
  movingPlatforms: [],
  switches: [],
  doors: [
    { id: 'boss-gate', x: 19, y: 4.1, width: 0.65, height: 3.8, opensWhen: 'gatekeeper-warden' },
  ],
  crates: [
    { id: 'boss-crate', x: -11, y: 5.5, width: 0.96, height: 0.96 },
  ],
  boss: {
    id: 'gatekeeper-warden',
    name: 'The Gatekeeper',
    x: 6,
    y: 4.6,
    width: 2.2,
    height: 2.8,
    maxHp: 6,
    arenaMinX: -16,
    arenaMaxX: 16,
    triggerX: -14.5,
  },
  checkpoints: [],
  hazards: [],
  exit: { id: 'boss-exit', x: 23, y: 4.9, width: 1.6, height: 2, requires: ['gatekeeper-warden'] },
};

/** Powderworks sandbox: exploding barrels (timer + trigger refill), cracked breakables, and walker (64 x 22). */
export const powderFixture: PlatformerLevel = {
  id: 'fixture-powder',
  name: 'Fixture Powder',
  worldBounds: { width: 64, height: 22 },
  sky: ['#1d283a', '#48556a', '#c99372'],
  goal: { locked: 'Locked', open: 'Open' },
  spawns: [{ x: -28, y: 5.2 }, { x: -26, y: 5.2 }],
  solids: [
    { id: 'floor', x: 0, y: 8, width: 64, height: 4 },
  ],
  oneWay: [],
  bouncePads: [
    { id: 'exit-pad', x: 18, y: 5.9, width: 2.4, height: 0.22 },
  ],
  presses: [],
  movingPlatforms: [],
  switches: [
    { id: 'dispenser-lever', mode: 'toggle', x: -6, y: 5.4, width: 1.3, height: 1.2 },
  ],
  doors: [],
  breakables: [
    { id: 'breach-wall', x: -18, y: 4.1, width: 1.2, height: 3.8 },
    { id: 'vault-wall', x: 4, y: 4.1, width: 1.2, height: 3.8 },
  ],
  crates: [
    { id: 'intro-barrel', kind: 'barrel', x: -22, y: 5.5, width: 0.96, height: 0.96, respawnTicks: 90, blastRadius: 3.6 },
    { id: 'chute-barrel', kind: 'barrel', x: -2, y: 5.5, width: 0.96, height: 0.96, respawnWhen: 'dispenser-lever', blastRadius: 3.6 },
  ],
  npcs: [
    { id: 'patrol-beetle', kind: 'walker', x: 10, y: 5.5, width: 0.9, height: 0.78, patrolRadius: 4, aggroRange: 6, speed: 2.6 },
  ],
  checkpoints: [],
  hazards: [],
  exit: { id: 'powder-exit', x: 26, y: 4.9, width: 1.6, height: 2 },
};

export const allTestFixtures: readonly PlatformerLevel[] = [
  ferryFixture,
  machineryFixture,
  vaultFixture,
  cavernFixture,
  bossFixture,
  powderFixture,
];

export function registerAllTestFixtures(): () => void {
  const cleanups = allTestFixtures.map(registerPlatformerLevel);
  return () => {
    for (const unregister of cleanups) unregister();
  };
}
