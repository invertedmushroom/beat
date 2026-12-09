# Controls and local preferences

Beat maps keyboard, mouse, touch, and pen input into one canonical `PlayerInput`. A **control profile** decides which on-screen widgets appear and how each gesture becomes input. Profiles and HUD layout are local preferences. They never change the rules or the match setup hash.

## Design rules

1. **Rules stay authoritative.** The ruleset or game descriptor fixes movement mode, aim mode, speed, turn, gravity, and jump. A profile only changes how the player expresses those inputs.
2. **Capabilities come from web standards.** Beat reads `pointer`, `any-pointer`, `navigator.maxTouchPoints`, and `PointerEvent.pointerType`. Beat does not read the user agent string. A narrow desktop window is not a phone, and a touch laptop with a mouse is not a phone either.
3. **Presets first.** Beat ships curated profiles. The `custom` profile exposes per-widget choices.
4. **Game-aware defaults.** The movement and aim modes of the game select the first profile. A player can switch to any compatible profile from the in-match Controls picker.
5. **Concurrent input.** A touch event keeps the touch overlay available. Keyboard or mouse input fades the overlay and keeps the chosen profile.
6. **Target size.** Touch targets are at least 24×24 CSS px. Critical actions use 44×44 or larger.
7. **Single-pointer alternative.** Every path or multi-touch gesture has a single-pointer equivalent (WCAG 2.5.1).

## Layout and behavior

Control ergonomics has three layers.

| Layer | File | Owns |
| :--- | :--- | :--- |
| Layout | [`src/input/profiles.ts`](../../src/input/profiles.ts) | `UiProfile`: which widgets show, skill bar layout, scale, opacity, handedness, hint verbosity. |
| Behavior | [`src/input/profileRegistry.ts`](../../src/input/profileRegistry.ts) | `ProfileBehavior`: override pipeline, joystick constraint, fire-pad role, pointer-world mode, mouse-aim policy, hint text, compatible movement and aim modes. |
| Wiring | [`src/app.ts`](../../src/app.ts), [`src/input/InputController.ts`](../../src/input/InputController.ts) | Reads `ProfileBehavior` fields. Neither file branches on a profile ID. |

`src/app.ts` uses `ProfileBehavior` to build the profile picker, to decide which gesture owns canvas taps (`none`, `tap-target`, `tap-fire`), and to run the declared overrides in order. `InputController` uses `ProfileBehavior` to constrain the movement pad and to decide whether the right pad aims or steers.

To add a profile, add one `UiProfile` entry to `profiles.ts` and one `ProfileBehavior` entry to `profileRegistry.ts`, then extend the tests for both files. Map new gestures into the existing `PlayerInput` fields. `adaptProfileToRules()` in `profiles.ts` is the public entry point for compatibility. The compatibility data lives in `profileRegistry.ts`.

Canvas gestures have their own modules. [`PointerWorldAdapter`](../../src/input/PointerWorldAdapter.ts) converts canvas pointer events to world positions. [`tapMove.ts`](../../src/input/tapMove.ts) follows a tap target or a planned route. [`tapFirePointerGesture.ts`](../../src/input/tapFirePointerGesture.ts) owns the tap-to-fire and hold-to-charge lifecycle. Extend those modules for a new world-pointer gesture.

## Profiles

`profileRegistry.ts` is the source for this list.

| Profile | Movement | Aim and fire | Movement modes | Aim modes |
| :--- | :--- | :--- | :--- | :--- |
| `desktop-kbm` | Keyboard | Mouse aim, click or keys cast | all | all |
| `mmo-touch` | Left stick | Right fire pad, drag to aim charged skills | `twinStick` | `free` |
| `tap-move` | Tap the canvas to set a move target | Skill buttons, drag to aim | all | all |
| `tap-fire` | Left stick | Tap the canvas to fire, hold to charge. Mouse aim is off. | all | `free` |
| `tank-touch` | Left pad is throttle only | Right pad steers | `tank` | all |
| `tank-single` | One stick: distance is throttle, angle is steering | Skill buttons | `tank` | all |
| `tank-single-tap` | One stick, as `tank-single` | Tap the canvas to fire, hold to charge | `tank` | `free` |
| `platform-touch` | Stick. Push up to jump. | Action pad also jumps | `platform` | all |
| `platform-buttons` | Stick moves left and right. Pull down to drop through a ledge. Stick up does not jump. | Jump and skill buttons | `platform` | all |
| `orthogonal-touch` | Stick locked to the dominant axis | Skill buttons | `orthogonal` | all |
| `custom` | Chosen by the player | Chosen by the player | any | any |

`custom` starts as a copy of `mmo-touch`. The player chooses its widgets, joystick constraint, and pointer-world mode. `resolveProfileBehavior()` coerces those choices to the active rules. For example, an orthogonal game always gets the cardinal stick, and a facing-aim game never gets tap-to-fire.

The registry supplies a first-use hint for `tap-move`, `tap-fire`, and `tank-single-tap`. Beat records locally which hints the player has seen.

## Choosing a profile

1. [`src/input/capabilities.ts`](../../src/input/capabilities.ts) classifies the device into a capability bucket: `fine-only`, `coarse-only`, `hybrid`, or `none`. `ModalityTracker` follows the last active input kind.
2. [`src/ui/preferences.ts`](../../src/ui/preferences.ts) uses the saved profile for that bucket. On first use the default is `mmo-touch` for `coarse-only` and `desktop-kbm` otherwise.
3. When the profile is incompatible with the game, `coerceProfileToRules()` substitutes a profile: `platform-buttons` for platform movement, `tank-touch` for tank movement, `orthogonal-touch` for orthogonal movement, `tap-move` for facing aim, and `mmo-touch` otherwise.
4. Choosing a profile applies it immediately and returns keyboard focus to the game. The choice persists for that bucket across matches.

## Tap navigation in Floodgate Ferry

With `tap-move` in the platformer:

- Tapping a shelf targets its top. Tapping open air just below a shelf targets the first standable surface under the tap.
- Standing beside a raised solid ledge, tap its top to climb it. If a diagonal jump would clip the lip, the rider can jump straight up, start steering partway through the rise, then land and walk to the tap. The right edge of the raised bank in Bellows is one place to try this.
- During that jump, tap the same shelf again to change where the rider walks. The rider finishes the original jump, then checks the walk to your latest tap from where they landed. Tapping another platform requests a new route immediately.
- Tapping the far bank selects a landing. The planner routes through walks, drops, jumps, and bounce pads.
- From a ledge, a sideways tap in open air near rider height requests one jump through that point.
- A tap above the rider jumps.
- An unreachable or abandoned route flashes a red cross at the tap. Arrival and manual cancellation clear the target ring.

The planner lives in the game module ([`tapSurface.ts`](../../src/games/platformer/tapSurface.ts), [`navGraph.ts`](../../src/games/platformer/navGraph.ts), [`airTap.ts`](../../src/games/platformer/airTap.ts)). Open follow-ups are in the [tap navigation plan](../plan/tap-move-navigation.md).

## Local preferences

`UiPreferencesV2` lives in `localStorage` under `beat.uiPreferences.v2`. It stores the preferred profile per capability bucket, the custom profile, the HUD layout, HUD scale and density, and the hints already shown. Loading v1 preferences carries the old layout settings into the custom profile and leaves profile selection automatic. [Preference types and migration](../../src/ui/preferences.ts)

`src/app.ts` applies preferences live through CSS custom properties and `data-*` attributes on `.app-shell`. The Controls & HUD drawer ([`hudCustomizer.ts`](../../src/ui/hudCustomizer.ts)) edits the profile and the orientation-aware HUD layout ([`hudLayout.ts`](../../src/ui/hudLayout.ts)).

## Testing

Unit tests cover the registry, the layout presets, capability detection, preferences and migration, and the tap follower (`src/input/*.test.ts`, `src/ui/preferences.test.ts`, `src/ui/hudLayout.test.ts`). Playwright covers mobile movement, charged-skill aiming, tank mode, platform mode, tap navigation, and preference persistence ([`tests/solo-smoke.spec.ts`](../../tests/solo-smoke.spec.ts), [`tests/platformer.spec.ts`](../../tests/platformer.spec.ts)).

When a change touches touch input, also check by hand:

- Devices: small phone in portrait, large phone, tablet, touch laptop, desktop with keyboard and mouse.
- Rules: `twinStick` with `free` aim, `tank` with `facing` aim, `platform`.
- Handedness: left and right.
- `platform-touch` jump: roll the stick upward during a run, and tap the opposite pad. Near the stick center, a two-pixel upward offset triggered a jump in mobile Chromium emulation.

## References

- MDN: `@media (pointer)`, `@media (any-pointer)`, `navigator.maxTouchPoints`, `PointerEvent.pointerType`.
- W3C WCAG: Concurrent Input Mechanisms, Pointer Gestures (2.5.1), Target Size (2.5.5 and 2.5.8).
