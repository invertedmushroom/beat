import type { PlatformerLevel } from '../levelSchema';

export const floodgate: PlatformerLevel = {
  id: 'floodgate', name: 'Floodgate Ferry', worldBounds: { width: 42, height: 18 },
  sky: ['#243651', '#d79076', '#eab58a'],
  goal: { locked: '← Step on the amber switch', open: 'Ride the ferry to the beacon →' },
  spawns: [{ x: -13, y: 1.9 }, { x: -11.7, y: 1.9 }],
  solids: [
    { id: 'west-quay', x: -12, y: 5, width: 16, height: 4 },
    { id: 'switch-ramp', x: -16.3, y: 2.92, width: 3.8, height: 0.6, angle: 0.18 },
    { id: 'east-quay', x: 14.5, y: 5, width: 11, height: 4 },
  ],
  oneWay: [], bouncePads: [], presses: [],
  switches: [{ id: 'sluice', x: -17.3, y: 1.8, width: 1.3, height: 1.3 }],
  doors: [{ id: 'gate', x: -7.4, y: 1.4, width: 0.55, height: 3.2, opensWhen: 'sluice' }],
  movingPlatforms: [{ id: 'ferry', x: -2.35, y: 3.24, width: 3.4, height: 0.48,
    toX: 7.35, dockTicks: 84, travelTicks: 100, startsWhen: 'sluice' }],
  checkpoints: [{ id: 'dock', x: -5.3, y: 2.2, width: 1, height: 1.45 }],
  hazards: [{ id: 'water', x: 2.5, y: 7, width: 15, height: 1.4 }],
  exit: { id: 'beacon', x: 15.4, y: 2, width: 1.6, height: 2 },
};
