# Room Configuration Guide

## Match and experiment library

Select **Arena Classic** in the lobby, then press **Choose match / experiment**. The **Library** has two categories:
**Matches** for complete games and **Experiments** for mechanics examples. Browsing
categories preserves your current rules. Selecting a match replaces them with that kit.

| Card | Arena and win condition |
| --- | --- |
| Duel | Three pillars, two players, first to five kills. |
| King of the Hill | An open central zone with side cover, first team to 30 points. |
| Relic Push | A clear central court, first team to push the ball into its colored goal three times. |

Each card supplies movement and a mode-signature four-ability deck. **Change / tune movement**
opens the Player tab's single movement-package picker: Twin Stick, Heavy Tank, Four-Way,
or Platform. Detailed values sit below those cards. **Swap ability cards** in the Library
changes the four loadout slots using the ten-card ability catalog (`Pulse Bolt`, `Arc Slash`,
`Seeker Spark`, `Ion Lance`, `Blink Step`, `Heavy Cleave`, `Repulsor Wave`, `Rail Snipe`,
`Anchor Orb`, and `Wrecking Weight`).
The three mutator chips multiply cooldowns by 0.4, projectile hit radii by 1.5, or ability
knockback by 2.5. Toggling a chip off restores the original value. Chip order does
not change the result. Selecting a different match or complete experiment resets its swaps and chips.

Relic Push modes also offer **Bouncy Relic**, a lighter ball with stronger rebounds and
less damping. Push the ball with your player body or strike it with projectile and melee
abilities (impulse scales with ability damage, knockback force, and charge). **Play solo**
opens a practice arena; **Host room** uses the lobby name and room title so friends can
join. Swaps and chips affect the whole room.

The **Current configuration** card shows your actual arena, movement, and four abilities.
Use **Change / tune movement**, **Inspect / customize ability**, or **Customize / JSON** for
the detailed editor. Editing low-level rules or JSON detaches the kit and preserves those custom values.
The current cards remain available. Ability swaps and match modifiers become disabled so they
cannot overwrite custom edits. Movement packages and mechanic packages still work on custom
rules and preserve the remaining configuration. The lobby shows the same configuration when you return.
Pick another match or experiment card to replace them with a fresh kit. Invalid JSON still blocks
play. **Copy** exports the compiled Ruleset, which can be imported through Advanced
JSON. The kit selection itself is not saved across reloads.

**Experiments** keeps the original Combo Mechanics, Physics Playground, Platform Arena,
Deathmatch + Combos, Duel + Combos, and Hill + Combos presets. Selecting a complete
experiment keeps movement packages, ability swaps, match modifiers, and Bouncy Relic
available. Every experiment card is a complete starting point that replaces the current
configuration. **Add mechanics** is a separate section below the current configuration.
Its Combo Mechanics, Bleed Over Time, and Low HP Execute checkboxes modify the current
match or experiment. They also work on custom rules. The Mechanics tab exposes the same
packages beside the detailed trigger editor.

## Customize abilities and mechanics

Open an ability from its current-configuration card or switch to the **Abilities** tab to
inspect one ability at a time (`Edit ability`). The overview draws a hit-shape schematic,
timings in seconds and ticks, caster effects, hit effects, and potentially matching
cast/hit/kill triggers. Effect nodes link to the detailed effect editor below. Trigger
nodes open that trigger in Mechanics. Runtime conditions can still prevent a trigger
from firing. The overview derives from accepted rules, including custom edits.
**Try this loadout in Lab** tests the current four slots with the configured lab actors
and traces. Selecting an ability in the inspector does not equip it.

Damage, cooldown, range, radius, targeting, and effect fields remain below the overview.
The four-slot loadout is configured in the Library under **Swap ability cards**.

Switch to the **Mechanics** tab to toggle mechanic packages (**Combo Mechanics**, **Bleed
Over Time**, **Low HP Execute**) on any match or experiment, or use **Add trigger** /
**Remove trigger** to author custom event-condition-action chains. Invalid JSON blocks
play and opens Advanced JSON for correction. While a draft is invalid, configuration
cards explicitly show the last valid rules, and movement/mechanic package controls are
disabled to preserve the draft.

## Lobby and Workbench controls

| Setting | Where | What it affects | Notes |
| --- | --- | --- | --- |
| `Game` | Lobby picker | Selects the game for Solo or Host | Floodgate Ferry also offers a starting level. Arena Classic opens its rules editor through **Choose match / experiment**. |
| `Settings` | Lobby | Changes local sound, HUD and touch preferences | Applies across games on this device. |
| `Name` | Lobby input | Your local display name | UI max length is 24 characters. Used for your local player and sent in join requests. |
| `Room` | Lobby input | Hosted room title in the room list | UI max length is 36 characters. If blank, hosting falls back to `"<Name>'s room"`. |
| `Host` | Lobby button | Hosts the selected game setup | The room is advertised through the configured directory and runs over WebRTC. |
| `Solo` | Lobby button | Starts a local session with the selected game setup | Arena Classic uses `sessionSpawns`. |
| `Lab` | Lobby button | Starts the local authoring/test harness with the current Rules JSON | Uses `labSpawns`, exposes trace/debug controls, and lets you spawn configured NPC archetypes. |
| Room row click | Rooms list | Joins the selected hosted room | The client verifies the host's game, version and setup hash before accepting snapshots. |
| `Apply` | Rules editor | Re-parse and validate the Rules JSON | Invalid JSON or invalid rule values block start. |
| `Copy` | Rules editor | Normalizes and copies the current Rules JSON | Good for exporting a clean, validated version. |
| `Reset` | Rules editor | Resets to the current default preset | The default preset is created by `createDefaultRuleset()`. |
| `Choose match / experiment` | Lobby button | Opens the Library | Shows the current configuration and detailed editing entrypoints. |

## What A Hosted Room Advertises

When you press `Host`, the app builds a `RoomInfo` record. Only some of its fields are directly editable.

| Field | Source | Editable? | Notes |
| --- | --- | --- | --- |
| `roomId` | Generated at host start | No | Runtime ID. |
| `hostPeerId` | Generated for the local peer | No | Runtime peer ID. |
| `name` | Lobby `Room` input | Yes | Falls back to `"<Name>'s room"` if the field is blank. |
| `gameId`, `gameVersion` | Registered game descriptor | No | Identifies the version required to join. |
| `rulesetId` | Arena rules ID or game ID | Arena only | Floodgate Ferry uses its registered game ID. |
| `rulesetHash` | Arena rules fingerprint | No | Other games use the setup hash. |
| `contentHash` | Hash of the validated `{ gameId, version, config }` | No | Includes the selected starting level or complete Arena rules. |
| `mapBundleId` | Arena map bundle or game ID | Arena only | Floodgate Ferry advertises its game ID here. Its starting level is in the game config. |
| `playerCount` | Runtime | No | Starts at `1` for the host and changes as peers join/leave. |
| `maxPlayers` | Game descriptor or config | Arena only | Arena Classic takes capacity from its rules. Floodgate Ferry allows two riders. |
| `transport` | Fixed by code | No | Always `webrtc`. |
| `status` | Runtime | Not directly | Uses `open`, `full`, `migrating`, or `closed`. |
| `epoch`, `fencingToken`, `freezeTick`, `migratingSince`, `departedHostPeerId` | Directory | No | Host-migration state. See the [networking guide](networking.md#split-brain-safe-host-migration). |
| `createdAt` | Runtime | No | Host timestamp. |
| `lastHeartbeat` | Runtime | No | Used by the directory to prune stale rooms. |

## Shared JSON Rules

These rules apply across many fields in the Rules JSON:

| Rule | Meaning |
| --- | --- |
| ID-like fields | Most IDs use `a-z`, `A-Z`, `0-9`, `_`, `-`, and `:` only. This applies to fields like `id`, `mapBundleId`, `abilityId`, `statusId`, and `team`. |
| Colors | Colors must be `#rrggbb`. |
| Trimmed strings | User-facing names and hashes are trimmed before validation. Blank strings are rejected. |
| Unique IDs | Status IDs, resource IDs, trigger IDs, NPC archetype IDs, and NPC spawn IDs must be unique within their own arrays. |
| References must exist | Loadouts, status references, resource references, and NPC spawn references must point at real entries. |
| Rules are locked after start | You can only edit rules before pressing `Host`, `Solo`, or `Lab`. |

## Top-Level Ruleset Fields

These are the fields at the top of the Rules JSON.

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Preset identifier | 1-96 chars, ID format |
| `name` | Friendly preset name | 1-48 chars |
| `version` | Manual version marker | Integer `1..999` |
| `tickRate` | Simulation rate | Integer `10..120` |
| `maxPlayers` | Room capacity | Integer `1..16` |
| `mapBundleId` | Map/content identifier | 1-96 chars, ID format |
| `contentHash` | Content fingerprint string | 1-128 chars |

### `arena`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `arena.width` | Arena width | Number `12..120` |
| `arena.height` | Arena height | Number `8..80` |

### `player`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `player.radius` | Player collider radius | Number `0.2..2` |
| `player.speed` | Base move speed | Number `1..30` |
| `player.damping` | Movement damping | Number `0..30` |
| `player.maxHp` | Maximum HP | Integer `1..10000` |
| `player.respawnTicks` | Respawn delay | Integer `0..600` |
| `player.movement.mode` | Movement style | `twinStick`, `tank`, `orthogonal`, or `platform` |
| `player.movement.turnSpeedDegrees` | Tank steering turn rate | Number `30..1440` |
| `player.movement.reverseMultiplier` | Tank reverse speed multiplier | Number `0..1` |
| `player.aim.mode` | Aim style | `free` or `facing` |

Practical note:

- `twinStick` + `free` is the most direct action-game setup.
- `tank` + `facing` is the most different control scheme and worth testing explicitly.

### `obstacles[]`

Each obstacle is an axis-aligned rectangle.

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Obstacle identifier | 1-96 chars, ID format |
| `x` | Center X | Number `-200..200` |
| `y` | Center Y | Number `-200..200` |
| `halfWidth` | Half width | Number `0.1..20` |
| `halfHeight` | Half height | Number `0.1..20` |

## Player Loadout

`loadout.abilityIds` defines the four player hotbar slots.

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `loadout.abilityIds` | Player hotbar | Exactly 4 ability IDs, each referencing an entry in `abilities[]` |

Practical note:

- Slot indexes are `0..3` internally.
- In play, those map to the four visible skill slots and the `1`-`4` keys.
- The current controls also use `Space` and left click as slot 1 casts.

## Abilities

Each entry in `abilities[]` defines either a projectile or melee skill.

### Common Ability Fields

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Ability identifier | 1-96 chars, ID format |
| `name` | Ability name | 1-36 chars |
| `shape` | Ability family | `projectile` or `melee` |
| `targeting` | Aim behavior | `free-aim` or `aim-assist` |
| `tags` | Optional trigger tags | Unique tag strings, each 1-32 chars, tag format |
| `damage` | Base damage | Number `0..10000` |
| `cooldownTicks` | Cooldown length | Integer `1..3600` |
| `radius` | Hit radius / effect radius | Number `0.05..10` |
| `range` | Effective range | Number `0.1..100` |
| `color` | UI/render color | `#rrggbb` |
| `charge` | Optional charge block | See below |
| `effects` | Optional effect list | See below |

### Projectile-Only Fields

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `worldCollision` | What happens on wall hit | `despawn` or `phase` |
| `speed` | Projectile travel speed | Number `0.05..10` |
| `lifetimeTicks` | Projectile lifetime | Integer `1..1200` |

### Melee-Only Fields

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `arcDegrees` | Melee arc | Number `1..360` |
| `windupTicks` | Startup delay | Integer `0..120` |
| `activeTicks` | Active hit window | Integer `1..120` |

### `charge`

Charge is optional. If present, it must look like this:

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `maxTicks` | Full charge duration | Integer `1..600` |
| `moveSpeedMultiplier` | Move slowdown while charging | Number `0..1`, defaults to `0.55` |
| `damageMultiplierMin` | Minimum damage scale | Number `0..20` |
| `damageMultiplierMax` | Maximum damage scale | Number `0..20`, must be `>= min` |
| `rangeMultiplierMin` | Optional minimum range scale | Number `0..20` |
| `rangeMultiplierMax` | Optional maximum range scale | Number `0..20`, must be paired with `Min` and `>= min` |
| `radiusMultiplierMin` | Optional minimum radius scale | Number `0..20` |
| `radiusMultiplierMax` | Optional maximum radius scale | Number `0..20`, must be paired with `Min` and `>= min` |
| `autoRelease` | Full-charge fire behavior | Must be `true` |

### `effects[]`

Effects are optional, but once present each entry must use one of the supported kinds below.

#### `knockback`

| Field | Accepted values |
| --- | --- |
| `kind` | `knockback` |
| `force` | Number `0.05..12` |

#### `slow`

| Field | Accepted values |
| --- | --- |
| `kind` | `slow` |
| `multiplier` | Number `0.05..1` |
| `durationTicks` | Integer `1..1200` |

#### `heal`

| Field | Accepted values |
| --- | --- |
| `kind` | `heal` |
| `target` | `self` or `hit` |
| `amount` | Number `0..10000` |

#### `selfDash`

| Field | Accepted values |
| --- | --- |
| `kind` | `selfDash` |
| `distance` | Number `0.05..12` |

#### `applyStatus`

| Field | Accepted values |
| --- | --- |
| `kind` | `applyStatus` |
| `target` | `self` or `hit` |
| `statusId` | Must reference `mechanics.statuses[]` |
| `durationTicks` | Optional integer `1..3600` |
| `stacks` | Optional integer `1..50` |

#### `spawnBody`

| Field | Accepted values |
| --- | --- |
| `kind` | `spawnBody` |
| `target` | `self`, `hit`, or `impact` |
| `inheritVelocity` | Optional number `0..4` |
| `body` | Physics body spec |

#### `snare`

| Field | Accepted values |
| --- | --- |
| `kind` | `snare` |
| `target` | Must be `hit` |
| `anchor` | `impact` or `body` |
| `durationTicks` | Integer `1..3600` |
| `radius` | Number `0.2..30` |
| `stiffness` | Number `1..2000` |
| `damping` | Number `0..200` |
| `color` | Optional `#rrggbb` |
| `body` | Required when `anchor` is `body`; uses the physics body spec |

#### `dragBody`

| Field | Accepted values |
| --- | --- |
| `kind` | `dragBody` |
| `target` | `self` or `hit` |
| `durationTicks` | Integer `1..3600` |
| `leashLength` | Number `0.2..30` |
| `stiffness` | Number `1..2000` |
| `damping` | Number `0..200` |
| `color` | Optional `#rrggbb` |
| `body` | Physics body spec |

#### Physics body spec

This spec is shared by `spawnBody`, `snare.anchor = body`, and `dragBody`.

| Field | Accepted values |
| --- | --- |
| `shape` | Must be `ball` |
| `radius` | Number `0.05..5` |
| `mass` | Number `0.05..200` |
| `friction` | Optional number `0..5`, defaults to `0.55` |
| `restitution` | Optional number `0..2`, defaults to `0.18` |
| `linearDamping` | Optional number `0..40`, defaults to `1.4` |
| `lifetimeTicks` | Integer `1..3600` |
| `color` | `#rrggbb` |

## Mechanics

`mechanics` is optional. If you omit it entirely, it becomes empty arrays for statuses, resources, and triggers.

## `mechanics.statuses[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Status identifier | 1-96 chars, ID format |
| `name` | Status name | 1-36 chars |
| `color` | UI/render color | `#rrggbb` |
| `durationTicks` | Default status duration | Integer `1..3600` |
| `tags` | Optional status tags | Unique tag strings |
| `stacking` | Stack behavior | `refresh` or `stack` |
| `maxStacks` | Max stacks when stacking | Integer `1..50` |
| `movementMultiplier` | Speed modifier | Number `0.05..5` |
| `damageDealtMultiplier` | Outgoing damage modifier | Number `0..10` |
| `damageTakenMultiplier` | Incoming damage modifier | Number `0..10` |
| `periodic` | Optional periodic action block | See below |

### `mechanics.statuses[].periodic`

| Field | Accepted values |
| --- | --- |
| `everyTicks` | Integer `1..1200` |
| `actions` | At least one mechanic action |

## `mechanics.resources[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Resource identifier | 1-96 chars, ID format |
| `name` | Resource name | 1-36 chars |
| `color` | UI/render color | `#rrggbb` |
| `max` | Resource cap | Number `1..100000` |
| `start` | Starting value | Number `0..max` |
| `regenPerTick` | Passive regen or decay | Number `-100..100` |

## Match and objectives

These are new top-level rule sections for objective-driven rooms.

### `match`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `teams` | Which score teams are in the match | At least one team entry |
| `durationTicks` | Match duration | Integer `300..36000` |
| `scoreLimit` | Winning score | Integer `1..1000` |
| `friendlyFire` | Friendly fire enabled | Boolean |
| `respawnMode` | Respawn behavior after death | `timed` |

Each team in `match.teams[]` includes:

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Team identifier | 1-96 chars, ID format |
| `name` | Team display name | 1-36 chars |
| `color` | Team color | `#rrggbb` |

### `objectives[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Objective identifier | 1-96 chars, ID format |
| `name` | Objective name | 1-36 chars |
| `kind` | Objective type | `relicPush`, `deathmatch`, `kingZone` |
| `spawn` | Objective spawn point | `x` and `y` numbers | (relicPush only) |
| `body` | Objective physics body | Physics body spec | (relicPush only) |
| `scoreZones` | Team scoring zones | See below | (relicPush only) |
| `zones` | Zone control areas | See below | (kingZone only) |
| `pointsPerKill` | Points awarded per kill | Integer `0..1000` | (deathmatch only) |
| `selfKillPenalty` | Self-kill penalty | Integer `0..1000` | (deathmatch only) |
| `friendlyFirePenalty` | Friendly-fire penalty | Integer `0..1000` | (deathmatch only) |
| `pointsPerSecond` | Zone scoring rate | Integer `0..1000` | (kingZone only) |
| `contestRule` | Zone control rule | `soloOnly`, `majority`, `firstIn` | (kingZone only) |
| `scoreCooldownTicks` | Score cooldown | Integer `0..1200` | (relicPush only) |
| `resetOnScore` | Reset objective after score | Boolean | (relicPush only) |

#### `scoreZones[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Zone identifier | 1-96 chars, ID format |
| `team` | Team that scores in this zone | Must match a team ID |
| `x` | Zone center X | Number `-200..200` |
| `y` | Zone center Y | Number `-200..200` |
| `radius` | Zone radius | Number `0.2..30` |
| `points` | Score value | Integer `1..100` |
| `color` | Optional zone color | `#rrggbb` |

#### `zones[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Zone identifier | 1-96 chars, ID format |
| `x` | Zone center X | Number `-200..200` |
| `y` | Zone center Y | Number `-200..200` |
| `radius` | Zone radius | Number `0.2..30` |
| `color` | Optional zone color | `#rrggbb` |

## `mechanics.triggers[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Trigger identifier | 1-96 chars, ID format |
| `name` | Optional friendly name | 1-48 chars |
| `event` | Trigger hook | `onCast`, `onHit`, `onDamageTaken`, `onStatusApplied`, `onStatusExpired`, `onKill`, `onLowHp`, `onObjectiveEnter`, `onObjectiveTick`, `onScore` |
| `conditions` | Optional gating conditions | Zero or more supported condition blocks |
| `actions` | Trigger results | At least one supported action block |

### Supported condition kinds

| Kind | Fields |
| --- | --- |
| `hasStatus` | `target: source|target`, `statusId` |
| `missingStatus` | `target: source|target`, `statusId` |
| `hpBelow` | `target: source|target`, `ratio: 0..1` |
| `resourceAtLeast` | `target: source|target`, `resourceId`, `amount: 0..100000` |
| `slotUsed` | `slot: 0..3` |
| `abilityTag` | `tag` |

### Supported action kinds

| Kind | Fields |
| --- | --- |
| `applyStatus` | `target: source|target`, `statusId`, optional `durationTicks: 1..3600`, optional `stacks: 1..50` |
| `removeStatus` | `target: source|target`, `statusId` |
| `dealDamage` | `target: source|target`, `amount: 0..10000`, optional `color` |
| `heal` | `target: source|target`, `amount: 0..10000` |
| `knockback` | `target: source|target`, `force: 0.05..12`, optional `direction: sourceToTarget|targetToSource|aim`, optional `color` |
| `slow` | `target: source|target`, `multiplier: 0.05..1`, `durationTicks: 1..1200`, optional `color` |
| `modifyResource` | `target: source|target`, `resourceId`, `amount: -100000..100000` |
| `flashEffect` | `target: source|target`, `radius: 0.05..30`, optional `color` |

Practical note:

- Trigger and periodic-action references are validated. If you reference a missing status or resource, the ruleset is rejected.

## NPC Configuration

`npcs` is optional. If you omit it entirely, it becomes empty arrays for archetypes, lab spawns, and session spawns.

## `npcs.archetypes[]`

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | NPC identifier | 1-96 chars, ID format |
| `name` | NPC name | 1-36 chars |
| `hue` | Render hue | Integer `0..359` |
| `team` | Default team | 1-96 chars, ID format |
| `hpMultiplier` | HP scale | Optional number `0.05..20`, defaults to `1` |
| `speedMultiplier` | Speed scale | Optional number `0..5`, defaults to `1` |
| `loadout.abilityIds` | NPC ability list | Up to 4 valid ability IDs |
| `behavior.mode` | AI behavior | `idle`, `wander`, `seek`, or `kite` |
| `behavior.aggroRange` | Acquire range | Optional number `0..100`, defaults to `18` |
| `behavior.preferredRange` | Desired range | Optional number `0..100`, defaults to `5` |
| `behavior.wanderRadius` | Wander radius | Optional number `0..100`, defaults to `5` |
| `casting.slots` | Which loadout slots the NPC may cast | Optional slot indexes `0..3`, unique and sorted |
| `casting.minRange` | Minimum cast distance | Optional number `0..100`, defaults to `0` |
| `casting.maxRange` | Maximum cast distance | Optional number `0..100`, defaults to `18`, must be `>= minRange` |

## `npcs.labSpawns[]` and `npcs.sessionSpawns[]`

These two arrays share the same spawn shape.

| Field | Purpose | Accepted values |
| --- | --- | --- |
| `id` | Spawn identifier | 1-96 chars, ID format |
| `archetypeId` | Which NPC to spawn | Must reference an archetype |
| `x` | Spawn X | Number `-200..200` |
| `y` | Spawn Y | Number `-200..200` |
| `team` | Optional team override | 1-96 chars, ID format |

Practical note:

- `labSpawns` are used only in `Lab`.
- `sessionSpawns` are used in `Solo` and `Host`.

## What Is Not Configurable Today

These values exist at runtime, but you do not configure them through the Rules JSON:

- Transport is always `webrtc`.
- Room IDs and peer IDs are generated at runtime.
- `rulesetHash` is always computed from the validated ruleset.
- `playerCount`, `createdAt`, and `lastHeartbeat` are runtime values.
- Room status is not a user-facing rules knob.

## Current Default Preset At A Glance

The shipped default preset currently uses:

- `id: beat-arena-v10`
- `name: Beat Arena Relic Push V10`
- `tickRate: 30`
- `maxPlayers: 6`
- `mapBundleId: local-grid-arena`
- `contentHash: local-content-v10`
- Arena size `38 x 24`
- 4 static obstacles
- 6 defined abilities
- 4 slotted player abilities
- 3 statuses
- 2 resources
- 7 triggers
- 3 NPC archetypes
- 1 lab spawn
- objective-driven relic push match config
- score zones for two teams
