import type { PlatformerLevel } from '../levelSchema';

export const pressworks: PlatformerLevel = {
  id: 'pressworks', name: 'Counterweight Works', worldBounds: { width: 148, height: 22 },
  sky: ['#28263b', '#a7655e', '#e7a157'],
  goal: { locked: 'Cross the presses to throw the breaker', open: 'Reach the last beacon →' },
  spawns: [{ x: -69, y: 1.9 }, { x: -67.7, y: 1.9 }],
  solids: [
    { id: 'foundry-floor', x: 0, y: 5, width: 148, height: 4 },
    { id: 'service-ramp', x: 30, y: 2.25, width: 9, height: 0.5, angle: -0.25 },
    { id: 'breaker-deck', x: 38.3, y: 2.1, width: 8, height: 2.4 },
  ],
  oneWay: [], bouncePads: [],
  presses: [
    { id: 'intake-press', x: -38, y: -2.6, width: 2.7, height: 1.4, stroke: 6.4, cycleTicks: 124, impactForce: 80 },
    { id: 'forge-press', x: 1, y: -2.6, width: 3.2, height: 1.4, stroke: 6.4, cycleTicks: 96, impactForce: 80 },
    { id: 'exit-press', x: 54, y: -2.6, width: 2.8, height: 1.4, stroke: 6.4, cycleTicks: 110, impactForce: 80 },
  ],
  switches: [{ id: 'breaker', x: 38, y: 0.15, width: 1.4, height: 1.4 }],
  doors: [{ id: 'shutter', x: 47, y: 0.8, width: 0.7, height: 4.4, opensWhen: 'breaker' }],
  checkpoints: [
    { id: 'west-bay', x: -43, y: 2.15, width: 1, height: 1.5 },
    { id: 'central-bay', x: -4, y: 2.15, width: 1, height: 1.5 },
    { id: 'east-bay', x: 49, y: 2.15, width: 1, height: 1.5 },
  ],
  movingPlatforms: [], hazards: [],
  pickups: [{ id: 'foundry-swift', kind: 'swift', x: -20, y: 0.5, width: 0.9, height: 0.9, durationTicks: 210, respawnTicks: 180 }],
  exit: { id: 'foundry-beacon', x: 69, y: 2, width: 1.6, height: 2 },
};
