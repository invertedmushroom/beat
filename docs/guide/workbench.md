# Arena Workbench

The Workbench edits Arena Classic rules. `src/app.ts` reaches it only through [`WorkbenchFeature`](../../src/ui/workbench/WorkbenchFeature.ts). The [room configuration guide](room-config-guide.md) describes the rule fields. The [rule semantics reference](rules-implementation.md) describes what each field does in the simulation.

## Rules pipeline

1. A player selects a match kit or edits rules through `WorkbenchFeature` and Advanced JSON.
2. `WorkbenchDraft` (`src/ui/workbench/draftPipeline.ts`) owns the single accepted `Ruleset`. It validates structured edits and `parseWorkbenchDocumentJson()` through `validateRuleset()`. It tracks an invalid JSON draft separately.
3. Validated rules update diagnostics, `#rules-json`, and the per-tab panels (`src/ui/workbench/panelSync.ts`). `BeatApp` calls `workbench.readSetupForLaunch()` and does not re-parse valid JSON.
4. Solo, Lab, and Host start only with a validated ruleset. An invalid JSON draft blocks launch and focuses `#rules-json`.
5. The Arena host advertises the rules fingerprint and map bundle ID alongside the game ID, game version, and the hash of the full setup.

## Library and current configuration

`src/ui/workbench/kits.ts` owns the authored catalog and `compileKit(selection)`.
The compiler rebuilds a complete `Ruleset` from either a match kit or an experiment
preset. It combines a movement chassis (`twinStick`, `tank`, `orthogonal`, `platform`),
four ability IDs, mutators, an optional bouncy relic, and optional mechanic addons
(`combos`, `bleed-dot`, `execute`). It validates the result through the rules
validator and applies each mutator once to fresh catalog values. Match kits start
without combo triggers or resources unless a player toggles them on. Experiment presets
retain their baseline mechanics and allow the same movement, ability, mutator, and
bouncy relic overrides.

`src/ui/workbench/kitsView.ts` owns the card markup, control translation, and UI
synchronization. `WorkbenchDraft` retains the selection with its compiled rules fingerprint
and commits changes through `commitRules()`. When accepted rules differ
from that fingerprint, `WorkbenchDraft` detaches the selection and preserves the custom rules.
Typing JSON detaches the selection immediately, including invalid drafts. Selecting
a new match or complete experiment card replaces the draft. Selecting
an addon experiment card (`bleed-dot`, `execute`) composes onto the active kit or clones
and extends custom rules. Kit selections are session state. Exports and hosted peers
receive ordinary compiled rules without kit metadata.

Library is the initial workbench tab and the lobby's single configuration entrypoint.
Matches contains complete match kits. Experiments contains complete arena and mechanic
presets. The separate Add mechanics section contains composable mechanic packages.
`experiments.ts` owns those builders and the toggleable mechanic packages
(`MECHANIC_PRESETS`: Combo Mechanics, Bleed Over Time, Low HP Execute). The Library and
the Mechanics tab both expose the packages.

`configurationView.ts` derives the current arena, movement summary, and four ability
cards from accepted rules. Custom edits detach recipe controls but keep these cards
available for inspection and editing. The lobby derives its summary from the same rules.
When JSON is invalid, both views identify the displayed configuration as the last valid
one. Starting play routes the player to the invalid draft instead of starting a worker.

## Movement

`movementView.ts` owns the single movement-package picker in the Player tab, beside
the detailed movement fields. Attached recipes recompile through `compileKit()`.
Custom rules use `withMovementPackage()`, which changes only movement tuning and aim.

## Abilities and mechanics

The Abilities tab inspects one selected ability at a time (`#workbench-ability-select`).
`abilityView.ts` derives its schematic, timings, effect nodes, and potential trigger
links from accepted rules. It holds no separate graph state. Effect links reach the
field editor. Trigger links select the Mechanics editor. The Lab
action starts the current loadout without equipping the inspected ability. The Library
retains ownership of the four loadout pickers.

The Mechanics tab provides one-click mechanic package toggles alongside trigger
add and remove controls (`#workbench-add-trigger`, `#workbench-remove-trigger`). It hides
the trigger detail editor when a ruleset has no triggers. Library and Mechanics package
controls use the same renderer and toggle operation. Invalid JSON disables package
changes until the draft is repaired or replaced.

Structured input commits skip unchanged values, so a later blur or change event does
not rebuild the next focused field. Delegated workbench listeners own library
and editor actions.

## Play buttons and the bouncy relic

Library play buttons use the Solo and Host entrypoints. The Bouncy Relic option
is available on any Relic Push ruleset and changes only relic body tuning. Players
can push the ball through Rapier body contacts or strike dynamic physics bodies with
projectile and melee abilities. The impulse scales with damage, knockback force, and charge.
Objective logic owns goals, scoring, and resets. Player movement and
network formats are unchanged.
