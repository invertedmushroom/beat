import { describe, expect, it } from 'vitest';
import { levelById, startingLevels } from './levels';
import { validatePlatformerLevel } from './levelSchema';
import { importTiledLevel, type TiledMap } from './tiled';

describe('Tiled platformer map importer', () => {
  it('supports Tiled 8-digit #AARRGGBB colors, group layers, class fallback, Ferry toTarget markers, and ignores hidden objects', () => {
    const map: TiledMap = {
      type: 'map',
      orientation: 'orthogonal',
      width: 40,
      height: 16,
      tilewidth: 32,
      tileheight: 32,
      properties: [
        { name: 'levelId', type: 'string', value: 'mini-dock' },
        { name: 'name', type: 'string', value: 'Mini Dock' },
        { name: 'skyZenith', type: 'color', value: '#ff101820' },
        { name: 'skyHorizon', type: 'color', value: '#ff223344' },
        { name: 'skyGlow', type: 'color', value: '#ff556677' },
      ],
      layers: [
        {
          name: 'World',
          type: 'group',
          layers: [
            {
              name: 'Solids',
              type: 'objectgroup',
              objects: [
                { id: 1, name: 'floor', x: 0, y: 12 * 32, width: 40 * 32, height: 4 * 32 },
                { id: 7, name: 'ramp', x: 12 * 32, y: 8 * 32, width: 4 * 32, height: 16, rotation: 90 },
                { id: 99, name: 'hidden-wall', x: 10 * 32, y: 8 * 32, width: 64, height: 64, visible: false },
              ],
            },
          ],
        },
        {
          name: 'Objects',
          type: 'objectgroup',
          objects: [
            { id: 2, name: 'spawn-a', class: 'Spawn', x: 4 * 32, y: 11 * 32, point: true },
            { id: 3, name: 'lever', class: 'Switch', x: 8 * 32, y: 11 * 32, width: 32, height: 32 },
            { id: 4, name: 'ferry-end', class: 'Marker', x: 28 * 32, y: 11 * 32, point: true },
            {
              id: 5,
              name: 'boat',
              class: 'Ferry',
              x: 12 * 32,
              y: 11 * 32,
              width: 96,
              height: 16,
              properties: [
                { name: 'startsWhen', type: 'object', value: 3 },
                { name: 'toTarget', type: 'object', value: 4 },
              ],
            },
            {
              id: 6,
              name: 'goal',
              class: 'Exit',
              x: 34 * 32,
              y: 10 * 32,
              width: 48,
              height: 64,
              properties: [{ name: 'requires', type: 'object', value: 3 }],
            },
          ],
        },
      ],
    };

    const level = importTiledLevel(map);
    expect(level.id).toBe('mini-dock');
    expect(level.sky).toEqual(['#101820', '#223344', '#556677']);
    expect(level.solids.map(s => s.id)).toEqual(['floor', 'ramp']);
    expect(level.solids[1]).toMatchObject({ x: -8.25, y: 2, width: 4, height: 0.5 });
    expect(level.solids[1].angle).toBeCloseTo(Math.PI / 2, 6);
    expect(level.movingPlatforms[0].startsWhen).toBe('lever');
    expect(level.movingPlatforms[0].toX).toBeCloseTo(8, 3);
    expect(level.exit.requires).toEqual(['lever']);
  });

  it('throws clear errors for missing Exit, unresolved object references, and unknown classes', () => {
    const base: TiledMap = {
      width: 20,
      height: 12,
      tilewidth: 32,
      tileheight: 32,
      layers: [{
        name: 'Objects',
        type: 'objectgroup',
        objects: [{ id: 1, name: 'sp', type: 'Spawn', x: 64, y: 128, point: true }],
      }],
    };
    expect(() => importTiledLevel(base)).toThrow(/missing an Exit/i);

    const badRef: TiledMap = {
      ...base,
      layers: [{
        name: 'Objects',
        type: 'objectgroup',
        objects: [
          { id: 1, name: 'sp', type: 'Spawn', x: 64, y: 128, point: true },
          { id: 2, name: 'd1', type: 'Door', x: 128, y: 128, width: 32, height: 64, properties: [{ name: 'opensWhen', type: 'object', value: 999 }] },
          { id: 3, name: 'ex', type: 'Exit', x: 512, y: 128, width: 32, height: 64 },
        ],
      }],
    };
    expect(() => importTiledLevel(badRef)).toThrow(/Unresolved Tiled object reference 999/);

    const badClass: TiledMap = {
      ...base,
      layers: [{
        name: 'Objects',
        type: 'objectgroup',
        objects: [{ id: 1, name: 'mystery', type: 'Dragon', x: 64, y: 128, width: 32, height: 32 }],
      }],
    };
    expect(() => importTiledLevel(badClass)).toThrow(/Unknown Beat Tiled object class/);
  });

  it('imports exploding barrels with respawnWhen/respawnTicks/blastRadius and Breakable blocks', () => {
    const map: TiledMap = {
      type: 'map',
      orientation: 'orthogonal',
      width: 40,
      height: 16,
      tilewidth: 32,
      tileheight: 32,
      properties: [{ name: 'levelId', type: 'string', value: 'blast-lab' }],
      layers: [
        {
          name: 'Solids',
          type: 'objectgroup',
          objects: [{ id: 1, name: 'floor', x: 0, y: 12 * 32, width: 40 * 32, height: 4 * 32 }],
        },
        {
          name: 'Breakables',
          type: 'objectgroup',
          objects: [{ id: 2, name: 'cracked-gate', x: 20 * 32, y: 9 * 32, width: 32, height: 96 }],
        },
        {
          name: 'Objects',
          type: 'objectgroup',
          objects: [
            { id: 3, name: 'spawn', class: 'Spawn', x: 4 * 32, y: 11 * 32, point: true },
            { id: 4, name: 'dispenser', class: 'Switch', x: 8 * 32, y: 11 * 32, width: 32, height: 32, properties: [{ name: 'mode', type: 'string', value: 'toggle' }] },
            {
              id: 5,
              name: 'powder-keg',
              class: 'Crate',
              x: 10 * 32,
              y: 11 * 32,
              width: 32,
              height: 32,
              properties: [
                { name: 'kind', type: 'string', value: 'barrel' },
                { name: 'respawnWhen', type: 'object', value: 4 },
                { name: 'respawnTicks', type: 'int', value: 180 },
                { name: 'blastRadius', type: 'float', value: 3.6 },
              ],
            },
            { id: 6, name: 'exit', class: 'Exit', x: 34 * 32, y: 10 * 32, width: 48, height: 64 },
          ],
        },
      ],
    };

    const level = importTiledLevel(map);
    expect(level.breakables).toHaveLength(1);
    expect(level.breakables![0].id).toBe('cracked-gate');
    expect(level.crates![0]).toMatchObject({
      id: 'powder-keg',
      kind: 'barrel',
      respawnWhen: 'dispenser',
      respawnTicks: 180,
      blastRadius: 3.6,
    });

    // Geometry-agnostic check: every live campaign `.tmj` imports and passes schema validation.
    expect(startingLevels.length).toBeGreaterThan(0);
    for (const { id } of startingLevels) {
      expect(() => validatePlatformerLevel(levelById(id))).not.toThrow();
    }
  });

  it('imports Encounter triggers with object-referenced requires/speakerId and inline Tiled barks', () => {
    const map: TiledMap = {
      type: 'map',
      orientation: 'orthogonal',
      width: 40,
      height: 16,
      tilewidth: 32,
      tileheight: 32,
      properties: [{ name: 'levelId', type: 'string', value: 'talk-lab' }],
      layers: [
        {
          name: 'Solids',
          type: 'objectgroup',
          objects: [{ id: 1, name: 'floor', x: 0, y: 12 * 32, width: 40 * 32, height: 4 * 32 }],
        },
        {
          name: 'Encounters',
          type: 'objectgroup',
          objects: [
            {
              id: 7,
              name: 'intro-zone',
              x: 6 * 32,
              y: 9 * 32,
              width: 96,
              height: 96,
              properties: [
                { name: 'encounterId', type: 'string', value: 'powderworks-warning' },
              ],
            },
            {
              id: 8,
              name: 'gate-bark',
              x: 16 * 32,
              y: 9 * 32,
              width: 96,
              height: 96,
              properties: [
                { name: 'speakerId', type: 'object', value: 4 },
                { name: 'speakerName', type: 'string', value: 'Watchman' },
                { name: 'text', type: 'string', value: 'Sluice is open — move!' },
                { name: 'tone', type: 'string', value: 'npc' },
                { name: 'durationTicks', type: 'int', value: 120 },
                { name: 'requires', type: 'object', value: 3 },
              ],
            },
          ],
        },
        {
          name: 'Objects',
          type: 'objectgroup',
          objects: [
            { id: 2, name: 'spawn', class: 'Spawn', x: 4 * 32, y: 11 * 32, point: true },
            { id: 3, name: 'lever', class: 'Switch', x: 8 * 32, y: 11 * 32, width: 32, height: 32 },
            { id: 4, name: 'watchman', class: 'Npc', x: 18 * 32, y: 11 * 32, width: 32, height: 32, properties: [{ name: 'kind', type: 'string', value: 'walker' }] },
            { id: 5, name: 'exit', class: 'Exit', x: 34 * 32, y: 10 * 32, width: 48, height: 64 },
          ],
        },
      ],
    };

    const level = importTiledLevel(map);
    expect(level.encounters).toHaveLength(2);
    expect(level.encounters![0]).toMatchObject({ id: 'intro-zone', encounterId: 'powderworks-warning' });
    expect(level.encounters![1]).toMatchObject({
      id: 'gate-bark',
      encounterId: 'gate-bark',
      speakerId: 'watchman',
      speakerName: 'Watchman',
      text: 'Sluice is open — move!',
      tone: 'npc',
      durationTicks: 120,
      requires: 'lever',
    });
  });
});
