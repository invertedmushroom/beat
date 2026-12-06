import type { PlatformerLevel } from '../levelSchema';

export const vault: PlatformerLevel = {
  id: 'vault',
  name: 'Sluice Vault',
  worldBounds: { width: 96, height: 20 },
  sky: ['#1e3247', '#537b87', '#d8b77c'],
  goal: {
    locked: 'Weight both plates & hit the timed switch · 2 / Right-click to tether',
    open: 'Vault unlocked · Zip to the upper beacon →',
  },
  spawns: [{ x: -41, y: 2.2 }, { x: -39.5, y: 2.2 }],
  solids: [
    { id: 'west-hall', x: -27, y: 5, width: 42, height: 4 },
    { id: 'center-deck', x: 14, y: 5, width: 16, height: 4 },
    { id: 'east-bay', x: 35, y: 5, width: 26, height: 4 },
    { id: 'beacon-deck', x: 40, y: 1.4, width: 10, height: 0.5 },
  ],
  oneWay: [
    { id: 'shelf-ledge', x: -26, y: 0.2, width: 8, height: 0.28 },
    { id: 'switch-shelf', x: 19.5, y: -0.2, width: 4.2, height: 0.28 },
  ],
  bouncePads: [],
  presses: [],
  movingPlatforms: [],
  switches: [
    { id: 'west-plate', mode: 'pressure', x: -20, y: 2.45, width: 1.5, height: 1.1 },
    { id: 'east-plate', mode: 'pressure', x: -15, y: 2.45, width: 1.5, height: 1.1 },
    { id: 'surge-switch', mode: 'timed', durationTicks: 210, x: 19.5, y: -0.9, width: 1.5, height: 1.1 },
  ],
  doors: [
    { id: 'vault-gate', x: -9.5, y: 0.65, width: 0.65, height: 4.7, opensWhen: ['west-plate', 'east-plate'] },
    { id: 'surge-gate', x: 21.3, y: 0.65, width: 0.65, height: 4.7, opensWhen: 'surge-switch' },
  ],
  crates: [
    { id: 'crate-west', x: -35, y: 2.5, width: 0.96, height: 0.96 },
    { id: 'crate-shelf', x: -26, y: -0.45, width: 0.96, height: 0.96 },
    { id: 'crate-chasm', x: 11, y: 2.5, width: 0.96, height: 0.96 },
  ],
  anchors: [
    { id: 'chasm-ring', x: 0, y: -0.8, radius: 0.45 },
    { id: 'spire-ring', x: 32, y: -1.4, radius: 0.45 },
  ],
  npcs: [
    { id: 'courtyard-beetle', kind: 'walker', x: -29, y: 2.55, width: 0.9, height: 0.78, patrolRadius: 3.2, aggroRange: 5.5, speed: 2.6 },
    { id: 'spire-sentinel', kind: 'drone', x: 29, y: -0.4, width: 0.92, height: 0.72, patrolRadius: 3.5, aggroRange: 10.5, speed: 3.6, fireCooldownTicks: 84 },
  ],
  pickups: [
    { id: 'vault-feather', kind: 'feather', x: 14, y: 0.5, width: 0.9, height: 0.9, durationTicks: 240, respawnTicks: 180 },
  ],
  checkpoints: [
    { id: 'vault-mid', x: -7.2, y: 2.15, width: 1, height: 1.5 },
    { id: 'east-vault', x: 24.5, y: 2.15, width: 1, height: 1.5 },
  ],
  hazards: [
    { id: 'chasm-water', x: 0, y: 7, width: 12, height: 1.4 },
  ],
  exit: { id: 'vault-beacon', x: 42, y: 0.15, width: 1.6, height: 2 },
};
