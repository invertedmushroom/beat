# Gameplay, AI, and authoring roadmap

Unbuilt slices only. [`architecture.md`](../architecture.md) describes what exists. [`deferred.md`](../deferred.md) lists scope that has no plan.

## Reference model

### AI layers

```mermaid
flowchart TD
  S["1. Strategy / intent<br/>FSM (simple) · behavior tree (boss) · utility AI (arena PvP)"]
  P["2. Global pathfinding<br/>2D grid A* (top-down) · link-graph A* (platformer)"]
  L["3. Local locomotion<br/>16-slot context steering"]
  A["4. Combat and aim<br/>quadratic intercept lead + telegraphs"]
  S --> P --> L --> A
```

Built today: layer 3 and the intercept solver ([`contextSteering.ts`](../../src/engine/contextSteering.ts)), link-graph A* for the platformer ([`navGraph.ts`](../../src/games/platformer/navGraph.ts)), and the phase machine of the Gatekeeper boss ([`boss.ts`](../../src/games/platformer/boss.ts), [`encounters.ts`](../../src/games/platformer/encounters.ts)).

- Keep finite state machines for mutually exclusive physical states (doors, ferries, tether phases, stun and carry) and for compact replicated state.
- Add a behavior tree with encounter scripts only for a multi-ability boss or dungeon.
- Add utility AI with influence maps for multi-objective Arena modes.

### Three-axis skill contract

Describe each skill on three independent axes:

| Axis | Values | Meaning |
| :--- | :--- | :--- |
| `targeting` | `self` · `free_aim` · `ground_aoe` · `tab_target` · `multi_select` | What the skill selects. |
| `activation` | `tap_instant` · `press_aim_release` · `hold_sustain` · `charge_release` · `multi_mark_fire` | How the button behaves. |
| `noTargetPolicy` | `block_cast` · `auto_nearest` · `cast_facing` | Fallback for a tab-target skill with no target. |

- **Block or guard:** `targeting: 'self'` with `activation: 'hold_sustain'`. Active while held. Ends on release or guard break.
- **Multi-select:** `targeting: 'multi_select'` with `activation: 'multi_mark_fire'`. Hold paints up to N targets with numbered pips. Release fires at every marked target.
- **Loadout editing on touch:** tap a skill, then tap a slot.

## Slices

### 1. Three-axis skill metadata

Add `targeting`, `activation`, and `noTargetPolicy` to `GameSkillSlot` ([`src/games/types.ts`](../../src/games/types.ts)). Add a reusable hold-sustain and multi-mark gesture path to `InputController`. Keep `PlayerInput` canonical: map the gestures into the existing slot events.

### 2. Arena tactical AI

- Utility AI with a threat and control influence grid, so bots play King of the Hill and aim Relic Push bank shots.
- Optional 2D grid A* for concave or maze maps. Feed the next waypoint to context steering as the interest vector.

### 3. Scripted boss encounters

The Gatekeeper selects its phase from HP (`phaseForHp()`) and cycles a fixed attack list per phase. Encounter beats run on a timeline. The slice adds a stateless behavior tree plus an encounter script (`OnHpBelow`, `OnAfter`, `OnEvent` selecting a phase) that drives context steering. Target: a boss arena where players throw crates or stunned minions to break a shield.
