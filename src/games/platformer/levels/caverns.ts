import type { PlatformerLevel } from '../levelSchema';

export const caverns: PlatformerLevel = {
  id: 'caverns',
  name: 'Tidal Caverns',
  worldBounds: { width: 92, height: 22 },
  sky: ['#161c2d', '#284052', '#5b7e7f'],
  goal: {
    locked: 'Stomp & place the stalker on the upper plate to race the gate, then weight the grotto plate',
    open: 'Sanctum open · Ride the chimney pad to the cavern beacon →',
  },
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
    { id: 'shaft-step-2', x: -11, y: 0.5, width: 4.2, height: 0.28 },
    { id: 'sump-bridge', x: 5, y: 3.8, width: 6.5, height: 0.28 },
  ],
  bouncePads: [
    { id: 'chimney-pad', x: 29, y: 5.9, width: 2.4, height: 0.22 },
  ],
  presses: [],
  movingPlatforms: [],
  switches: [
    // Pressure plate: place stunned cavern-stalker here to act as a living ~6 s gate timer!
    { id: 'echo-switch', mode: 'pressure', x: -21, y: -2.15, width: 1.8, height: 1.1 },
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
  pickups: [
    { id: 'cavern-feather', kind: 'feather', x: -24, y: 0.6, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 },
  ],
  checkpoints: [
    { id: 'mid-cavern', x: -1.5, y: 5.15, width: 1, height: 1.5 },
    { id: 'east-grotto', x: 11, y: 5.15, width: 1, height: 1.5 },
  ],
  hazards: [
    { id: 'sump-water', x: 5, y: 9.8, width: 6, height: 1.4 },
  ],
  exit: { id: 'cavern-beacon', x: 41, y: 0.5, width: 1.6, height: 2, requires: ['grotto-plate'] },
};
