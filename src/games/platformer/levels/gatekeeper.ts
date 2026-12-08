import type { PlatformerLevel } from '../levelSchema';

export const gatekeeper: PlatformerLevel = {
  id: 'gatekeeper',
  name: 'The Gatekeeper',
  worldBounds: { width: 52, height: 22 },
  sky: ['#1b1426', '#3d243b', '#874c48'],
  goal: {
    locked: 'Defeat The Gatekeeper · Throw crates or stomp its glowing crown',
    open: 'Gatekeeper defeated · Cross to the victory beacon →',
  },
  spawns: [{ x: -22, y: 5.2 }, { x: -20.5, y: 5.2 }],
  solids: [
    { id: 'chamber-floor', x: 0, y: 8, width: 52, height: 4 },
    { id: 'chamber-roof', x: 0, y: -9.75, width: 52, height: 2.5 },
    { id: 'west-wall', x: -25.4, y: -1.25, width: 1.2, height: 14.5 },
    { id: 'east-wall', x: 25.4, y: -1.25, width: 1.2, height: 14.5 },
    { id: 'boss-gate-lintel', x: 16.5, y: -3.15, width: 1.2, height: 10.7 },
  ],
  oneWay: [
    { id: 'west-catwalk', x: -9.5, y: 2.0, width: 6.2, height: 0.28 },
    { id: 'east-catwalk', x: 9.5, y: 2.0, width: 6.2, height: 0.28 },
    { id: 'crown-perch', x: 0, y: -1.0, width: 7.4, height: 0.28 },
  ],
  bouncePads: [
    { id: 'west-pad', x: -13.0, y: 5.9, width: 2.4, height: 0.22 },
    { id: 'east-pad', x: 13.0, y: 5.9, width: 2.4, height: 0.22 },
  ],
  presses: [],
  movingPlatforms: [],
  switches: [],
  doors: [
    { id: 'boss-gate', x: 16.5, y: 4.1, width: 0.65, height: 3.8, opensWhen: 'gatekeeper-warden' },
  ],
  crates: [
    { id: 'boss-crate-west', x: -9.5, y: 1.35, width: 0.96, height: 0.96 },
    { id: 'boss-crate-east', x: 9.5, y: 1.35, width: 0.96, height: 0.96 },
  ],
  anchors: [
    { id: 'west-ring', x: -5.2, y: -1.4, radius: 0.45 },
    { id: 'east-ring', x: 5.2, y: -1.4, radius: 0.45 },
  ],
  pickups: [
    { id: 'crown-feather', kind: 'feather', x: 0, y: -2.2, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 210 },
  ],
  boss: {
    id: 'gatekeeper-warden',
    name: 'The Gatekeeper',
    x: 6.5,
    y: 4.8,
    width: 2.2,
    height: 2.4,
    maxHp: 6,
    arenaMinX: -14.8,
    arenaMaxX: 15.6,
    triggerX: -14.5,
  },
  checkpoints: [
    { id: 'arena-entry', x: -18.5, y: 5.15, width: 1, height: 1.5 },
  ],
  hazards: [],
  exit: { id: 'gatekeeper-beacon', x: 22.4, y: 4.9, width: 1.6, height: 2, requires: ['gatekeeper-warden'] },
};
