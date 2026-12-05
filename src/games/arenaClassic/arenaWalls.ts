import type { WorldBounds } from '../types';

export function arenaWalls({ width, height }: WorldBounds) {
  const x = width / 2, y = height / 2, wall = 0.55;
  return [
    { id: 'top', x: 0, y: -y - wall, halfWidth: x + wall, halfHeight: wall },
    { id: 'bottom', x: 0, y: y + wall, halfWidth: x + wall, halfHeight: wall },
    { id: 'left', x: -x - wall, y: 0, halfWidth: wall, halfHeight: y + wall },
    { id: 'right', x: x + wall, y: 0, halfWidth: wall, halfHeight: y + wall },
  ];
}
