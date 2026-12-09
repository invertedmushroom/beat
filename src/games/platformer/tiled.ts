import type { Vec2 } from '../../render/camera';
import {
  validatePlatformerLevel,
  type AnchorSpec,
  type BossSpec,
  type CrateKind,
  type CrateSpec,
  type DoorSpec,
  type EncounterTone,
  type EncounterTriggerSpec,
  type ExitSpec,
  type Ferry,
  type NpcKind,
  type NpcSpec,
  type PickupKind,
  type PickupSpec,
  type PlatformerLevel,
  type Rect,
  type SpringPress,
  type SwitchMode,
  type SwitchSpec,
} from './levelSchema';

export type TiledProperty = {
  name: string;
  type?: string;
  propertytype?: string;
  value: unknown;
};

export type TiledObject = {
  id: number;
  name?: string;
  type?: string;
  class?: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  rotation?: number;
  point?: boolean;
  ellipse?: boolean;
  visible?: boolean;
  properties?: readonly TiledProperty[];
};

export type TiledLayer = {
  id?: number;
  name: string;
  type: string;
  visible?: boolean;
  opacity?: number;
  class?: string;
  objects?: readonly TiledObject[];
  layers?: readonly TiledLayer[];
  properties?: readonly TiledProperty[];
};

export type TiledMap = {
  type?: 'map';
  orientation?: string;
  nextlayerid?: number;
  nextobjectid?: number;
  width: number;
  height: number;
  tilewidth: number;
  tileheight: number;
  layers: readonly TiledLayer[];
  properties?: readonly TiledProperty[];
};

const DEFAULT_SKY: [string, string, string] = ['#1b2336', '#334d61', '#6e8c8c'];
const DEFAULT_GOAL = {
  locked: 'Activate switches to open the exit',
  open: 'Exit open · Reach the beacon →',
};

const LAYER_DEFAULT_CLASS: Record<string, string> = {
  solids: 'Solid',
  oneway: 'OneWay',
  bouncepads: 'BouncePad',
  switches: 'Switch',
  doors: 'Door',
  ferries: 'Ferry',
  movingplatforms: 'Ferry',
  presses: 'Press',
  pickups: 'Pickup',
  crates: 'Crate',
  breakables: 'Breakable',
  cracked: 'Breakable',
  anchors: 'Anchor',
  npcs: 'Npc',
  boss: 'Boss',
  encounters: 'Encounter',
  triggers: 'Encounter',
  checkpoints: 'Checkpoint',
  hazards: 'Hazard',
  spawns: 'Spawn',
  exit: 'Exit',
};

/**
 * Pure converter from a Tiled JSON map (`.tmj`) into a validated Beat `PlatformerLevel`.
 * Supports rotated solids/ramps, Tiled native object-reference properties (`type: "object"`),
 * layer-implied classes, and full validation through `validatePlatformerLevel()`.
 */
export function importTiledLevel(map: TiledMap, fallbackId = 'tiled-level'): PlatformerLevel {
  if (!map || !Array.isArray(map.layers) || !(map.width > 0) || !(map.height > 0) || !(map.tilewidth > 0) || !(map.tileheight > 0)) {
    throw new Error('Invalid Tiled map header: width, height, tilewidth, tileheight, and layers are required');
  }

  const mapProps = propsMap(map.properties);
  const ppm = optPosNumber(mapProps.get('pixelsPerMeter')) ?? map.tilewidth;
  const mapPxW = map.width * map.tilewidth;
  const mapPxH = map.height * map.tileheight;
  const worldBounds = {
    width: round4(mapPxW / ppm),
    height: round4(mapPxH / ppm),
  };

  const id = optString(mapProps.get('levelId')) ?? fallbackId;
  const name = optString(mapProps.get('name')) ?? id;
  const goal = {
    locked: optString(mapProps.get('goalLocked')) ?? DEFAULT_GOAL.locked,
    open: optString(mapProps.get('goalOpen')) ?? DEFAULT_GOAL.open,
  };
  const sky: [string, string, string] = [
    normalizeTiledColor(optString(mapProps.get('skyZenith'))) ?? DEFAULT_SKY[0],
    normalizeTiledColor(optString(mapProps.get('skyHorizon'))) ?? DEFAULT_SKY[1],
    normalizeTiledColor(optString(mapProps.get('skyGlow'))) ?? DEFAULT_SKY[2],
  ];

  // Collect all objects across nested group layers, carrying any layer-level default class.
  const entries: Array<{ obj: TiledObject; kind: string; props: Map<string, TiledProperty>; beatId: string }> = [];
  const idByTiledId = new Map<number, string>();
  const posByTiledId = new Map<number, Vec2>();

  const toWorldPoint = (px: number, py: number): Vec2 => ({
    x: round4((px - mapPxW / 2) / ppm),
    y: round4((py - mapPxH / 2) / ppm),
  });

  const toWorldRect = (obj: TiledObject, beatId: string): Rect => {
    const wPx = obj.width ?? 0;
    const hPx = obj.height ?? 0;
    const deg = obj.rotation ?? 0;
    const rad = (deg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // Tiled rotates rectangle objects clockwise around their top-left corner (obj.x, obj.y).
    const cxPx = obj.x + (wPx / 2) * cos - (hPx / 2) * sin;
    const cyPx = obj.y + (wPx / 2) * sin + (hPx / 2) * cos;
    const center = toWorldPoint(cxPx, cyPx);
    const angle = Math.abs(rad) > 1e-6 ? round6(rad) : undefined;
    return {
      id: beatId,
      x: center.x,
      y: center.y,
      width: round4(wPx / ppm),
      height: round4(hPx / ppm),
      ...(angle !== undefined ? { angle } : {}),
    };
  };

  const walkLayers = (layers: readonly TiledLayer[], inheritedClass?: string) => {
    for (const layer of layers) {
      if (layer.visible === false) continue;
      const layerClass = layer.class || LAYER_DEFAULT_CLASS[layer.name.toLowerCase().replace(/[^a-z]/g, '')] || inheritedClass;
      if (layer.type === 'group' && layer.layers) {
        walkLayers(layer.layers, layerClass);
        continue;
      }
      if (layer.type !== 'objectgroup' || !layer.objects) continue;
      for (const obj of layer.objects) {
        if (obj.visible === false) continue;
        const kind = normalizeKind(obj.type || obj.class || layerClass || '');
        const props = propsMap(obj.properties);
        const beatId = (obj.name?.trim() || optString(props.get('id')) || `${kind.toLowerCase() || 'obj'}-${obj.id}`).trim();
        idByTiledId.set(obj.id, beatId);
        posByTiledId.set(
          obj.id,
          obj.point ? toWorldPoint(obj.x, obj.y) : { x: toWorldRect(obj, beatId).x, y: toWorldRect(obj, beatId).y },
        );
        entries.push({ obj, kind, props, beatId });
      }
    }
  };
  walkLayers(map.layers);

  const resolveRefList = (props: Map<string, TiledProperty>, primaryKey: string, extraKeys: readonly string[] = []): string[] => {
    const out: string[] = [];
    for (const key of [primaryKey, ...extraKeys]) {
      const prop = props.get(key);
      if (!prop || prop.value === undefined || prop.value === null || prop.value === '') continue;
      if (prop.type === 'object' || typeof prop.value === 'number') {
        const refId = Number(prop.value);
        if (refId === 0) continue; // Tiled unset object reference is 0
        const resolved = idByTiledId.get(refId);
        if (!resolved) throw new Error(`Unresolved Tiled object reference ${refId} on property "${key}"`);
        out.push(resolved);
      } else if (typeof prop.value === 'string') {
        for (const token of prop.value.split(',')) {
          const trimmed = token.trim();
          if (trimmed) out.push(trimmed);
        }
      }
    }
    return out;
  };

  const solids: Rect[] = [];
  const oneWay: Rect[] = [];
  const bouncePads: Rect[] = [];
  const switches: SwitchSpec[] = [];
  const doors: DoorSpec[] = [];
  const movingPlatforms: Ferry[] = [];
  const presses: SpringPress[] = [];
  const pickups: PickupSpec[] = [];
  const crates: CrateSpec[] = [];
  const breakables: Rect[] = [];
  const anchors: AnchorSpec[] = [];
  const npcs: NpcSpec[] = [];
  const encounters: EncounterTriggerSpec[] = [];
  const checkpoints: Rect[] = [];
  const hazards: Rect[] = [];
  const spawns: Array<{ order: number; pt: Vec2 }> = [];
  let boss: BossSpec | undefined;
  let exit: ExitSpec | undefined;

  for (const { obj, kind, props, beatId } of entries) {
    switch (kind) {
      case 'solid':
        solids.push(toWorldRect(obj, beatId));
        break;
      case 'oneway':
        oneWay.push(toWorldRect(obj, beatId));
        break;
      case 'bouncepad':
        bouncePads.push(toWorldRect(obj, beatId));
        break;
      case 'switch': {
        const rect = toWorldRect(obj, beatId);
        const mode = (optString(props.get('mode')) ?? 'latch') as SwitchMode;
        const durationTicks = optInt(props.get('durationTicks'));
        switches.push({
          ...rect,
          mode,
          ...(durationTicks !== undefined ? { durationTicks } : {}),
        });
        break;
      }
      case 'door': {
        const rect = toWorldRect(obj, beatId);
        const refs = resolveRefList(props, 'opensWhen', ['opensWhen2', 'opensWhen3', 'opensWhen4']);
        if (!refs.length) throw new Error(`Door "${beatId}" is missing opensWhen reference`);
        doors.push({
          ...rect,
          opensWhen: refs.length === 1 ? refs[0] : refs,
        });
        break;
      }
      case 'ferry': {
        const rect = toWorldRect(obj, beatId);
        const startsRefs = resolveRefList(props, 'startsWhen');
        if (!startsRefs.length) throw new Error(`Ferry "${beatId}" is missing startsWhen reference`);
        let toX = optNumber(props.get('toX'));
        const targetProp = props.get('toTarget');
        if (toX === undefined && targetProp && typeof targetProp.value === 'number' && targetProp.value > 0) {
          toX = posByTiledId.get(targetProp.value)?.x;
        }
        if (toX === undefined) throw new Error(`Ferry "${beatId}" requires toX (meters) or toTarget (object reference)`);
        movingPlatforms.push({
          ...rect,
          toX: round4(toX),
          travelTicks: optInt(props.get('travelTicks')) ?? 140,
          dockTicks: optInt(props.get('dockTicks')) ?? 45,
          startsWhen: startsRefs[0],
        });
        break;
      }
      case 'press': {
        const rect = toWorldRect(obj, beatId);
        presses.push({
          ...rect,
          stroke: optPosNumber(props.get('stroke')) ?? 2.8,
          cycleTicks: optInt(props.get('cycleTicks')) ?? 120,
          impactForce: optPosNumber(props.get('impactForce')) ?? 35,
        });
        break;
      }
      case 'pickup': {
        const rect = toWorldRect(obj, beatId);
        const pickupKind = (optString(props.get('kind')) ?? 'feather') as PickupKind;
        pickups.push({
          ...rect,
          kind: pickupKind,
          durationTicks: optInt(props.get('durationTicks')) ?? 240,
          respawnTicks: optInt(props.get('respawnTicks')) ?? 180,
        });
        break;
      }
      case 'crate': {
        const rect = toWorldRect(obj, beatId);
        const rawKind = optString(props.get('kind'));
        const crateKind = rawKind ? (rawKind as CrateKind) : undefined;
        const mass = optPosNumber(props.get('mass'));
        const respawnTicks = optPosInt(props.get('respawnTicks'));
        const respawnRefs = resolveRefList(props, 'respawnWhen', ['respawnWhen2', 'respawnWhen3']);
        const blastRadius = optPosNumber(props.get('blastRadius'));
        crates.push({
          ...rect,
          ...(crateKind && crateKind !== 'crate' ? { kind: crateKind } : {}),
          ...(mass !== undefined ? { mass } : {}),
          ...(respawnTicks !== undefined ? { respawnTicks } : {}),
          ...(respawnRefs.length ? { respawnWhen: respawnRefs.length === 1 ? respawnRefs[0] : respawnRefs } : {}),
          ...(blastRadius !== undefined ? { blastRadius } : {}),
        });
        break;
      }
      case 'breakable':
      case 'cracked':
      case 'crackedblock':
        breakables.push(toWorldRect(obj, beatId));
        break;
      case 'anchor': {
        const pt = obj.point ? toWorldPoint(obj.x, obj.y) : toWorldRect(obj, beatId);
        const radius = optPosNumber(props.get('radius')) ?? (obj.point ? 0.45 : round4(Math.max(obj.width ?? 0, obj.height ?? 0) / (2 * ppm)) || 0.45);
        anchors.push({ id: beatId, x: pt.x, y: pt.y, radius });
        break;
      }
      case 'npc': {
        const rect = toWorldRect(obj, beatId);
        const npcKind = (optString(props.get('kind')) ?? 'walker') as NpcKind;
        const aggroRange = optNumber(props.get('aggroRange'));
        const speed = optPosNumber(props.get('speed'));
        const fireCooldownTicks = optInt(props.get('fireCooldownTicks'));
        npcs.push({
          ...rect,
          kind: npcKind,
          patrolRadius: optNumber(props.get('patrolRadius')) ?? 3.5,
          ...(aggroRange !== undefined ? { aggroRange } : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(fireCooldownTicks !== undefined ? { fireCooldownTicks } : {}),
        });
        break;
      }
      case 'boss': {
        if (boss) throw new Error(`Level "${id}" defines more than one Boss object`);
        const rect = toWorldRect(obj, beatId);
        const bossName = optString(props.get('bossName')) ?? optString(props.get('title')) ?? beatId;
        const arenaMinX = optNumber(props.get('arenaMinX')) ?? round4(-worldBounds.width / 2 + 2);
        const arenaMaxX = optNumber(props.get('arenaMaxX')) ?? round4(worldBounds.width / 2 - 2);
        const triggerX = optNumber(props.get('triggerX')) ?? round4(arenaMinX + 0.5);
        boss = {
          ...rect,
          name: bossName,
          maxHp: optInt(props.get('maxHp')) ?? 6,
          arenaMinX: round4(arenaMinX),
          arenaMaxX: round4(arenaMaxX),
          triggerX: round4(triggerX),
        };
        break;
      }
      case 'encounter':
      case 'trigger': {
        const rect = toWorldRect(obj, beatId);
        const encounterId = optString(props.get('encounterId')) ?? optString(props.get('encounter')) ?? beatId;
        const speakerId = resolveRefList(props, 'speakerId')[0] ?? optString(props.get('speaker'));
        const speakerName = optString(props.get('speakerName'));
        const text = optString(props.get('text'));
        const tone = optString(props.get('tone')) as EncounterTone | undefined;
        const durationTicks = optInt(props.get('durationTicks'));
        const requires = resolveRefList(props, 'requires')[0];
        encounters.push({
          ...rect,
          encounterId,
          ...(speakerId ? { speakerId } : {}),
          ...(speakerName ? { speakerName } : {}),
          ...(text ? { text } : {}),
          ...(tone ? { tone } : {}),
          ...(durationTicks !== undefined ? { durationTicks } : {}),
          ...(requires ? { requires } : {}),
        });
        break;
      }
      case 'checkpoint':
        checkpoints.push(toWorldRect(obj, beatId));
        break;
      case 'hazard':
        hazards.push(toWorldRect(obj, beatId));
        break;
      case 'spawn': {
        const pt = obj.point ? toWorldPoint(obj.x, obj.y) : toWorldRect(obj, beatId);
        const order = optInt(props.get('order')) ?? spawns.length;
        spawns.push({ order, pt: { x: pt.x, y: pt.y } });
        break;
      }
      case 'exit': {
        const rect = toWorldRect(obj, beatId);
        const reqs = resolveRefList(props, 'requires', ['requires2', 'requires3', 'requires4']);
        exit = {
          ...rect,
          ...(reqs.length ? { requires: reqs } : {}),
        };
        break;
      }
      case 'marker':
      case '':
        // Ignored helper/target markers (e.g. Ferry destination point referenced via toTarget).
        break;
      default:
        throw new Error(`Unknown Beat Tiled object class "${kind}" on object "${beatId}"`);
    }
  }

  if (!exit) throw new Error(`Tiled level "${id}" is missing an Exit object`);
  spawns.sort((a, b) => a.order - b.order);

  const level: PlatformerLevel = {
    id,
    name,
    worldBounds,
    sky,
    goal,
    spawns: spawns.map(s => s.pt),
    solids,
    oneWay,
    bouncePads,
    presses,
    movingPlatforms,
    switches,
    doors,
    checkpoints,
    hazards,
    exit,
    ...(pickups.length ? { pickups } : {}),
    ...(crates.length ? { crates } : {}),
    ...(breakables.length ? { breakables } : {}),
    ...(anchors.length ? { anchors } : {}),
    ...(npcs.length ? { npcs } : {}),
    ...(boss ? { boss } : {}),
    ...(encounters.length ? { encounters } : {}),
  };

  validatePlatformerLevel(level);
  return level;
}

function propsMap(props?: readonly TiledProperty[]): Map<string, TiledProperty> {
  const m = new Map<string, TiledProperty>();
  if (props) for (const p of props) m.set(p.name, p);
  return m;
}

function normalizeKind(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

function normalizeTiledColor(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  // Tiled serializes color properties as #AARRGGBB or #RRGGBB; strip opaque alpha prefix for CSS hex.
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) return '#' + trimmed.slice(3);
  return trimmed;
}

function optString(prop?: TiledProperty): string | undefined {
  return typeof prop?.value === 'string' && prop.value.trim().length > 0 ? prop.value.trim() : undefined;
}

function optNumber(prop?: TiledProperty): number | undefined {
  if (typeof prop?.value === 'number' && Number.isFinite(prop.value)) return prop.value;
  if (typeof prop?.value === 'string' && prop.value.trim() !== '') {
    const n = Number(prop.value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function optPosNumber(prop?: TiledProperty): number | undefined {
  const n = optNumber(prop);
  return n !== undefined && n > 0 ? n : undefined;
}

function optInt(prop?: TiledProperty): number | undefined {
  const n = optNumber(prop);
  return n !== undefined && Number.isSafeInteger(n) ? n : undefined;
}

function optPosInt(prop?: TiledProperty): number | undefined {
  const n = optInt(prop);
  return n !== undefined && n > 0 ? n : undefined;
}

function round4(n: number): number {
  return Math.round(n * 1e4) / 1e4;
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
