import { describe, expect, it } from 'vitest';
import { levelById, startingLevels } from './levels';
import { validatePlatformerLevel } from './levelSchema';
import { buildPlatformerNavGraph, findNavPath, findTapNavPath, getPlatformerNavGraph, RIDER_TRAVERSAL_PROFILE } from './navGraph';
import { npcTraversalProfile } from './npcs';
import { bossFixture, cavernFixture, ferryFixture, powderFixture, vaultFixture } from './testFixtures';

describe('platformer Link-Graph A*', () => {
  it('lets riders cross a floor hazard, keeps climbers clear, and respects closed doors', () => {
    const level = {
      ...vaultFixture, oneWay: [], bouncePads: [], switches: [], doors: [],
      solids: [{ id: 'floor', x: 0, y: 1, width: 20, height: 2 }],
      hazards: [{ id: 'spikes', x: 0, y: -0.5, width: 0.2, height: 1 }],
    };
    const left = { x: -7, y: -0.71 };
    const right = { x: 7, y: -0.71 };
    const graph = buildPlatformerNavGraph(level);
    expect(findTapNavPath(level, left, right, {}, 10)?.at(-1)?.x).toBeCloseTo(right.x, 0);
    expect(findNavPath(graph, left, right, {}, 10)).toBeUndefined();
    expect(findNavPath(graph, left, { x: -4, y: left.y }, {}, 10)).toBeDefined();

    const gateGraph = getPlatformerNavGraph(cavernFixture);
    const besideGate = { x: -6.4, y: 5.29 };
    const insideGate = { x: -5.7, y: 5.29 };
    expect(findNavPath(gateGraph, besideGate, insideGate, {}, 10)).toBeUndefined();
    expect(findNavPath(gateGraph, besideGate, insideGate, { 'echo-switch': 5 }, 10)?.at(-1)?.x).toBe(insideGate.x);
    const approach = findNavPath(gateGraph, { x: -10, y: 5.29 }, insideGate, {}, 10);
    expect(approach?.at(-1)?.x).toBe(besideGate.x);
  });

  it('routes around low-ceiling overhangs via the vertical shaft', () => {
    const graph = getPlatformerNavGraph(cavernFixture);
    const path = findNavPath(graph, { x: -30, y: 5.29 }, { x: -30, y: -2.31 }, {}, 0);
    expect(path).toBeDefined();
    expect(path!.length).toBeGreaterThanOrEqual(4);
    const firstHighIdx = path!.findIndex(w => w.y < 2.2);
    expect(firstHighIdx).toBeGreaterThan(0);
    const maxShaftXBeforeClimb = Math.max(...path!.slice(0, firstHighIdx + 1).map(w => w.x));
    expect(maxShaftXBeforeClimb).toBeGreaterThan(-15.5);
    expect(path!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(true);
    const final = path![path!.length - 1];
    expect(final.x).toBeCloseTo(-30, 0);
    expect(final.y).toBeLessThan(-1.8);
  });

  it('gates door-crossing edges dynamically from live switch state without rebuilding the graph', () => {
    const graphA = getPlatformerNavGraph(cavernFixture);
    const graphB = getPlatformerNavGraph(cavernFixture);
    expect(graphB).toBe(graphA);

    expect(findNavPath(graphA, { x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, {}, 10)).toBeUndefined();
    const opened = findNavPath(graphA, { x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, { 'echo-switch': 5 }, 10);
    expect(opened?.at(-1)?.x).toBeCloseTo(-1.5, 0);

    expect(findNavPath(graphA, { x: 20, y: 5.29 }, { x: 41, y: 0.79 }, { 'echo-switch': 5 }, 10)).toBeUndefined();
    const sanctumOpen = findNavPath(
      graphA,
      { x: 20, y: 5.29 },
      { x: 41, y: 0.79 },
      { 'echo-switch': 5, 'grotto-plate': 10 },
      10,
    );
    expect(sanctumOpen).toBeDefined();
    expect(sanctumOpen!.some(w => w.action === 'bouncePad')).toBe(true);
    expect(sanctumOpen!.at(-1)!.x).toBeCloseTo(41, 0);
    expect(sanctumOpen!.at(-1)!.y).toBeLessThan(1.5);
  });

  it('supports oneWayDrop downward traversal through shaft shelves without downward jump-in-place edges', () => {
    const graph = getPlatformerNavGraph(cavernFixture);
    const down = findNavPath(graph, { x: -11, y: -0.35 }, { x: -11, y: 5.29 }, {}, 0);
    expect(down).toBeDefined();
    expect(down!.some(w => w.action === 'oneWayDrop')).toBe(true);
    expect(down!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
    expect(down!.at(-1)!.y).toBeGreaterThan(4.5);

    const vaultGraph = getPlatformerNavGraph(vaultFixture);
    const vaultDown = findNavPath(vaultGraph, { x: -25.4, y: -0.65 }, { x: -25.4, y: 2.29 }, {}, 0);
    expect(vaultDown).toBeDefined();
    expect(vaultDown!.some(w => w.action === 'oneWayDrop')).toBe(true);
    expect(vaultDown!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
  });

  it('builds deterministic, valid, in-bounds graphs across all live campaign stages', () => {
    expect(startingLevels.length).toBeGreaterThan(0);
    for (const { id } of startingLevels) {
      const level = levelById(id);
      expect(() => validatePlatformerLevel(level)).not.toThrow();
      const g1 = buildPlatformerNavGraph(level);
      const g2 = buildPlatformerNavGraph(level);
      expect(g1.nodes).toEqual(g2.nodes);
      expect(g1.edges).toEqual(g2.edges);
      expect(g1.nodes.length).toBeGreaterThan(5);
      for (const n of g1.nodes) {
        expect(Math.abs(n.y)).toBeLessThanOrEqual(level.worldBounds.height / 2);
      }
    }
  });

  it('gates breakable-crossing edges dynamically from broken state without rebuilding the graph', () => {
    const graphA = getPlatformerNavGraph(powderFixture);
    const graphB = getPlatformerNavGraph(powderFixture);
    expect(graphB).toBe(graphA);

    expect(findNavPath(graphA, { x: -24, y: 5.29 }, { x: -12, y: 5.29 }, {}, 10)).toBeUndefined();
    const breached = findNavPath(graphA, { x: -24, y: 5.29 }, { x: -12, y: 5.29 }, {}, 10, { broken: { 'breach-wall': 4 } });
    expect(breached?.at(-1)?.x).toBeCloseTo(-12, 0);

    expect(findNavPath(graphA, { x: -2, y: 5.29 }, { x: 10, y: 5.29 }, {}, 10)).toBeUndefined();
    const vaultOpen = findNavPath(graphA, { x: -2, y: 5.29 }, { x: 10, y: 5.29 }, {}, 10, { broken: { 'vault-wall': 8 } });
    expect(vaultOpen?.at(-1)?.x).toBeCloseTo(10, 0);
  });

  it('respects actor TraversalProfile speed/size/airJumps and caches graphs per profile', () => {
    const stalkerSpec = cavernFixture.npcs!.find(n => n.id === 'cavern-stalker')!;
    const climberProfile = npcTraversalProfile(stalkerSpec);
    const riderGraph = getPlatformerNavGraph(cavernFixture, RIDER_TRAVERSAL_PROFILE);
    const climberGraph = getPlatformerNavGraph(cavernFixture, climberProfile);
    expect(climberGraph).not.toBe(riderGraph);
    expect(getPlatformerNavGraph(cavernFixture, climberProfile)).toBe(climberGraph);

    const route = findNavPath(climberGraph, stalkerSpec, { x: -18, y: -2.3 }, {}, 0);
    expect(route).toBeDefined();
    let prev = { x: stalkerSpec.x, y: stalkerSpec.y };
    for (const wp of route!) {
      if (wp.action === 'jump' || wp.action === 'doubleJump') {
        expect(Math.abs(wp.x - prev.x)).toBeLessThan(3.4);
      }
      prev = wp;
    }
    expect(route!.at(-1)!.y).toBeLessThan(-1.8);

    const groundOnly = buildPlatformerNavGraph(cavernFixture, { ...RIDER_TRAVERSAL_PROFILE, airJumps: 0 });
    expect(groundOnly.edges.flat().some(e => e.action === 'doubleJump')).toBe(false);
  });

  it('drops off platform edges instead of jumping downward when a safe lower floor exists', () => {
    const graph = getPlatformerNavGraph(cavernFixture);
    const downRoutes = [
      findNavPath(graph, { x: -9.35, y: 3.45 }, { x: -6.4, y: 5.29 }, {}, 0),
      findNavPath(graph, { x: -16.0, y: 1.49 }, { x: -6.4, y: 5.29 }, {}, 0),
      findNavPath(graph, { x: 5.0, y: 2.95 }, { x: 11.0, y: 5.29 }, {}, 0),
    ];
    for (const route of downRoutes) {
      expect(route).toBeDefined();
      expect(route!.some(w => w.action === 'drop' || w.action === 'oneWayDrop'), JSON.stringify(route)).toBe(true);
      expect(route!.some(w => w.action === 'jump' || w.action === 'doubleJump'), JSON.stringify(route)).toBe(false);
    }

    const padNode = graph.nodes.find(n => n.bouncePad && n.surfaceId === 'chimney-pad')!;
    const padTargets = graph.edges[padNode.id].filter(e => e.action === 'bouncePad').map(e => graph.nodes[e.to]);
    expect(padTargets.length).toBe(1);
    expect(padTargets[0].x).toBeLessThan(32.5);

    const bossGraph = getPlatformerNavGraph(bossFixture);
    expect(findNavPath(bossGraph, { x: 10, y: 5.29 }, { x: 22.4, y: 5.29 }, {}, 10)).toBeUndefined();
    const afterBoss = findNavPath(bossGraph, { x: 10, y: 5.29 }, { x: 22.4, y: 5.29 }, { 'gatekeeper-warden': 5 }, 10);
    expect(afterBoss?.at(-1)?.x).toBeCloseTo(22.4, 0);
    const toCatwalk = findNavPath(bossGraph, { x: -16, y: 5.29 }, { x: -9.5, y: 1.15 }, {}, 10);
    expect(toCatwalk?.some(w => w.action === 'bouncePad')).toBe(true);
  });

  it('routes tap-to-move onto live moving platforms across their full deck and height envelope while respecting closed gates', () => {
    for (const tap of [
      { x: -3.2, y: 2.5 },
      { x: -2.35, y: 0.9 },
      { x: -1.2, y: 2.5 },
      { x: -2.0, y: 3.7 },
    ]) {
      const route = findTapNavPath(ferryFixture, { x: -5.5, y: 2.29 }, tap, { sluice: 1 }, 5);
      expect(route, JSON.stringify(tap)).toBeDefined();
      expect(route!.at(-1)!.x).toBeCloseTo(tap.x, 1);
      expect(route!.at(-1)!.y).toBeCloseTo(2.29, 1);
    }

    expect(findTapNavPath(ferryFixture, { x: -12, y: 2.29 }, { x: -2.35, y: 2.5 }, {}, 5)).toBeUndefined();
    const throughGate = findTapNavPath(ferryFixture, { x: -12, y: 2.29 }, { x: -2.35, y: 2.5 }, { sluice: 1 }, 5);
    expect(throughGate?.at(-1)?.x).toBeCloseTo(-2.35, 1);

    expect(findTapNavPath(ferryFixture, { x: -5.5, y: 2.29 }, { x: 2.5, y: 2.5 }, { sluice: 1 }, 135)).toBeUndefined();

    const fromEast = findTapNavPath(ferryFixture, { x: 12, y: 2.29 }, { x: 6.2, y: 1.1 }, { sluice: 1 }, 200);
    expect(fromEast?.at(-1)?.x).toBeCloseTo(6.2, 1);
  });

  it('preserves the launch node when replanning past the midpoint before a jump takeoff', () => {
    const stalkerSpec = cavernFixture.npcs!.find(n => n.id === 'cavern-stalker')!;
    const climberGraph = getPlatformerNavGraph(cavernFixture, npcTraversalProfile(stalkerSpec));
    const route = findNavPath(climberGraph, { x: -16.5, y: 1.81 }, { x: -22, y: -2.31 }, {}, 0);
    expect(route).toBeDefined();
    expect(route![0].action).toBe('walk');
    expect(route![0].x).toBeCloseTo(-15.45, 1);
    expect(route![1].action).toBe('doubleJump');
    expect(route![1].x).toBeCloseTo(-12.65, 1);
  });

  it('connects crown-perch directly to lower catwalks via downward jump instead of detouring through the floor bounce pad', () => {
    const toEast = findTapNavPath(bossFixture, { x: 2.3, y: -1.85 }, { x: 6.85, y: 1.15 }, {}, 10);
    expect(toEast).toBeDefined();
    expect(toEast!.some(w => w.action === 'jump')).toBe(true);
    expect(toEast!.some(w => w.action === 'bouncePad')).toBe(false);
    expect(toEast!.every(w => w.y < 2.0)).toBe(true);

    const toWest = findTapNavPath(bossFixture, { x: -2.3, y: -1.85 }, { x: -6.85, y: 1.15 }, {}, 10);
    expect(toWest).toBeDefined();
    expect(toWest!.some(w => w.action === 'jump')).toBe(true);
    expect(toWest!.some(w => w.action === 'bouncePad')).toBe(false);

    const toFloor = findTapNavPath(bossFixture, { x: 2.3, y: -1.85 }, { x: 5.75, y: 5.29 }, {}, 10);
    expect(toFloor).toBeDefined();
    expect(toFloor!.some(w => w.action === 'drop' || w.action === 'oneWayDrop')).toBe(true);
    expect(toFloor!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
  });
});
