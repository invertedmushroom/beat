import { describe, expect, it } from 'vitest';
import { levelById, startingLevels } from './levels';
import { validatePlatformerLevel } from './levelSchema';
import { buildPlatformerNavGraph, findNavPath, findTapNavPath, getPlatformerNavGraph, RIDER_TRAVERSAL_PROFILE } from './navGraph';
import { npcTraversalProfile } from './npcs';

const caverns = levelById('caverns');
const floodgate = levelById('floodgate');
const gatekeeper = levelById('gatekeeper');
const powderworks = levelById('powderworks');
const vault = levelById('vault');

describe('platformer Link-Graph A*', () => {
  it('lets riders cross a floor hazard, keeps climbers clear, and respects closed doors', () => {
    const level = {
      ...vault, oneWay: [], bouncePads: [], switches: [], doors: [],
      solids: [{ id: 'floor', x: 0, y: 1, width: 20, height: 2 }],
      hazards: [{ id: 'spikes', x: 0, y: -0.5, width: 0.2, height: 1 }],
    };
    const left = { x: -7, y: -0.71 };
    const right = { x: 7, y: -0.71 };
    const graph = buildPlatformerNavGraph(level);
    expect(findTapNavPath(level, left, right, {}, 10)?.at(-1)?.x).toBeCloseTo(right.x, 0);
    expect(findNavPath(graph, left, right, {}, 10)).toBeUndefined();
    expect(findNavPath(graph, left, { x: -4, y: left.y }, {}, 10)).toBeDefined();

    const gateGraph = getPlatformerNavGraph(caverns);
    const besideGate = { x: -6.4, y: 5.29 };
    const insideGate = { x: -5.7, y: 5.29 };
    expect(findNavPath(gateGraph, besideGate, insideGate, {}, 10)).toBeUndefined();
    expect(findNavPath(gateGraph, besideGate, insideGate, { 'echo-switch': 5 }, 10)?.at(-1)?.x).toBe(insideGate.x);
    const approach = findNavPath(gateGraph, { x: -10, y: 5.29 }, insideGate, {}, 10);
    expect(approach?.at(-1)?.x).toBe(besideGate.x);
  });

  it('routes around low-ceiling overhangs via the vertical shaft in Tidal Caverns', () => {
    const graph = getPlatformerNavGraph(caverns);
    // Start directly underneath low-ceiling (-24, width 18 -> [-33, -15], y = 3.0) and target echo-switch on upper-gallery (-30, -2.55).
    const path = findNavPath(graph, { x: -30, y: 5.29 }, { x: -30, y: -2.31 }, {}, 0);
    expect(path).toBeDefined();
    expect(path!.length).toBeGreaterThanOrEqual(4);
    // Must travel east into the shaft opening (x > -15) before climbing above low-ceiling (y < 2.2).
    const firstHighIdx = path!.findIndex(w => w.y < 2.2);
    expect(firstHighIdx).toBeGreaterThan(0);
    const maxShaftXBeforeClimb = Math.max(...path!.slice(0, firstHighIdx + 1).map(w => w.x));
    expect(maxShaftXBeforeClimb).toBeGreaterThan(-15.5);
    // Must use jump/doubleJump actions to ascend and reach echo-switch on upper-gallery.
    expect(path!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(true);
    const final = path![path!.length - 1];
    expect(final.x).toBeCloseTo(-30, 0);
    expect(final.y).toBeLessThan(-1.8);
  });

  it('gates door-crossing edges dynamically from live switch state without rebuilding the graph', () => {
    const graphA = getPlatformerNavGraph(caverns);
    const graphB = getPlatformerNavGraph(caverns);
    expect(graphB).toBe(graphA);

    // cavern-gate stands at x = -5.5 and opens when echo-switch is active.
    const blocked = findNavPath(graphA, { x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, {}, 10);
    expect(blocked).toBeUndefined();

    const opened = findNavPath(graphA, { x: -10, y: 5.29 }, { x: -1.5, y: 5.29 }, { 'echo-switch': 5 }, 10);
    expect(opened).toBeDefined();
    expect(opened![opened!.length - 1].x).toBeCloseTo(-1.5, 0);

    // sanctum-gate stands at x = 25 and opens when grotto-plate is active.
    const sanctumBlocked = findNavPath(graphA, { x: 20, y: 5.29 }, { x: 41, y: 0.79 }, { 'echo-switch': 5 }, 10);
    expect(sanctumBlocked).toBeUndefined();

    const sanctumOpen = findNavPath(
      graphA,
      { x: 20, y: 5.29 },
      { x: 41, y: 0.79 },
      { 'echo-switch': 5, 'grotto-plate': 10 },
      10,
    );
    expect(sanctumOpen).toBeDefined();
    // Should ride chimney-pad onto sanctum-ledge.
    expect(sanctumOpen!.some(w => w.action === 'bouncePad')).toBe(true);
    expect(sanctumOpen![sanctumOpen!.length - 1].x).toBeCloseTo(41, 0);
    expect(sanctumOpen![sanctumOpen!.length - 1].y).toBeLessThan(1.5);
  });

  it('supports oneWayDrop downward traversal through shaft shelves without downward jump-in-place edges', () => {
    const graph = getPlatformerNavGraph(caverns);
    // Standing on shaft-step-2 (-11, top = 0.36 -> standY = -0.35), descend to floor directly below (-11, 5.29).
    const down = findNavPath(graph, { x: -11, y: -0.35 }, { x: -11, y: 5.29 }, {}, 0);
    expect(down).toBeDefined();
    expect(down!.some(w => w.action === 'oneWayDrop')).toBe(true);
    expect(down!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
    expect(down![down!.length - 1].y).toBeGreaterThan(4.5);

    // Regression (tap to move.beat): descending from vault shelf-ledge directly down to west-hall must use oneWayDrop, never jump.
    const vaultGraph = getPlatformerNavGraph(vault);
    const vaultDown = findNavPath(vaultGraph, { x: -24.63, y: -0.65 }, { x: -24.63, y: 2.29 }, {}, 0);
    expect(vaultDown).toBeDefined();
    expect(vaultDown!.some(w => w.action === 'oneWayDrop')).toBe(true);
    expect(vaultDown!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
  });

  it('builds deterministic, valid, in-bounds graphs across all seven campaign stages', () => {
    expect(startingLevels.map(l => l.id)).toEqual(['floodgate', 'bellows', 'pressworks', 'vault', 'caverns', 'gatekeeper', 'powderworks']);
    for (const { id } of startingLevels) {
      const level = levelById(id);
      expect(() => validatePlatformerLevel(level)).not.toThrow();
      const g1 = buildPlatformerNavGraph(level);
      const g2 = buildPlatformerNavGraph(level);
      expect(g1.nodes).toEqual(g2.nodes);
      expect(g1.edges).toEqual(g2.edges);
      expect(g1.nodes.length).toBeGreaterThan(10);
      // Never emit out-of-bounds nodes on top of outer ceiling slabs (e.g. cavern-roof).
      for (const n of g1.nodes) {
        expect(Math.abs(n.y)).toBeLessThanOrEqual(level.worldBounds.height / 2);
      }
    }
    const graph = getPlatformerNavGraph(caverns);
    const r1 = findNavPath(graph, { x: -41, y: 5.29 }, { x: -21, y: -2.31 }, {}, 0);
    const r2 = findNavPath(graph, { x: -41, y: 5.29 }, { x: -21, y: -2.31 }, {}, 0);
    expect(r1).toEqual(r2);
  });

  it('gates breakable-crossing edges dynamically from broken state without rebuilding the graph', () => {
    const graphA = getPlatformerNavGraph(powderworks);
    const graphB = getPlatformerNavGraph(powderworks);
    expect(graphB).toBe(graphA);

    // breach-wall seals Room 1 -> Room 2 at x = -22.
    expect(findNavPath(graphA, { x: -28, y: 5.29 }, { x: -19, y: 5.29 }, {}, 10)).toBeUndefined();
    const breached = findNavPath(graphA, { x: -28, y: 5.29 }, { x: -19, y: 5.29 }, {}, 10, { broken: { 'breach-wall': 4 } });
    expect(breached).toBeDefined();
    expect(breached!.at(-1)?.x).toBeCloseTo(-19, 0);

    // vault-wall seals the elevated foundry-switch chamber at x = -7.4.
    expect(findNavPath(graphA, { x: -11.5, y: 2.75 }, { x: 0.5, y: 0.44 }, {}, 10)).toBeUndefined();
    const vaultOpen = findNavPath(graphA, { x: -11.5, y: 2.75 }, { x: 0.5, y: 0.44 }, {}, 10, { broken: { 'vault-wall': 8 } });
    expect(vaultOpen).toBeDefined();
    expect(vaultOpen!.at(-1)?.x).toBeCloseTo(0.5, 0);
  });

  it('respects actor TraversalProfile speed/size/airJumps and caches graphs per profile', () => {
    const stalkerSpec = caverns.npcs!.find(n => n.id === 'cavern-stalker')!;
    const climberProfile = npcTraversalProfile(stalkerSpec);
    const riderGraph = getPlatformerNavGraph(caverns, RIDER_TRAVERSAL_PROFILE);
    const climberGraph = getPlatformerNavGraph(caverns, climberProfile);
    expect(climberGraph).not.toBe(riderGraph);
    expect(getPlatformerNavGraph(caverns, climberProfile)).toBe(climberGraph);

    // Every jump/doubleJump step planned for cavern-stalker (3.3 m/s) stays within its real horizontal reach.
    const route = findNavPath(climberGraph, stalkerSpec, { x: -18, y: -2.3 }, {}, 0);
    expect(route).toBeDefined();
    let prev = { x: stalkerSpec.x, y: stalkerSpec.y };
    for (const wp of route!) {
      if (wp.action === 'jump' || wp.action === 'doubleJump') {
        expect(Math.abs(wp.x - prev.x)).toBeLessThan(3.4);
      }
      prev = wp;
    }
    expect(route![route!.length - 1].y).toBeLessThan(-1.8);

    // A profile with airJumps: 0 emits no doubleJump edges.
    const groundOnly = buildPlatformerNavGraph(caverns, { ...RIDER_TRAVERSAL_PROFILE, airJumps: 0 });
    expect(groundOnly.edges.flat().some(e => e.action === 'doubleJump')).toBe(false);
  });

  it('drops off platform edges instead of jumping downward when a safe lower floor exists', () => {
    const graph = getPlatformerNavGraph(caverns);
    const downRoutes = [
      // shaft-step-1 right edge -> floor beside cavern-gate
      findNavPath(graph, { x: -9.35, y: 3.45 }, { x: -6.4, y: 5.29 }, {}, 0),
      // low-ceiling -> floor beside cavern-gate
      findNavPath(graph, { x: -16.0, y: 1.49 }, { x: -6.4, y: 5.29 }, {}, 0),
      // sump-bridge -> east cavern floor
      findNavPath(graph, { x: 5.0, y: 2.95 }, { x: 11.0, y: 5.29 }, {}, 0),
    ];
    for (const route of downRoutes) {
      expect(route).toBeDefined();
      expect(route!.some(w => w.action === 'drop' || w.action === 'oneWayDrop'), JSON.stringify(route)).toBe(true);
      expect(route!.some(w => w.action === 'jump' || w.action === 'doubleJump'), JSON.stringify(route)).toBe(false);
    }

    // Bounce-pad arc sampling must prune corner-clipping arcs into sanctum-ledge interior nodes (e.g. x = 34).
    const padNode = graph.nodes.find(n => n.bouncePad && n.surfaceId === 'chimney-pad')!;
    const padTargets = graph.edges[padNode.id].filter(e => e.action === 'bouncePad').map(e => graph.nodes[e.to]);
    expect(padTargets.length).toBe(1);
    expect(padTargets[0].x).toBeLessThan(32.5);

    // Gatekeeper boss chamber: exit stays gated until gatekeeper-warden is defeated, and bounce pad reaches catwalk.
    const bossGraph = getPlatformerNavGraph(gatekeeper);
    expect(findNavPath(bossGraph, { x: 10, y: 5.29 }, { x: 22.4, y: 5.29 }, {}, 10)).toBeUndefined();
    const afterBoss = findNavPath(bossGraph, { x: 10, y: 5.29 }, { x: 22.4, y: 5.29 }, { 'gatekeeper-warden': 5 }, 10);
    expect(afterBoss?.at(-1)?.x).toBeCloseTo(22.4, 0);
    const toCatwalk = findNavPath(bossGraph, { x: -16, y: 5.29 }, { x: -9.5, y: 1.15 }, {}, 10);
    expect(toCatwalk?.some(w => w.action === 'bouncePad')).toBe(true);
  });

  it('routes tap-to-move onto live moving platforms across their full deck and height envelope while respecting closed gates', () => {
    // West-docked ferry sits at x = -2.35 ([-4.05, -0.65]), deck top = 3.0 (standY = 2.29).
    for (const tap of [
      { x: -3.2, y: 2.5 },
      { x: -2.35, y: 0.9 }, // comfortably above deck
      { x: -1.2, y: 2.5 }, // far half of boat deck
      { x: -2.0, y: 3.7 }, // boat hull
    ]) {
      const route = findTapNavPath(floodgate, { x: -5.5, y: 2.26 }, tap, { sluice: 1 }, 5);
      expect(route, JSON.stringify(tap)).toBeDefined();
      expect(route!.at(-1)!.x).toBeCloseTo(tap.x, 1);
      expect(route!.at(-1)!.y).toBeCloseTo(2.29, 1);
    }

    // Closed gate blocks boarding from behind the gate; opening it routes straight through onto the ferry.
    expect(findTapNavPath(floodgate, { x: -12, y: 2.26 }, { x: -2.35, y: 2.5 }, {}, 5)).toBeUndefined();
    const throughGate = findTapNavPath(floodgate, { x: -12, y: 2.26 }, { x: -2.35, y: 2.5 }, { sluice: 1 }, 5);
    expect(throughGate?.at(-1)?.x).toBeCloseTo(-2.35, 1);

    // Ferry mid-harbour (unreachable from either quay) does not produce a bogus walk route.
    expect(findTapNavPath(floodgate, { x: -5.5, y: 2.26 }, { x: 2.5, y: 2.5 }, { sluice: 1 }, 135)).toBeUndefined();

    // East-docked ferry (toX = 7.35) can be boarded from east-quay when tapping above/across its deck.
    const fromEast = findTapNavPath(floodgate, { x: 12, y: 2.26 }, { x: 6.2, y: 1.1 }, { sluice: 1 }, 200);
    expect(fromEast?.at(-1)?.x).toBeCloseTo(6.2, 1);
  });

  it('preserves the launch node when replanning past the midpoint before a jump takeoff', () => {
    const stalkerSpec = caverns.npcs!.find(n => n.id === 'cavern-stalker')!;
    const climberGraph = getPlatformerNavGraph(caverns, npcTraversalProfile(stalkerSpec));
    // At x = -16.5 on low-ceiling, nearest node snaps to takeoff node (-15.45, 1.79).
    // findNavPath must prepend walk(-15.45) before doubleJump(-12.65) so the climber clears upper-gallery.
    const route = findNavPath(climberGraph, { x: -16.5, y: 1.81 }, { x: -22, y: -2.31 }, {}, 0);
    expect(route).toBeDefined();
    expect(route![0].action).toBe('walk');
    expect(route![0].x).toBeCloseTo(-15.45, 1);
    expect(route![1].action).toBe('doubleJump');
    expect(route![1].x).toBeCloseTo(-12.65, 1);
  });

  it('connects Gatekeeper crown-perch directly to lower catwalks via downward jump instead of detouring through the floor bounce pad', () => {
    // crown-perch right edge (2.50, -1.85) -> east-catwalk left node (6.85, 1.15) is too wide for a walk-off drop,
    // so the graph should expose a direct downward jump across the gap while still using drop/oneWayDrop onto chamber-floor.
    const toEast = findTapNavPath(gatekeeper, { x: 2.3, y: -1.85 }, { x: 6.85, y: 1.15 }, {}, 10);
    expect(toEast).toBeDefined();
    expect(toEast!.some(w => w.action === 'jump')).toBe(true);
    expect(toEast!.some(w => w.action === 'bouncePad')).toBe(false);
    expect(toEast!.every(w => w.y < 2.0)).toBe(true);

    const toWest = findTapNavPath(gatekeeper, { x: -2.3, y: -1.85 }, { x: -6.85, y: 1.15 }, {}, 10);
    expect(toWest).toBeDefined();
    expect(toWest!.some(w => w.action === 'jump')).toBe(true);
    expect(toWest!.some(w => w.action === 'bouncePad')).toBe(false);

    // Dropping straight down onto chamber-floor still uses drop/oneWayDrop (never a redundant downward jump).
    const toFloor = findTapNavPath(gatekeeper, { x: 2.3, y: -1.85 }, { x: 5.75, y: 5.29 }, {}, 10);
    expect(toFloor).toBeDefined();
    expect(toFloor!.some(w => w.action === 'drop' || w.action === 'oneWayDrop')).toBe(true);
    expect(toFloor!.some(w => w.action === 'jump' || w.action === 'doubleJump')).toBe(false);
  });
});
