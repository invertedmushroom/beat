import type { PlatformerLevel } from '../levelSchema';

export const bellows: PlatformerLevel = {
  id: 'bellows', name: 'Bellows Gallery', worldBounds: { width: 124, height: 20 },
  sky: ['#244c60', '#69a9aa', '#d2ddb3'],
  goal: { locked: 'Take the spring pad to the gallery switch', open: 'Jump the spillway and reach the beacon →' },
  spawns: [{ x: -56, y: 1.9 }, { x: -54.7, y: 1.9 }],
  solids: [
    { id: 'intake', x: -27, y: 5, width: 70, height: 4 },
    { id: 'outflow', x: 36.5, y: 5, width: 51, height: 4 },
    { id: 'bank', x: 33, y: 2.45, width: 7, height: 0.5, angle: -0.22 },
    { id: 'bank-top', x: 40, y: 2.35, width: 7.2, height: 2 },
  ],
  oneWay: [
    { id: 'gallery', x: -26, y: -0.6, width: 14, height: 0.28 },
    { id: 'spillway-step', x: 10, y: 2, width: 1.6, height: 0.24 },
  ],
  bouncePads: [{ id: 'bellows-pad', x: -32, y: 2.95, width: 2.4, height: 0.22 }],
  switches: [{ id: 'vent', x: -23, y: -1.55, width: 1.4, height: 1.4 }],
  doors: [{ id: 'vent-gate', x: -12, y: 0.65, width: 0.65, height: 4.7, opensWhen: 'vent' }],
  movingPlatforms: [], presses: [],
  pickups: [{ id: 'gallery-feather', kind: 'feather', x: -20, y: -2.2, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 }],
  checkpoints: [
    { id: 'pump', x: -36, y: 2.15, width: 1, height: 1.5 },
    { id: 'spillway', x: 5, y: 2.15, width: 1, height: 1.5 },
  ],
  hazards: [{ id: 'drain', x: 9.5, y: 7, width: 3, height: 1.2 }],
  exit: { id: 'chimney-beacon', x: 56, y: 2, width: 1.6, height: 2 },
};
