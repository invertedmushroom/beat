# Control ergonomics & local UI preferences — design reference

> Status: **Implemented** and revised after the profile-registry refactor.
> Beat now splits control ergonomics into three layers:
> `src/input/profiles.ts` for widget/layout presets,
> `src/input/profileRegistry.ts` for runtime behavior,
> and `src/app.ts` + `src/input/InputController.ts` for source wiring.
>
> This document is the architectural reference for Beat's current multi-modal,
> profile-driven control system and the remaining cleanup work around it.

## 1. What Beat already has

- **Local-only UI preferences** now live in `src/ui/preferences.ts` under
  `beat.uiPreferences.v2`, with v1 fallback/migration kept intact. Profile
  choice is stored per capability bucket so the same user can prefer different
  defaults on desktop, touch-only, and hybrid devices.
- **`app.ts` hot-applies** these by setting CSS custom properties and `data-*`
  flags on `.app-shell`. UI prefs still do **not** alter the rules fingerprint
  (asserted by tests).
- **Capability detection and last-active modality tracking** exist in
  `src/input/capabilities.ts` via `detectCapabilities()` and `ModalityTracker`.
  Default profile selection is bucket-aware (`fine-only | coarse-only | hybrid`).
- Drag the movement stick sideways to
  walk, then push it up or tap the opposite pad to jump.
- **Runtime behavior is now declarative**: `src/input/profileRegistry.ts`
  defines per-profile override composition, joystick constraint, fire-pad role,
  pointer-world mode, mouse-aim policy, hint text, and labels.
- **`PointerWorldAdapter` is in active use**: `tap-move` routes canvas taps to
  movement targets, while `tap-fire` / `tank-single-tap` route them into the
  tap-fire / hold-to-charge gesture flow.
- In the platformer, tapping open air just below a shelf targets the first
  standable surface underneath the tap. Tapping the shelf itself targets its top.
  From a stationary ledge, a sideways tap in open air near rider height asks
  for one jump through that point. Tapping the far bank selects a landing.
  An unreachable or abandoned route flashes a red cross at the original tap for
  400 ms. Manual cancellation and arrival clear the active ring immediately.
- **Rules support multiple movement modes**: `twinStick | tank | platform |
  orthogonal`, plus `aim.mode = free | facing`. Worker logic and client
  prediction both implement the orthogonal branch.
- **Automated coverage now spans both behavior and presentation**: unit tests
  cover rules adaptation and the profile registry, while Playwright covers core
  mobile movement, charged-skill aiming, tank mode, platform mode, and local
  preferences persistence.

## 2. Device and game differences
- `@media (pointer: coarse), (max-width: 760px)` conflates **viewport width**
  with **input modality**. Per MDN, `pointer` is the *primary* pointer,
  `any-pointer` covers *any* available pointer, and `navigator.maxTouchPoints`
  reports touch capacity. A narrow desktop window ≠ a phone; a touch laptop
  with a mouse attached ≠ a phone either.
- W3C explicitly discourages locking users into one input mechanism (mixed
  input is the norm: mouse + touch laptops, phones with attached keyboards,
  pen + finger, etc.).
- The same pad can serve different actions across games. Floodgate Ferry uses
  the action pad for jumping, while Arena Classic can use it for aiming or steering.
- A binary "phone vs desktop" decision at launch cannot follow the user when
  they pair/unpair input devices mid-session.

## 3. Design principles

1. **Rules stay authoritative** (movement mode, aim mode, speed, turn,
   reverse, gravity, jump). UI prefs must never change the rules fingerprint.
2. **Local layer becomes profile-driven**, not a flat blob. Profiles answer
   "which widgets, where, doing what, with which hints".
3. **Capabilities are detected from web standards**, not user-agent strings:
   `pointer`, `any-pointer`, `navigator.maxTouchPoints`, and
   `PointerEvent.pointerType` for last-active modality tracking.
4. **Preset-first, custom-second.** Ship a curated set of built-in profiles.
  Expose per-widget tweaks only inside a `custom` profile to avoid
  configuration overload.
5. **Game-aware defaults.** Movement and aim modes guide the initial profile.
   Players can try any profile from the in-match Controls picker.
6. **Honor concurrent input** (WCAG): keep the touch overlay available when a
   touch event arrives, fade it when keyboard/mouse takes over — without
   discarding the user's chosen profile.
7. **Target sizes**: minimum 24×24 CSS px (WCAG AA), prefer 44×44 (AAA) for
   critical actions. Current 58×58 mobile skill buttons are a floor, not a
   regression target.
8. **Single-pointer alternatives** for any path/multi-touch gesture (WCAG
   2.5.1).

## 4. Local preference data

`UiPreferencesV2` stores a preferred profile ID per device capability bucket,
the custom layout, HUD settings and which profile hints have been shown. When
loading v1 preferences, the client carries the existing layout settings into the
custom preset and leaves profile selection automatic. [Preference types and migration](../src/ui/preferences.ts)

`UiProfile` describes a layout. `ProfileBehavior` defines how the stick, pads
and canvas gestures produce input and which movement and aim modes they support.
[Layout presets](../src/input/profiles.ts) · [Behavior registry](../src/input/profileRegistry.ts)

## 5. Curated profile presets

| Profile            | Movement                         | Aim / fire                              | Notes                                                                                       |
| ------------------ | -------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| `desktop-kbm`      | WASD                             | Mouse aim, LMB/keys cast                | Formalises today's desktop default.                                                         |
| `mmo-touch`        | Left thumbstick                  | Right fire pad + drag-to-aim on charged | Today's mobile default baseline.                                               |
| `tap-move`         | Tap empty ground = `moveTo`      | Tap actor = `engage`; skills on right   | Uses smart canvas visual position coordinate offsets. Vertical direct jump taps on spot.   |
| `tap-fire`         | Left thumbstick                  | Quick tap to fire, drag hold to aim     | Tap-to-fire hold-to-aim mobile gesture engine. Locks last aim vector on release.            |
| `tank-touch` | Vertical throttle | Horizontal steering | Each pad controls one axis. |
| `tank-single`      | Unrestrained left joystick       | Skills on opposite side                 | Single stick proportional driving (distance = throttle, angle = steering).                  |
| `tank-single-tap`  | Unrestrained left joystick       | Tap/hold on canvas + skills             | Composes single-stick tank steering with tap-fire / hold-to-charge world-tap gestures.     |
| `platform-touch` | Movement stick | Action pad | In Floodgate Ferry, push the stick up or tap the action pad to jump. |
| `orthogonal-touch` | Left stick (4-way gate lock)     | Skills on opposite side                 | Locks mechanical knob to horizontal or vertical axis purely to prevent diagonal drift.     |

The registry supplies a first-use hint for `tap-move`, `tap-fire` and
`tank-single-tap`. The app remembers which profile hints it has shown locally.

## 6. Current implementation

### 6.1 Capability and preference resolution
1. `src/input/capabilities.ts` detects the current capability bucket and tracks
   the last-active modality.
2. `src/ui/preferences.ts` uses the saved choice for that bucket. On first use
   it adapts the device default to the game's movement and aim modes.
3. Choosing a profile applies it immediately and returns keyboard focus to the
   game. The choice carries across matches for that device bucket.

### 6.2 Presentation vs behavior split
1. `src/input/profiles.ts` owns layout presets (`UiProfile`). Its public
   `adaptProfileToRules()` function delegates compatibility checks and fallback
   selection to the behavior registry.
2. `src/input/profileRegistry.ts` owns runtime behavior (`ProfileBehavior`):
   override composition, pad constraints, fire-pad role, pointer-world mode,
   mouse-aim policy, labels, and hint text.

### 6.3 Runtime wiring
1. `src/app.ts` reads `ProfileBehavior` to:
   - derive the profile-picker options,
   - decide pointer-world ownership (`none`, `tap-target`, `tap-fire`),
   - dispatch the declared override pipeline in order.
2. `src/input/InputController.ts` reads `ProfileBehavior` to:
   - repurpose the right pad as steering for `tank-touch`,
   - lock the left pad to Y-only for `tank-touch`,
   - lock the left pad to the dominant axis for `orthogonal-touch`,
   - preserve standard aim-and-fire semantics for the remaining profiles.

### 6.4 Remaining cleanup opportunities
- Floodgate Ferry's Platform touch jump uses stick direction. Near the center,
  even a two-pixel upward offset triggered a jump in mobile Chromium emulation.
  When tuning jump input, also test rolling the stick upward during a run and
  tapping the opposite pad.
- Compatibility metadata now lives alongside other per-profile behavior in
  `src/input/profileRegistry.ts`, but the fallback policy is still centralized
  rather than fully declarative. If the set of profile families grows, that may
  be worth revisiting.
- Tap-fire canvas gestures now live in `src/input/tapFirePointerGesture.ts`.
  If more world-pointer gesture variants appear, the next step is a shared
  pointer-world gesture layer rather than more one-off helpers.
- `custom` currently mirrors `mmo-touch` behavior and only customizes layout.
  If custom semantics become user-configurable, the behavior registry will need
  a custom branch too.

## 7. Test matrix

**Automated (Playwright)** — extend, don't replace:
- v1 → v2 prefs migration; rules fingerprint unchanged.
- Each preset: widgets present/absent as declared.
- Profile hot-switch mid-session.
- Tap-to-move: empty ground vs actor engage.
- Hybrid: touch event then mouse event updates hint surface but not profile.

**Manual matrix (small, repeatable)**:
- Devices: small phone portrait, large phone, tablet, touch laptop, desktop KBM.
- Rules: `twinStick`+`free`, `tank`+`facing`, `platform`.
- Ergonomics: left- and right-handed touch.

**Metrics worth recording** (not lab-grade, just structured):
- time-to-first-move, time-to-first-aimed-cast,
- accidental cast rate, accidental movement rate,
- hint dismissal rate, profile switch rate,
- restart-before-match-feels-good rate.

## 8. Non-goals

- No giant "every knob exposed" settings screen.
- No abandoning the current `UiPreferences` boundary — rules stay
  authoritative, prefs stay local.
- No vendor-specific UA sniffing. Capabilities only via standards.
- No multi-finger gestures without single-pointer fallback (WCAG 2.5.1).

## 9. Open questions

- Should `custom` remain layout-only, or should it eventually choose from the
  same behavior primitives as built-in profiles?
- Future variants such as d-pad movement, pen-hover affordances, or alternate
  orthogonal/tank pads should reuse the same canonical `PlayerInput` contract.
  The open question is only how many new local override keys they justify.
- Should profile choice be synced across devices for the same player? Current
  answer remains no — these are local ergonomics by design.

## 10. References

- MDN: `@media (pointer)`, `@media (any-pointer)`, `navigator.maxTouchPoints`,
  `PointerEvent.pointerType`.
- W3C WCAG: Concurrent Input Mechanisms; Pointer Gestures (2.5.1); Target Size
  (2.5.5 / 2.5.8).
- Repo: [src/ui/preferences.ts](../src/ui/preferences.ts),
  [src/input/capabilities.ts](../src/input/capabilities.ts),
  [src/input/profiles.ts](../src/input/profiles.ts),
  [src/input/profileRegistry.ts](../src/input/profileRegistry.ts),
  [src/app.ts](../src/app.ts),
  [src/input/InputController.ts](../src/input/InputController.ts),
  [src/input/PointerWorldAdapter.ts](../src/input/PointerWorldAdapter.ts),
  [tests/solo-smoke.spec.ts](../tests/solo-smoke.spec.ts),
  [AGENTS.md](../AGENTS.md).
