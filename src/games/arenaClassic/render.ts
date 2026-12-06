import { ArenaClientPredictor } from './predictor';
import { arenaFrameSampling } from './frameSampling';
import type { EngineSnapshot, Ruleset } from '../../engine/protocol';
import { isCircleVisible, isRectVisible, worldToViewport, type CameraState } from '../../render/camera';
import type { GameClientModule, GameRenderOptions } from '../types';
import { ARENA_CLASSIC_GAME_ID, ARENA_CLASSIC_VERSION } from './descriptor';

export function createArenaClassicClientModule(ruleset: Ruleset): GameClientModule {
  const sampling = arenaFrameSampling(ruleset);
  return {
    id: ARENA_CLASSIC_GAME_ID,
    version: ARENA_CLASSIC_VERSION,
    camera: { mode: 'fit-world' },
    worldBounds: { width: ruleset.arena.width, height: ruleset.arena.height },
    ...sampling,
    createClientPredictor: () => new ArenaClientPredictor(ruleset, sampling),
    feedback: {
      impact: { sound: 'impact' },
      death: { sound: 'noise', haptic: 'heavy', hitStopMs: 48 },
      goal: { sound: 'chime', haptic: 'goal', hitStopMs: 36 },
    },
    pickRadius: ruleset.player.radius * 1.35,
    render(ctx, camera, snapshot, options) {
      renderArenaClassicWorld(ctx, camera, snapshot, options, ruleset);
    },
  };
}

export function renderArenaClassicWorld(
  ctx: CanvasRenderingContext2D,
  camera: CameraState,
  snapshot: EngineSnapshot | undefined,
  options: GameRenderOptions,
  ruleset: Ruleset,
): void {
  const width = camera.viewportWidth;
  const height = camera.viewportHeight;

  drawGrid(ctx, camera, width, height);
  drawArena(ctx, camera, ruleset);

  for (const obstacle of ruleset.obstacles) {
    if (!isRectVisible(camera, obstacle.x, obstacle.y, obstacle.halfWidth, obstacle.halfHeight)) {
      continue;
    }
    const topLeft = worldToViewport(camera, obstacle.x - obstacle.halfWidth, obstacle.y - obstacle.halfHeight);
    ctx.fillStyle = '#30302d';
    ctx.strokeStyle = '#5d5a4f';
    ctx.lineWidth = 1;
    ctx.fillRect(topLeft.x, topLeft.y, obstacle.halfWidth * 2 * camera.scale, obstacle.halfHeight * 2 * camera.scale);
    ctx.strokeRect(topLeft.x, topLeft.y, obstacle.halfWidth * 2 * camera.scale, obstacle.halfHeight * 2 * camera.scale);
  }

  drawObjectives(ctx, camera, snapshot);

  const local = snapshot?.players.find((player) => player.playerId === options.localPlayerId);
  if (local?.alive) {
    drawLocalTelegraph(ctx, local, camera, ruleset);
  }

  for (const effect of snapshot?.effects ?? []) {
    const progress = effect.lifetimeTicks > 0 ? effect.ageTicks / effect.lifetimeTicks : 1;
    const pulseScale = effect.kind === 'dash' || effect.kind === 'knockback' ? 0.85 + progress * 0.95 : 0.7 + progress * 0.55;
    if (!isCircleVisible(camera, effect.x, effect.y, effect.radius * pulseScale, 0.5)) {
      continue;
    }
    const { x, y } = worldToViewport(camera, effect.x, effect.y);
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - progress);
    ctx.beginPath();
    ctx.strokeStyle = effect.color;
    ctx.lineWidth = effect.kind === 'melee' ? 2 : effect.kind === 'death' ? 4 : effect.kind === 'slow' ? 2 : 3;
    ctx.arc(x, y, effect.radius * camera.scale * pulseScale, 0, Math.PI * 2);
    ctx.stroke();
    if (effect.kind === 'death' || effect.kind === 'heal') {
      ctx.globalAlpha = Math.max(0, 0.28 - progress * 0.28);
      ctx.fillStyle = effect.color;
      ctx.fill();
    }
    ctx.restore();
  }

  drawConstraints(ctx, camera, snapshot);
  drawPhysicsBodies(ctx, camera, snapshot);

  for (const projectile of snapshot?.projectiles ?? []) {
    if (!isCircleVisible(camera, projectile.x, projectile.y, projectile.radius, 0.5)) {
      continue;
    }
    const { x, y } = worldToViewport(camera, projectile.x, projectile.y);
    ctx.beginPath();
    ctx.fillStyle = projectile.color;
    ctx.shadowColor = projectile.color;
    ctx.shadowBlur = 12;
    ctx.arc(x, y, Math.max(3, projectile.radius * camera.scale), 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  }

  for (const player of snapshot?.players ?? []) {
    if (!isCircleVisible(camera, player.x, player.y, ruleset.player.radius * 3, 2)) {
      continue;
    }
    const { x, y } = worldToViewport(camera, player.x, player.y);
    const radius = ruleset.player.radius * camera.scale;
    if (player.statuses.length > 0) {
      drawStatusRings(ctx, x, y, radius, player.statuses);
    }
    if (player.status?.slowTicks) {
      drawSlowAura(ctx, x, y, radius, player.status.slowColor, player.status.slowMultiplier);
    }
    if (player.charging) {
      drawChargeAura(ctx, x, y, radius, player.charging.ratio, player.charging.abilityId, ruleset);
    }
    ctx.beginPath();
    ctx.fillStyle = player.alive ? actorFill(player.hue, player.role) : '#55524a';
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.lineWidth = player.playerId === options.localPlayerId ? 3 : 1.5;
    ctx.strokeStyle = player.playerId === options.localPlayerId ? '#ffe66d' : actorStroke(player.role, player.alive);
    if (player.role === 'dummy' || player.role === 'npc') {
      ctx.setLineDash([4, 3]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    if (player.alive) {
      drawFacingPointer(ctx, x, y, radius, player.facingDx, player.facingDy);
    }

    ctx.font = '12px ui-sans-serif, system-ui';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#f5f3ed';
    ctx.fillText(player.displayName, x, y - radius - 9);
    drawHpBar(ctx, x, y + radius + 9, radius * 2.6, player.hp, player.maxHp, player.alive);
    drawResourceBars(ctx, x, y + radius + 16, radius * 2.6, player.resources);
    if (!player.alive) {
      drawDeathLabel(ctx, player, x, y, radius, snapshot, ruleset);
    }
  }

  drawPredictionGhost(ctx, camera, snapshot, ruleset, options.predictionGhost);

  for (const text of snapshot?.combatTexts ?? []) {
    if (!isCircleVisible(camera, text.x, text.y, 1.5, 1)) {
      continue;
    }
    const { x, y } = worldToViewport(camera, text.x, text.y);
    const progress = text.lifetimeTicks > 0 ? text.ageTicks / text.lifetimeTicks : 1;
    ctx.save();
    ctx.globalAlpha = Math.max(0, 1 - progress);
    ctx.font = '700 15px ui-sans-serif, system-ui';
    ctx.textAlign = 'center';
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#141414';
    ctx.fillStyle = text.color;
    const label =
      text.kind === 'resource'
        ? `${text.amount > 0 ? '+' : ''}${Math.round(text.amount)}`
        : `${text.kind === 'heal' ? '+' : '-'}${Math.round(text.amount)}`;
    ctx.strokeText(label, x, y - progress * 18);
    ctx.fillText(label, x, y - progress * 18);
    ctx.restore();
  }

  if (options.aimGhost) {
    const target = worldToViewport(camera, options.aimGhost.x, options.aimGhost.y);
    ctx.save();
    ctx.globalAlpha = 0.65;
    ctx.strokeStyle = '#ffe66d';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    if (local?.alive) {
      const origin = worldToViewport(camera, local.x, local.y);
      ctx.beginPath();
      ctx.moveTo(origin.x, origin.y);
      ctx.lineTo(target.x, target.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(target.x, target.y, 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(target.x - 10, target.y);
    ctx.lineTo(target.x + 10, target.y);
    ctx.moveTo(target.x, target.y - 10);
    ctx.lineTo(target.x, target.y + 10);
    ctx.stroke();
    ctx.restore();
  }
}

function drawGrid(ctx: CanvasRenderingContext2D, camera: CameraState, width: number, height: number): void {
  ctx.strokeStyle = '#242421';
  ctx.lineWidth = 1;
  const step = camera.scale * 2;
  const startX = ((camera.originX % step) + step) % step;
  const startY = ((camera.originY % step) + step) % step;
  for (let x = startX; x < width; x += step) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    ctx.stroke();
  }
  for (let y = startY; y < height; y += step) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
    ctx.stroke();
  }
}

function drawArena(ctx: CanvasRenderingContext2D, camera: CameraState, ruleset: Ruleset): void {
  const { x, y } = worldToViewport(camera, -ruleset.arena.width / 2, -ruleset.arena.height / 2);
  ctx.strokeStyle = '#2fd17c';
  ctx.lineWidth = 2;
  ctx.strokeRect(x, y, ruleset.arena.width * camera.scale, ruleset.arena.height * camera.scale);
}

function drawPredictionGhost(
  ctx: CanvasRenderingContext2D,
  camera: CameraState,
  snapshot: EngineSnapshot | undefined,
  ruleset: Ruleset,
  ghost: GameRenderOptions['predictionGhost'],
): void {
  const player = snapshot?.players.find((entry) => entry.playerId === ghost?.playerId);
  if (!ghost || !player?.alive) return;
  const predicted = worldToViewport(camera, ghost.x, ghost.y);
  const authoritative = worldToViewport(camera, player.x, player.y);
  const radius = ruleset.player.radius * camera.scale;
  ctx.save();
  ctx.globalAlpha = 0.65;
  ctx.strokeStyle = '#67e8f9';
  ctx.lineWidth = 2;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(authoritative.x, authoritative.y);
  ctx.lineTo(predicted.x, predicted.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(predicted.x, predicted.y, radius, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(103, 232, 249, 0.16)';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function drawHpBar(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, hp: number, maxHp: number, alive: boolean): void {
  const height = 4;
  const ratio = maxHp > 0 ? Math.max(0, Math.min(1, hp / maxHp)) : 0;
  ctx.fillStyle = '#1b1b18';
  ctx.fillRect(x - width / 2, y, width, height);
  ctx.fillStyle = alive ? '#2fd17c' : '#6a6760';
  ctx.fillRect(x - width / 2, y, width * ratio, height);
}

function drawFacingPointer(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, dx: number, dy: number): void {
  const facing = normalized(dx, dy);
  if (!facing) return;
  ctx.save();
  ctx.strokeStyle = '#141414';
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + facing.x * radius * 1.45, y + facing.y * radius * 1.45);
  ctx.stroke();
  ctx.strokeStyle = '#f5f3ed';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + facing.x * radius * 1.35, y + facing.y * radius * 1.35);
  ctx.stroke();
  ctx.restore();
}

function drawSlowAura(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number, color: string, multiplier: number): void {
  const strength = Math.max(0, Math.min(1, 1 - multiplier));
  ctx.save();
  ctx.globalAlpha = 0.12 + strength * 0.2;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.45, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.55 + strength * 0.25;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.75, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawStatusRings(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  statuses: NonNullable<EngineSnapshot['players'][number]['statuses']>,
): void {
  ctx.save();
  statuses.slice(0, 4).forEach((status, index) => {
    const ratio = status.durationTicks > 0 ? Math.max(0, Math.min(1, status.remainingTicks / status.durationTicks)) : 0;
    const ringRadius = radius * (1.95 + index * 0.26);
    ctx.globalAlpha = 0.48 + ratio * 0.32;
    ctx.strokeStyle = status.color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, ringRadius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
    ctx.stroke();
    if (status.stacks > 1) {
      ctx.fillStyle = status.color;
      ctx.font = '700 9px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(String(status.stacks), x + ringRadius * 0.7, y - ringRadius * 0.7);
    }
  });
  ctx.restore();
}

function drawResourceBars(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  resources: NonNullable<EngineSnapshot['players'][number]['resources']>,
): void {
  if (resources.length === 0) return;
  const height = 3;
  ctx.save();
  resources.slice(0, 3).forEach((resource, index) => {
    const ratio = resource.max > 0 ? Math.max(0, Math.min(1, resource.value / resource.max)) : 0;
    const barY = y + index * 5;
    ctx.fillStyle = '#1b1b18';
    ctx.fillRect(x - width / 2, barY, width, height);
    ctx.fillStyle = resource.color;
    ctx.fillRect(x - width / 2, barY, width * ratio, height);
  });
  ctx.restore();
}

function drawLocalTelegraph(
  ctx: CanvasRenderingContext2D,
  player: NonNullable<EngineSnapshot['players'][number]>,
  camera: CameraState,
  ruleset: Ruleset,
): void {
  const slot = player.charging?.slot ?? player.lastUsedSlot;
  const ability = abilityForSlot(ruleset, slot);
  if (!ability) return;
  const aim = normalized(player.charging?.aimDx ?? player.aimDx, player.charging?.aimDy ?? player.aimDy) ?? { x: 1, y: 0 };
  const ratio = player.charging?.ratio ?? 0;
  const range = ability.range * (ability.charge && player.charging ? lerp(ability.charge.rangeMultiplierMin ?? 1, ability.charge.rangeMultiplierMax ?? 1, ratio) : 1);
  const { x, y } = worldToViewport(camera, player.x, player.y);
  ctx.save();
  ctx.strokeStyle = ability.color;
  ctx.globalAlpha = player.charging ? 0.78 : 0.42;
  ctx.lineWidth = player.charging ? 3 : 2;
  ctx.setLineDash(player.charging ? [] : [8, 8]);
  ctx.beginPath();
  ctx.arc(x, y, range * camera.scale, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + aim.x * range * camera.scale, y + aim.y * range * camera.scale);
  ctx.stroke();
  ctx.restore();
}

function drawChargeAura(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  ratio: number,
  abilityId: string,
  ruleset: Ruleset,
): void {
  const ability = ruleset.abilities.find((candidate) => candidate.id === abilityId);
  const color = ability?.color ?? '#ffe66d';
  ctx.save();
  ctx.globalAlpha = 0.28 + ratio * 0.28;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, radius * (1.8 + ratio * 1.2), 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = 0.95;
  ctx.strokeStyle = color;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(x, y, radius * 2.2, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
  ctx.stroke();
  ctx.restore();
}

function drawObjectives(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot | undefined): void {
  for (const objective of snapshot?.objectives ?? []) {
    if (objective.kind === 'deathmatch') continue;
    if (objective.kind === 'kingZone') {
      for (const zone of objective.zones) {
        if (!isCircleVisible(camera, zone.x, zone.y, zone.radius, 1)) continue;
        const { x, y } = worldToViewport(camera, zone.x, zone.y);
        const controlled = !!objective.controllingTeamId;
        ctx.save();
        ctx.globalAlpha = controlled ? 0.22 : 0.1;
        ctx.fillStyle = zone.color;
        ctx.beginPath();
        ctx.arc(x, y, zone.radius * camera.scale, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = controlled ? 0.85 : 0.48;
        ctx.strokeStyle = zone.color;
        ctx.lineWidth = controlled ? 3 : 2;
        ctx.setLineDash(controlled ? [] : [9, 6]);
        ctx.beginPath();
        ctx.arc(x, y, zone.radius * camera.scale, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        if (controlled && (objective.contestProgress ?? 0) > 0) {
          ctx.globalAlpha = 0.95;
          ctx.lineWidth = 4;
          ctx.beginPath();
          ctx.arc(x, y, zone.radius * camera.scale + 4, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * (objective.contestProgress ?? 0));
          ctx.stroke();
        }
        ctx.restore();
      }
      continue;
    }
    for (const zone of objective.zones) {
      if (!isCircleVisible(camera, zone.x, zone.y, zone.radius, 1)) continue;
      const { x, y } = worldToViewport(camera, zone.x, zone.y);
      const active = objective.activeZoneId === zone.zoneId;
      ctx.save();
      ctx.globalAlpha = active ? 0.2 : 0.1;
      ctx.fillStyle = zone.color;
      ctx.beginPath();
      ctx.arc(x, y, zone.radius * camera.scale, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = active ? 0.82 : 0.48;
      ctx.strokeStyle = zone.color;
      ctx.lineWidth = active ? 3 : 2;
      ctx.setLineDash(active ? [] : [9, 6]);
      ctx.beginPath();
      ctx.arc(x, y, zone.radius * camera.scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f5f3ed';
      ctx.font = '700 11px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`${zone.team} +${zone.points}`, x, y + 4);
      ctx.restore();
    }
    if (!isCircleVisible(camera, objective.x, objective.y, objective.radius * 1.6, 1)) continue;
    const { x: relicX, y: relicY } = worldToViewport(camera, objective.x, objective.y);
    ctx.save();
    ctx.strokeStyle = objective.color;
    ctx.globalAlpha = objective.scoreCooldownTicks > 0 ? 0.35 : 0.72;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(relicX, relicY, Math.max(7, objective.radius * camera.scale * 1.55), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }
}

function drawConstraints(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot | undefined): void {
  if (!snapshot) return;
  for (const constraint of snapshot.constraints) {
    const target = snapshot.players.find((player) => player.playerId === constraint.targetId);
    if (!target) continue;
    const anchorBody = constraint.anchorBodyId
      ? snapshot.physicsBodies.find((body) => body.bodyId === constraint.anchorBodyId)
      : undefined;
    const targetPoint = worldToViewport(camera, target.x, target.y);
    const anchorPoint = worldToViewport(camera, anchorBody?.x ?? constraint.anchorX, anchorBody?.y ?? constraint.anchorY);
    const fade = Math.max(0.28, Math.min(1, constraint.remainingTicks / 40));
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.strokeStyle = constraint.color;
    ctx.lineWidth = constraint.kind === 'drag' ? 3 : 2;
    ctx.setLineDash(constraint.kind === 'drag' ? [8, 5] : [4, 4]);
    ctx.beginPath();
    ctx.moveTo(targetPoint.x, targetPoint.y);
    ctx.lineTo(anchorPoint.x, anchorPoint.y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = fade * 0.65;
    ctx.beginPath();
    ctx.arc(anchorPoint.x, anchorPoint.y, Math.max(5, constraint.length * camera.scale), 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = fade;
    ctx.fillStyle = constraint.color;
    ctx.beginPath();
    ctx.arc(anchorPoint.x, anchorPoint.y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

function drawPhysicsBodies(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot | undefined): void {
  for (const body of snapshot?.physicsBodies ?? []) {
    if (!isCircleVisible(camera, body.x, body.y, body.radius, 1)) continue;
    const { x, y } = worldToViewport(camera, body.x, body.y);
    const radius = Math.max(5, body.radius * camera.scale);
    const fade = Math.max(0.25, Math.min(1, body.remainingTicks / 30));
    ctx.save();
    ctx.globalAlpha = fade;
    ctx.shadowColor = body.color;
    ctx.shadowBlur = 10;
    ctx.fillStyle = body.color;
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = '#f5f3ed';
    ctx.globalAlpha = Math.min(1, fade + 0.25);
    ctx.lineWidth = 1.5;
    ctx.stroke();
    const speed = Math.hypot(body.vx, body.vy);
    if (speed > 0.05) {
      ctx.strokeStyle = body.color;
      ctx.lineWidth = 2;
      ctx.globalAlpha = 0.55 * fade;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - body.vx * camera.scale * 0.35, y - body.vy * camera.scale * 0.35);
      ctx.stroke();
    }
    ctx.restore();
  }
}

function drawDeathLabel(
  ctx: CanvasRenderingContext2D,
  player: NonNullable<EngineSnapshot['players'][number]>,
  x: number,
  y: number,
  radius: number,
  snapshot: EngineSnapshot | undefined,
  ruleset: Ruleset,
): void {
  const remainingTicks = Math.max(0, player.respawnTick - (snapshot?.tick ?? 0));
  const seconds = Math.ceil(remainingTicks / ruleset.tickRate);
  ctx.save();
  ctx.textAlign = 'center';
  ctx.fillStyle = '#ffffff';
  ctx.font = '800 14px ui-sans-serif, system-ui';
  ctx.fillText('KO', x, y + 5);
  ctx.fillStyle = '#b9b4a8';
  ctx.font = '11px ui-monospace, monospace';
  ctx.fillText(`${seconds}s`, x, y + radius + 22);
  ctx.strokeStyle = '#ffffff';
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, radius * 1.8, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function abilityForSlot(ruleset: Ruleset, slot: number): Ruleset['abilities'][number] | undefined {
  if (!Number.isInteger(slot) || slot < 0 || slot >= ruleset.loadout.abilityIds.length) {
    return undefined;
  }
  const abilityId = ruleset.loadout.abilityIds[slot];
  return ruleset.abilities.find((ability) => ability.id === abilityId);
}

function normalized(x: number, y: number): { x: number; y: number } | undefined {
  const mag = Math.hypot(x, y);
  return mag < 0.001 ? undefined : { x: x / mag, y: y / mag };
}

function lerp(min: number, max: number, ratio: number): number {
  return min + (max - min) * Math.max(0, Math.min(1, ratio));
}

function actorFill(hue: number, role: EngineSnapshot['players'][number]['role']): string {
  if (role === 'dummy') return `hsl(${hue} 52% 48%)`;
  if (role === 'npc') return `hsl(${hue} 72% 50%)`;
  return `hsl(${hue} 76% 58%)`;
}

function actorStroke(role: EngineSnapshot['players'][number]['role'], alive: boolean): string {
  if (!alive) return '#252521';
  if (role === 'dummy') return '#ffe66d';
  if (role === 'npc') return '#ff6b4a';
  return '#0a0a0a';
}
