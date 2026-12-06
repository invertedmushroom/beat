import { applyPlatformGravity } from '../../engine/platformMovement';
import { displacePlayer, movementMultiplier, nextPlayerMovement, playerAim } from '../../engine/playerMovement';
import { canStartCharge } from '../../engine/charge';
import type { PlayerInput, PlayerSnapshot, Ruleset } from '../../engine/protocol';

type PredictionStep = { steps: number; sequence: number; x: number; y: number };

export function replayPendingInputs(
  authoritative: PlayerSnapshot,
  pendingInputs: readonly PlayerInput[],
  ruleset: Ruleset,
  integrate?: (state: { x: number; y: number }, velocity: { x: number; y: number }) => { x: number; y: number; vx: number; vy: number },
  onStep?: (step: PredictionStep) => void,
): Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'aimDx' | 'aimDy' | 'facingDx' | 'facingDy'> {
  if (!authoritative.alive) return authoritative;
  let x = authoritative.x, y = authoritative.y;
  let facing = normalizeOr(authoritative.facingDx, authoritative.facingDy, { x: 1, y: 0 });
  let aim = normalizeOr(authoritative.aimDx, authoritative.aimDy, facing);
  let velocity = { x: authoritative.vx, y: authoritative.vy };
  let jumpHeld = authoritative.jumpHeld ?? false;
  const dt = 1 / ruleset.tickRate;
  const abilities = ruleset.loadout.abilityIds.map((id) => ruleset.abilities.find((ability) => ability.id === id));
  const cooldowns = new Map<string, number>();
  abilities.forEach((ability, slot) => {
    if (ability) cooldowns.set(ability.id, Math.max(cooldowns.get(ability.id) ?? 0, authoritative.slotCooldownTicks[slot] ?? 0));
  });
  const statuses = authoritative.statuses.map((status) => ({ movementMultiplier: status.movementMultiplier, untilTick: status.remainingTicks }));
  if (authoritative.status) statuses.push({ movementMultiplier: authoritative.status.slowMultiplier, untilTick: authoritative.status.slowTicks });
  const chargedAbility = authoritative.charging && ruleset.abilities.find((ability) => ability.id === authoritative.charging!.abilityId);
  let charging = chargedAbility?.charge && authoritative.charging
    ? { ability: chargedAbility, slot: authoritative.charging.slot, startedStep: -authoritative.charging.chargeTicks }
    : undefined;
  let step = 0;
  let lastSequence = authoritative.lastInputSequence;
  const applyCast = (ability: NonNullable<typeof abilities[number]>) => {
    // Aim-assisted movement depends on authoritative target selection.
    if (ability.targeting !== 'free-aim') return;
    for (const effect of ability.effects ?? []) {
      if (effect.kind !== 'selfDash') continue;
      const displaced = displacePlayer({ x, y }, aim, effect.distance, ruleset);
      x = displaced.x; y = displaced.y;
    }
  };
  for (const input of pendingInputs.slice().sort((a, b) => a.sequence - b.sequence)) {
    if (input.sequence <= lastSequence) continue;
    lastSequence = input.sequence;
    for (const slot of input.slotPresses) {
      const ability = abilities[slot];
      if (canStartCharge(ability, Boolean(charging), (cooldowns.get(ability?.id ?? '') ?? 0) - step)) charging = { ability, slot, startedStep: step };
    }
    const next = nextPlayerMovement({ position: { x, y }, velocity, facing, jumpHeld }, input, ruleset,
      movementMultiplier(statuses, step) * (charging?.ability.charge?.moveSpeedMultiplier ?? 1));
    facing = next.facing;
    aim = playerAim(input, facing, ruleset.player);
    jumpHeld = next.jumpHeld;
    // The authority applies cast/release effects after desired movement is
    // selected, but before Rapier integrates that tick.
    for (const slot of input.castSlots) {
      const ability = abilities[slot];
      if (ability && !ability.charge && (cooldowns.get(ability.id) ?? 0) <= step) {
        cooldowns.set(ability.id, step + ability.cooldownTicks);
        applyCast(ability);
      }
    }
    if (charging && (input.slotReleases.includes(charging.slot) || (charging.ability.charge!.autoRelease && step - charging.startedStep >= charging.ability.charge!.maxTicks))) {
      cooldowns.set(charging.ability.id, step + charging.ability.cooldownTicks);
      applyCast(charging.ability);
      charging = undefined;
    }
    if (integrate) {
      const integrated = integrate({ x, y }, next.velocity);
      x = integrated.x; y = integrated.y;
      velocity = { x: integrated.vx, y: integrated.vy };
    } else {
      // Used before WASM is ready; authoritative Rapier integration replaces
      // this approximation in the live smoother as soon as it is available.
      velocity = ruleset.player.movement.mode === 'platform'
        ? applyPlatformGravity(next.velocity, ruleset.player.movement.platform.gravity, ruleset.player.movement.platform.maxFallSpeed, dt)
        : next.velocity;
      x += velocity.x * dt; y += velocity.y * dt;
      const damping = 1 + ruleset.player.damping * dt;
      velocity = { x: velocity.x / damping, y: velocity.y / damping };
    }
    step++;
    onStep?.({ steps: step, sequence: input.sequence, x, y });
  }
  if (ruleset.player.aim.mode === 'facing') aim = facing;
  return { x, y, vx: velocity.x, vy: velocity.y, aimDx: aim.x, aimDy: aim.y, facingDx: facing.x, facingDy: facing.y };
}

function normalized(x: number, y: number): { x: number; y: number } | undefined {
  const mag = Math.hypot(x, y);
  return mag > 0.001 ? { x: x / mag, y: y / mag } : undefined;
}

function normalizeOr(x: number, y: number, fallback: { x: number; y: number }): { x: number; y: number } {
  return normalized(x, y) ?? fallback;
}
