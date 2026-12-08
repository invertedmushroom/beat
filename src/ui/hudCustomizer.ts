import type { CapabilityBucket } from '../input/capabilities';
import {
  BUILTIN_PROFILE_IDS,
  getBuiltinProfile,
  type ControlModes,
  type Handedness,
  type MovementWidget,
  type UiProfile,
  type UiProfileId,
} from '../input/profiles';
import {
  getControlProfileOptions,
  isProfileCompatibleWithRules,
  resolveProfileBehavior,
  type JoystickConstraint,
  type PointerWorldMode,
} from '../input/profileRegistry';
import {
  defaultHudOrientationLayout,
  detectHudOrientation,
  offsetToPixels,
  pixelsToOffset,
  type HudCustomConfig,
  type HudLayoutPreset,
  type HudOrientation,
  type HudWidgetId,
} from './hudLayout';
import {
  resolveActiveProfileId,
  resolveProfile,
  type UiPreferences,
  type UiPreferencesV2,
} from './preferences';

export type HudCustomizerCallbacks = {
  getState: () => {
    v1: UiPreferences;
    v2: UiPreferencesV2;
    bucket: CapabilityBucket;
    controlModes: ControlModes | undefined;
  };
  onUpdate: (next: { v1?: UiPreferences; v2?: UiPreferencesV2 }) => void;
  onEditModeChange: (editing: boolean) => void;
  onOpenChange?: (open: boolean) => void;
  focusCanvas: () => void;
};

const PROFILE_OPTIONS = getControlProfileOptions();

const MOVEMENT_RULE_LABELS: Readonly<Record<ControlModes['movement'], string>> = {
  twinStick: 'Twin Stick',
  tank: 'Heavy Tank',
  platform: 'Platform',
  orthogonal: '4-Way',
};

const SHORT_PRESET_LABELS: Readonly<Partial<Record<UiProfileId, string>>> = {
  'platform-buttons': 'Stick + Buttons',
  'platform-touch': 'Twin Stick',
  'tap-move': 'Tap to Move',
  'tap-fire': 'Tap to Fire',
  'mmo-touch': 'Twin Stick',
  'desktop-kbm': 'Keyboard + Mouse',
  'tank-touch': 'Tank Twin Stick',
  'tank-single': 'Single Tank Stick',
  'tank-single-tap': 'Tank Stick + Tap Fire',
  'orthogonal-touch': '4-Way Stick',
};

export function hudCustomizerTriggerHtml(): string {
  return `<button id="controls-toggle" class="button arena-action-button" type="button" aria-expanded="false" aria-controls="controls-drawer">Controls</button>`;
}

export function hudCustomizerHtml(): string {
  return `
    <div id="hud-edit-banner" class="hud-edit-banner" hidden>
      <span id="hud-edit-label" class="hud-edit-banner__label">Drag controls to reposition</span>
      <div class="hud-edit-banner__actions">
        <button id="hud-edit-reset" class="button button--small" type="button">Reset</button>
        <button id="hud-edit-done" class="button button--primary button--small" type="button">Done</button>
      </div>
    </div>
    <aside id="controls-drawer" class="controls-drawer" aria-label="Controls and HUD customizer" hidden>
      <div class="controls-drawer__header">
        <div>
          <h2 class="controls-drawer__title">Controls &amp; HUD</h2>
          <span id="controls-orientation-badge" class="controls-drawer__badge">Landscape</span>
        </div>
        <button id="controls-close" class="button button--small" type="button">Close</button>
      </div>
      <div class="controls-drawer__body">
        <div class="controls-section">
          <div class="controls-section__label">Quick presets</div>
          <div id="controls-presets" class="controls-chips" role="group" aria-label="Control presets"></div>
        </div>

        <div class="controls-section">
          <div class="controls-section__label">Movement</div>
          <div class="controls-segmented" data-control-group="movement" role="group" aria-label="Movement mode">
            <button type="button" class="controls-seg" data-move-mode="leftStick">Stick</button>
            <button type="button" class="controls-seg" data-move-mode="tapMove">Tap to move</button>
            <button type="button" class="controls-seg" data-move-mode="keyboard">Keyboard</button>
          </div>
        </div>

        <div class="controls-section">
          <div class="controls-section__label">Right-side controls</div>
          <div class="controls-segmented" data-control-group="right" role="group" aria-label="Right-side controls">
            <button type="button" class="controls-seg" data-right-mode="buttons">Buttons</button>
            <button type="button" class="controls-seg" data-right-mode="twinStick">Twin Stick</button>
            <button type="button" class="controls-seg" data-right-mode="tapFire">Tap to fire</button>
          </div>
        </div>

        <div id="controls-stick-section" class="controls-section">
          <div class="controls-section__label">Left stick behavior</div>
          <div class="controls-segmented" data-control-group="stick" role="group" aria-label="Left stick behavior">
            <button type="button" class="controls-seg" data-stick-mode="horizontal-drop">No up-jump</button>
            <button type="button" class="controls-seg" data-stick-mode="none">Free 360°</button>
            <button type="button" class="controls-seg" data-stick-mode="tank-steering">Twin-pad</button>
            <button type="button" class="controls-seg" data-stick-mode="tank-single">Single stick</button>
          </div>
        </div>

        <div class="controls-section">
          <div class="controls-section__label">Skill bar layout</div>
          <div class="controls-segmented" data-control-group="preset" role="group" aria-label="Skill bar layout">
            <button type="button" class="controls-seg" data-hud-preset="thumb-cluster">Thumb</button>
            <button type="button" class="controls-seg" data-hud-preset="bottom-bar">Bottom</button>
            <button type="button" class="controls-seg" data-hud-preset="compact-strip">Compact</button>
            <button type="button" class="controls-seg" data-hud-preset="side-rail">Rail</button>
          </div>
        </div>

        <div class="controls-section controls-section--inline">
          <div class="controls-section__label">Handedness</div>
          <div class="controls-segmented" data-control-group="handedness" role="group" aria-label="Handedness">
            <button type="button" class="controls-seg" data-handedness="right">Right</button>
            <button type="button" class="controls-seg" data-handedness="left">Left</button>
          </div>
        </div>

        <div class="controls-sliders">
          <label class="controls-slider">
            <span>Size <strong id="controls-scale-value">100%</strong></span>
            <input id="controls-scale" type="range" min="0.75" max="1.35" step="0.05" value="1" />
          </label>
          <label class="controls-slider">
            <span>Opacity <strong id="controls-opacity-value">88%</strong></span>
            <input id="controls-opacity" type="range" min="0.25" max="1" step="0.05" value="0.88" />
          </label>
        </div>

        <label class="controls-toggle-row">
          <input id="controls-force-touch" type="checkbox" />
          <span>Show touch pads on desktop</span>
        </label>

        <div class="controls-actions">
          <button id="controls-edit-hud" class="button button--primary" type="button">Edit HUD positions</button>
          <button id="controls-reset-hud" class="button" type="button">Reset layout</button>
        </div>

        <details class="controls-advanced">
          <summary>All control profiles</summary>
          <select id="control-profile-select" class="control-profile-picker__select" aria-label="Control profile">
            ${PROFILE_OPTIONS.map(o => `<option value="${o.value}">${o.label}</option>`).join('')}
          </select>
        </details>
      </div>
    </aside>
  `;
}

export function applyHudLayoutToDom(
  shell: HTMLElement,
  hudLayout: HudCustomConfig,
  viewportWidth: number,
  viewportHeight: number,
): HudOrientation {
  const orientation = detectHudOrientation(viewportWidth, viewportHeight);
  const current = hudLayout[orientation];
  shell.dataset.hudOrientation = orientation;
  shell.dataset.hudPreset = current.preset ?? '';
  shell.dataset.forceTouch = String(hudLayout.forceTouchControls);
  const movePx = offsetToPixels(current.offsets.movePad, viewportWidth, viewportHeight);
  const firePx = offsetToPixels(current.offsets.firePad, viewportWidth, viewportHeight);
  const skillsPx = offsetToPixels(current.offsets.skillBar, viewportWidth, viewportHeight);
  shell.style.setProperty('--hud-move-x', `${movePx.x}px`);
  shell.style.setProperty('--hud-move-y', `${movePx.y}px`);
  shell.style.setProperty('--hud-fire-x', `${firePx.x}px`);
  shell.style.setProperty('--hud-fire-y', `${firePx.y}px`);
  shell.style.setProperty('--hud-skills-x', `${skillsPx.x}px`);
  shell.style.setProperty('--hud-skills-y', `${skillsPx.y}px`);
  return orientation;
}

export class HudCustomizerFeature {
  private readonly toggleButton: HTMLButtonElement;
  private readonly drawer: HTMLElement;
  private readonly closeButton: HTMLButtonElement;
  private readonly orientationBadge: HTMLElement;
  private readonly presetsRoot: HTMLElement;
  private readonly stickSection: HTMLElement;
  private readonly scaleInput: HTMLInputElement;
  private readonly scaleValue: HTMLElement;
  private readonly opacityInput: HTMLInputElement;
  private readonly opacityValue: HTMLElement;
  private readonly forceTouchInput: HTMLInputElement;
  private readonly editHudButton: HTMLButtonElement;
  private readonly resetHudButton: HTMLButtonElement;
  private readonly profileSelect: HTMLSelectElement;
  private readonly editBanner: HTMLElement;
  private readonly editLabel: HTMLElement;
  private readonly editResetButton: HTMLButtonElement;
  private readonly editDoneButton: HTMLButtonElement;
  private readonly arenaView: HTMLElement;
  private readonly widgets: ReadonlyArray<{ id: HudWidgetId; element: HTMLElement }>;
  private drawerOpen = false;
  private editingHud = false;
  private activeDrag?: {
    widgetId: HudWidgetId;
    element: HTMLElement;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    startOffsetPx: { x: number; y: number };
  };
  private readonly cleanups: Array<() => void> = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: HudCustomizerCallbacks,
  ) {
    this.arenaView = requireEl(root, '#arena-view');
    this.toggleButton = requireEl<HTMLButtonElement>(root, '#controls-toggle');
    this.drawer = requireEl(root, '#controls-drawer');
    this.closeButton = requireEl<HTMLButtonElement>(root, '#controls-close');
    this.orientationBadge = requireEl(root, '#controls-orientation-badge');
    this.presetsRoot = requireEl(root, '#controls-presets');
    this.stickSection = requireEl(root, '#controls-stick-section');
    this.scaleInput = requireEl<HTMLInputElement>(root, '#controls-scale');
    this.scaleValue = requireEl(root, '#controls-scale-value');
    this.opacityInput = requireEl<HTMLInputElement>(root, '#controls-opacity');
    this.opacityValue = requireEl(root, '#controls-opacity-value');
    this.forceTouchInput = requireEl<HTMLInputElement>(root, '#controls-force-touch');
    this.editHudButton = requireEl<HTMLButtonElement>(root, '#controls-edit-hud');
    this.resetHudButton = requireEl<HTMLButtonElement>(root, '#controls-reset-hud');
    this.profileSelect = requireEl<HTMLSelectElement>(root, '#control-profile-select');
    this.editBanner = requireEl(root, '#hud-edit-banner');
    this.editLabel = requireEl(root, '#hud-edit-label');
    this.editResetButton = requireEl<HTMLButtonElement>(root, '#hud-edit-reset');
    this.editDoneButton = requireEl<HTMLButtonElement>(root, '#hud-edit-done');
    this.widgets = [
      { id: 'movePad', element: requireEl(root, '#touch-joystick') },
      { id: 'firePad', element: requireEl(root, '#touch-fire') },
      { id: 'skillBar', element: requireEl(root, '#skill-bar') },
    ];
    this.bindEvents();
  }

  isOpen(): boolean {
    return this.drawerOpen;
  }

  isEditingHud(): boolean {
    return this.editingHud;
  }

  close(returnFocus = true): void {
    if (this.editingHud) this.setEditMode(false, false);
    if (!this.drawerOpen) return;
    this.drawerOpen = false;
    this.drawer.hidden = true;
    this.toggleButton.setAttribute('aria-expanded', 'false');
    this.callbacks.onOpenChange?.(false);
    if (returnFocus) this.callbacks.focusCanvas();
  }

  open(): void {
    if (this.editingHud) this.setEditMode(false, false);
    this.drawerOpen = true;
    this.drawer.hidden = false;
    this.toggleButton.setAttribute('aria-expanded', 'true');
    this.sync();
    this.callbacks.onOpenChange?.(true);
  }

  sync(): void {
    const { v1, v2, bucket, controlModes } = this.callbacks.getState();
    const profileId = resolveActiveProfileId(v2, bucket, controlModes);
    const profile = resolveProfile(v2, profileId);
    const behavior = resolveProfileBehavior(profile, controlModes);
    const orientation = this.currentOrientation();
    const movementMode = controlModes?.movement;
    const aimMode = controlModes?.aim;

    this.profileSelect.value = profileId;
    const orientationLabel = orientation === 'portrait' ? 'Portrait' : 'Landscape';
    this.orientationBadge.textContent = movementMode
      ? `Match: ${MOVEMENT_RULE_LABELS[movementMode]} · ${orientationLabel}`
      : `${orientationLabel} layout`;
    this.editLabel.textContent = `Drag controls (${orientation}) to reposition`;

    // Render compatible quick presets for current game mode.
    this.renderPresets(profileId, controlModes);

    // Highlight active movement / right-side / stick / preset / handedness controls.
    const moveMode: MovementWidget = profile.movementWidget === 'tapMove' ? 'tapMove' : profile.movementWidget === 'keyboard' ? 'keyboard' : 'leftStick';
    this.markSelected('[data-move-mode]', 'moveMode', moveMode);

    const rightMode = behavior.pointerWorldMode === 'tap-fire' ? 'tapFire' : profile.showFirePad ? 'twinStick' : 'buttons';
    this.markSelected('[data-right-mode]', 'rightMode', rightMode);
    for (const btn of this.drawer.querySelectorAll<HTMLButtonElement>('[data-right-mode]')) {
      btn.hidden = btn.dataset.rightMode === 'tapFire' && aimMode === 'facing';
    }

    // Only show Left stick behavior choices that apply to the host/game's movement mode.
    const showStickChoice = moveMode === 'leftStick' && (movementMode === 'platform' || movementMode === 'tank');
    this.stickSection.hidden = !showStickChoice;
    for (const btn of this.drawer.querySelectorAll<HTMLButtonElement>('[data-stick-mode]')) {
      const mode = btn.dataset.stickMode;
      const visible = movementMode === 'platform'
        ? mode === 'horizontal-drop' || mode === 'none'
        : movementMode === 'tank'
          ? mode === 'tank-steering' || mode === 'tank-single'
          : false;
      btn.hidden = !visible;
    }
    const activeStickValue = movementMode === 'tank' && behavior.joystickConstraint === 'none'
      ? 'tank-single'
      : behavior.joystickConstraint;
    this.markSelected('[data-stick-mode]', 'stickMode', activeStickValue);

    const activePreset = v2.hudLayout[orientation].preset ?? (profile.skillBarLayout === 'bottom' ? 'bottom-bar' : profile.skillBarLayout === 'left' || profile.skillBarLayout === 'right' ? 'side-rail' : 'thumb-cluster');
    this.markSelected('[data-hud-preset]', 'hudPreset', activePreset);

    const handedness: Handedness = profileId === 'custom' ? profile.handedness : v1.touchHandedness;
    this.markSelected('[data-handedness]', 'handedness', handedness);

    const scale = profileId === 'custom' ? profile.widgetScale : v1.touchScale;
    const opacity = profileId === 'custom' ? profile.widgetOpacity : v1.touchOpacity;
    this.scaleInput.value = String(scale);
    this.scaleValue.textContent = `${Math.round(scale * 100)}%`;
    this.opacityInput.value = String(opacity);
    this.opacityValue.textContent = `${Math.round(opacity * 100)}%`;
    this.forceTouchInput.checked = v2.hudLayout.forceTouchControls;
  }

  destroy(): void {
    this.close(false);
    for (const off of this.cleanups.splice(0)) off();
  }

  private bindEvents(): void {
    this.listen(this.toggleButton, 'click', () => {
      if (this.drawerOpen) this.close(true);
      else this.open();
    });
    this.listen(this.closeButton, 'click', () => this.close(true));
    this.listen(this.editHudButton, 'click', () => this.setEditMode(true, false));
    this.listen(this.editDoneButton, 'click', () => this.setEditMode(false, true));
    this.listen(this.resetHudButton, 'click', () => this.resetOrientationLayout());
    this.listen(this.editResetButton, 'click', () => this.resetOrientationLayout());

    this.listen(this.profileSelect, 'change', () => {
      const value = this.profileSelect.value as UiProfileId;
      this.selectProfileId(value);
      this.callbacks.focusCanvas();
    });
    this.listen(this.profileSelect, 'click', () => {
      // Selecting the current option closes the native picker without a change event.
      if (CSS.supports('selector(select:open)') && !this.profileSelect.matches(':open')) this.callbacks.focusCanvas();
    });
    this.listen(this.arenaView, 'pointerdown', event => {
      if (!this.drawerOpen || !(event.target instanceof HTMLCanvasElement)) return;
      event.preventDefault();
      event.stopPropagation();
      this.arenaView.setPointerCapture((event as PointerEvent).pointerId);
      this.close();
    }, true);

    this.listen(this.drawer, 'click', (event) => {
      const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('button') : null;
      if (!target) return;
      if (target.dataset.presetId) {
        this.selectProfileId(target.dataset.presetId as UiProfileId);
        return;
      }
      if (target.dataset.moveMode) {
        this.applyCustomEdit(base => {
          const mode = target.dataset.moveMode as MovementWidget;
          const nextPointer: PointerWorldMode = mode === 'tapMove' ? 'tap-target' : base.pointerWorldMode === 'tap-target' ? 'none' : (base.pointerWorldMode ?? 'none');
          return {
            ...base,
            movementWidget: mode,
            showMovePad: mode === 'leftStick',
            pointerWorldMode: nextPointer,
          };
        });
        return;
      }
      if (target.dataset.rightMode) {
        const rightMode = target.dataset.rightMode;
        this.applyCustomEdit(base => ({
          ...base,
          showFirePad: rightMode === 'twinStick',
          aimWidget: rightMode === 'twinStick' ? 'firePad' : 'skillDragOnly',
          pointerWorldMode: rightMode === 'tapFire' ? 'tap-fire' : base.pointerWorldMode === 'tap-fire' ? 'none' : base.pointerWorldMode,
        }));
        return;
      }
      if (target.dataset.stickMode) {
        const mode = target.dataset.stickMode;
        const constraint: JoystickConstraint = mode === 'tank-single' ? 'none' : (mode as JoystickConstraint);
        this.applyCustomEdit(base => ({
          ...base,
          movementWidget: 'leftStick',
          showMovePad: true,
          showFirePad: mode === 'tank-steering' ? true : mode === 'tank-single' ? false : base.showFirePad,
          joystickConstraint: constraint,
        }));
        return;
      }
      if (target.dataset.hudPreset) {
        const preset = target.dataset.hudPreset as HudLayoutPreset;
        this.updateOrientationLayout(current => ({ ...current, preset }));
        return;
      }
      if (target.dataset.handedness) {
        const handedness = target.dataset.handedness as Handedness;
        const { v1, v2 } = this.callbacks.getState();
        this.callbacks.onUpdate({
          v1: { ...v1, touchHandedness: handedness },
          v2: { ...v2, customProfile: { ...v2.customProfile, handedness } },
        });
      }
    });

    this.listen(this.scaleInput, 'input', () => {
      const scale = Number(this.scaleInput.value);
      if (!Number.isFinite(scale)) return;
      const { v1, v2 } = this.callbacks.getState();
      this.callbacks.onUpdate({
        v1: { ...v1, touchScale: scale },
        v2: { ...v2, customProfile: { ...v2.customProfile, widgetScale: scale } },
      });
    });

    this.listen(this.opacityInput, 'input', () => {
      const opacity = Number(this.opacityInput.value);
      if (!Number.isFinite(opacity)) return;
      const { v1, v2 } = this.callbacks.getState();
      this.callbacks.onUpdate({
        v1: { ...v1, touchOpacity: opacity },
        v2: { ...v2, customProfile: { ...v2.customProfile, widgetOpacity: opacity } },
      });
    });

    this.listen(this.forceTouchInput, 'change', () => {
      const { v2 } = this.callbacks.getState();
      this.callbacks.onUpdate({
        v2: {
          ...v2,
          hudLayout: {
            ...v2.hudLayout,
            forceTouchControls: this.forceTouchInput.checked,
          },
        },
      });
    });

    // Direct pointer dragging on HUD widgets while in Edit HUD mode.
    for (const widget of this.widgets) {
      this.listen(widget.element, 'pointerdown', (event: Event) => this.onWidgetPointerDown(widget.id, widget.element, event as PointerEvent), true);
    }
    this.listen(window, 'pointermove', (event: Event) => this.onWindowPointerMove(event as PointerEvent));
    this.listen(window, 'pointerup', (event: Event) => this.onWindowPointerUp(event as PointerEvent));
    this.listen(window, 'pointercancel', (event: Event) => this.onWindowPointerUp(event as PointerEvent));
    this.listen(window, 'resize', () => {
      if (this.drawerOpen || this.editingHud) this.sync();
    });
  }

  private renderPresets(activeId: UiProfileId, controlModes: ControlModes | undefined): void {
    const compatible = BUILTIN_PROFILE_IDS.filter(id => !controlModes || isProfileCompatibleWithRules(id, controlModes));
    const chips: string[] = compatible.map(id => {
      const label = SHORT_PRESET_LABELS[id] ?? id;
      const active = id === activeId;
      return `<button type="button" class="controls-chip${active ? ' is-selected' : ''}" data-preset-id="${id}" aria-pressed="${active}">${label}</button>`;
    });
    if (activeId === 'custom') {
      chips.push(`<button type="button" class="controls-chip is-selected" data-preset-id="custom" aria-pressed="true">Custom</button>`);
    }
    this.presetsRoot.innerHTML = chips.join('');
  }

  private markSelected(selector: string, dataKey: string, activeValue: string): void {
    for (const btn of this.drawer.querySelectorAll<HTMLButtonElement>(selector)) {
      const selected = btn.dataset[dataKey] === activeValue;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    }
  }

  private selectProfileId(profileId: UiProfileId): void {
    const { v2, bucket } = this.callbacks.getState();
    this.callbacks.onUpdate({
      v2: {
        ...v2,
        activeProfileByBucket: {
          ...v2.activeProfileByBucket,
          [bucket]: profileId,
        },
      },
    });
  }

  private applyCustomEdit(mutator: (base: UiProfile) => UiProfile): void {
    const { v1, v2, bucket, controlModes } = this.callbacks.getState();
    const currentId = resolveActiveProfileId(v2, bucket, controlModes);
    const currentProfile = currentId === 'custom'
      ? { ...v2.customProfile }
      : {
          ...getBuiltinProfile(currentId),
          id: 'custom' as const,
          joystickConstraint: resolveProfileBehavior(getBuiltinProfile(currentId), controlModes).joystickConstraint,
          pointerWorldMode: resolveProfileBehavior(getBuiltinProfile(currentId), controlModes).pointerWorldMode,
          handedness: v1.touchHandedness,
          widgetScale: v1.touchScale,
          widgetOpacity: v1.touchOpacity,
        };
    const edited = mutator(currentProfile);
    this.callbacks.onUpdate({
      v2: {
        ...v2,
        customProfile: { ...edited, id: 'custom' },
        activeProfileByBucket: {
          ...v2.activeProfileByBucket,
          [bucket]: 'custom',
        },
      },
    });
  }

  private updateOrientationLayout(mutator: (current: HudCustomConfig[HudOrientation]) => HudCustomConfig[HudOrientation]): void {
    const { v2 } = this.callbacks.getState();
    const orientation = this.currentOrientation();
    this.callbacks.onUpdate({
      v2: {
        ...v2,
        hudLayout: {
          ...v2.hudLayout,
          [orientation]: mutator(v2.hudLayout[orientation]),
        },
      },
    });
  }

  private resetOrientationLayout(): void {
    const { v2 } = this.callbacks.getState();
    const orientation = this.currentOrientation();
    this.callbacks.onUpdate({
      v2: {
        ...v2,
        hudLayout: {
          ...v2.hudLayout,
          [orientation]: defaultHudOrientationLayout(),
        },
      },
    });
  }

  private setEditMode(editing: boolean, returnFocus: boolean): void {
    this.editingHud = editing;
    this.activeDrag = undefined;
    if (editing) {
      this.drawerOpen = false;
      this.drawer.hidden = true;
      this.toggleButton.setAttribute('aria-expanded', 'false');
    }
    this.editBanner.hidden = !editing;
    this.arenaView.classList.toggle('is-editing-hud', editing);
    this.callbacks.onEditModeChange(editing);
    this.sync();
    if (!editing && returnFocus) this.callbacks.focusCanvas();
  }

  private onWidgetPointerDown(widgetId: HudWidgetId, element: HTMLElement, event: PointerEvent): void {
    if (!this.editingHud) return;
    event.preventDefault();
    event.stopPropagation();
    const { v2 } = this.callbacks.getState();
    const orientation = this.currentOrientation();
    const { width, height } = this.viewportSize();
    const startOffsetPx = offsetToPixels(v2.hudLayout[orientation].offsets[widgetId], width, height);
    this.activeDrag = {
      widgetId,
      element,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffsetPx,
    };
    element.classList.add('is-dragging-hud');
    element.setPointerCapture?.(event.pointerId);
  }

  private onWindowPointerMove(event: PointerEvent): void {
    const drag = this.activeDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    const { width, height } = this.viewportSize();
    const rawX = drag.startOffsetPx.x + (event.clientX - drag.startClientX);
    const rawY = drag.startOffsetPx.y + (event.clientY - drag.startClientY);
    const clamped = pixelsToOffset(rawX, rawY, width, height);
    const px = offsetToPixels(clamped, width, height);
    const shell = this.root.querySelector<HTMLElement>('.app-shell');
    if (shell) {
      const prefix = drag.widgetId === 'movePad' ? 'move' : drag.widgetId === 'firePad' ? 'fire' : 'skills';
      shell.style.setProperty(`--hud-${prefix}-x`, `${px.x}px`);
      shell.style.setProperty(`--hud-${prefix}-y`, `${px.y}px`);
    }
  }

  private onWindowPointerUp(event: PointerEvent): void {
    const drag = this.activeDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.element.classList.remove('is-dragging-hud');
    if (drag.element.hasPointerCapture?.(event.pointerId)) {
      drag.element.releasePointerCapture(event.pointerId);
    }
    const { width, height } = this.viewportSize();
    const rawX = drag.startOffsetPx.x + (event.clientX - drag.startClientX);
    const rawY = drag.startOffsetPx.y + (event.clientY - drag.startClientY);
    const offset = pixelsToOffset(rawX, rawY, width, height);
    this.activeDrag = undefined;
    this.updateOrientationLayout(current => ({
      ...current,
      offsets: {
        ...current.offsets,
        [drag.widgetId]: offset,
      },
    }));
  }

  private currentOrientation(): HudOrientation {
    const { width, height } = this.viewportSize();
    return detectHudOrientation(width, height);
  }

  private viewportSize(): { width: number; height: number } {
    const rect = this.arenaView.getBoundingClientRect();
    return {
      width: rect.width > 0 ? rect.width : window.innerWidth || 1280,
      height: rect.height > 0 ? rect.height : window.innerHeight || 720,
    };
  }

  private listen(target: EventTarget, type: string, handler: EventListener, capture = false): void {
    target.addEventListener(type, handler, capture);
    this.cleanups.push(() => target.removeEventListener(type, handler, capture));
  }
}

function requireEl<T extends HTMLElement = HTMLElement>(root: HTMLElement, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (!el) throw new Error(`Missing HUD customizer element: ${selector}`);
  return el;
}
