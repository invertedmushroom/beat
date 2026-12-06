import type { Ruleset } from '../../engine/protocol';
import { abilityInspectorHtml } from './abilityView';
import { configurationSummary } from './configurationView';
import type { WorkbenchDiagnostic } from './fields';
import { escapeHtml, mechanicsFlowHtml } from './inspector';
import type { KitSelection } from './kits';
import { syncKitControls } from './kitsView';
import { syncMovementPackages } from './movementView';
import { abilityEffectsHtml, matchObjectivesHtml, mechanicsChainHtml, mechanicsPresetsHtml } from './sections';
import type { WorkbenchState, WorkbenchTab } from './state';

export function syncTabsAndPanels(tabsRoot: HTMLElement, panelsRoot: HTMLElement, selectedTab: WorkbenchTab): void {
  for (const button of tabsRoot.querySelectorAll<HTMLButtonElement>('[data-workbench-tab]')) {
    const active = button.dataset.workbenchTab === selectedTab;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  }
  for (const panel of panelsRoot.querySelectorAll<HTMLElement>('[data-workbench-panel]')) {
    panel.hidden = panel.dataset.workbenchPanel !== selectedTab;
  }
  panelsRoot.closest('.workbench-layout')?.classList.toggle('is-ability-view', selectedTab === 'abilities');
}

export function syncKitsPanel(root: HTMLElement, ruleset: Ruleset, selection: KitSelection | undefined, invalidDraft: boolean): void {
  const kits = root.querySelector<HTMLElement>('#workbench-panel-kits');
  if (kits) syncKitControls(kits, selection, ruleset);
  if (invalidDraft) {
    const status = root.querySelector<HTMLElement>('#kit-status');
    if (status) status.textContent = 'JSON draft is invalid. Showing the last valid configuration. Fix Advanced JSON before playing.';
  }
}

export function syncMatchPanel(root: HTMLElement, ruleset: Ruleset, state: WorkbenchState): void {
  setControlValue(root, '#workbench-rule-name', ruleset.name);
  setControlValue(root, '#workbench-duration', String(Math.round(ruleset.match.durationTicks / ruleset.tickRate)));
  setControlValue(root, '#workbench-score-limit', String(ruleset.match.scoreLimit));
  setControlChecked(root, '#workbench-friendly-fire', ruleset.match.friendlyFire);
  setControlValue(root, '#workbench-respawn-mode', ruleset.match.respawnMode === 'timed' ? 'Timed' : ruleset.match.respawnMode);
  const matchObjectives = root.querySelector<HTMLElement>('#workbench-match-objectives');
  if (matchObjectives) matchObjectives.innerHTML = matchObjectivesHtml(ruleset, state);
}

export function syncPlayerPanel(root: HTMLElement, ruleset: Ruleset): void {
  syncMovementPackages(root, ruleset);
  setControlValue(root, '#workbench-movement-mode', ruleset.player.movement.mode);
  setControlValue(root, '#workbench-aim-mode', ruleset.player.aim.mode);
  setControlValue(root, '#workbench-player-speed', String(ruleset.player.speed));
  setControlValue(root, '#workbench-player-damping', String(ruleset.player.damping));
  setControlValue(root, '#workbench-player-hp', String(ruleset.player.maxHp));
  setControlValue(root, '#workbench-tank-turn', String(ruleset.player.movement.turnSpeedDegrees));
  setControlValue(root, '#workbench-tank-reverse', String(ruleset.player.movement.reverseMultiplier));
  setControlValue(root, '#workbench-platform-gravity', String(ruleset.player.movement.platform.gravity));
  setControlValue(root, '#workbench-platform-jump', String(ruleset.player.movement.platform.jumpVelocity));
  setControlValue(root, '#workbench-platform-air', String(ruleset.player.movement.platform.airControl));
  setControlValue(root, '#workbench-platform-fall', String(ruleset.player.movement.platform.maxFallSpeed));
  setControlValue(root, '#workbench-platform-probe', String(ruleset.player.movement.platform.groundProbeDistance));
}

export function syncAbilitiesPanel(root: HTMLElement, ruleset: Ruleset, state: WorkbenchState): void {
  const options = ruleset.abilities.map((ability) => ({ value: ability.id, label: ability.name }));
  setSelectOptions(root, '#workbench-ability-select', options, state.selectedAbilityId);
  const ability = ruleset.abilities.find((candidate) => candidate.id === state.selectedAbilityId);
  if (ability) {
    setControlValue(root, '#workbench-ability-damage', String(ability.damage));
    setControlValue(root, '#workbench-ability-cooldown', String(ability.cooldownTicks));
    setControlValue(root, '#workbench-ability-range', String(ability.range));
    setControlValue(root, '#workbench-ability-radius', String(ability.radius));
    setControlValue(root, '#workbench-ability-targeting', ability.targeting);
    setControlValue(root, '#workbench-ability-color', ability.color);
  }
  const effects = root.querySelector<HTMLElement>('#workbench-ability-effects');
  if (effects) effects.innerHTML = abilityEffectsHtml(ruleset, state.selectedAbilityId);
  const inspector = root.querySelector<HTMLElement>('#workbench-ability-inspector');
  if (inspector) inspector.innerHTML = abilityInspectorHtml(ruleset, state.selectedAbilityId);
}

export function syncMechanicsPanel(root: HTMLElement, ruleset: Ruleset, state: WorkbenchState): void {
  const presets = root.querySelector<HTMLElement>('#workbench-mechanics-presets');
  if (presets) presets.innerHTML = mechanicsPresetsHtml(ruleset);

  const options = ruleset.mechanics.triggers.map((trigger) => ({ value: trigger.id, label: trigger.name ?? trigger.id }));
  setSelectOptions(root, '#workbench-trigger-select', options, state.selectedTriggerId);
  const trigger = ruleset.mechanics.triggers.find((candidate) => candidate.id === state.selectedTriggerId);

  const triggerFields = root.querySelector<HTMLElement>('#workbench-trigger-fields');
  if (triggerFields) {
    triggerFields.hidden = !trigger;
    for (const control of triggerFields.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')) {
      control.disabled = !trigger;
    }
  }
  const removeButton = root.querySelector<HTMLButtonElement>('#workbench-remove-trigger');
  if (removeButton) removeButton.disabled = !trigger;
  if (trigger) {
    setControlValue(root, '#workbench-trigger-name', trigger.name ?? trigger.id);
    setControlValue(root, '#workbench-trigger-event', trigger.event);
  }
  const chain = root.querySelector<HTMLElement>('#workbench-mechanics-chain');
  if (chain) chain.innerHTML = mechanicsChainHtml(ruleset, state.selectedTriggerId);
  const flow = root.querySelector<HTMLElement>('#workbench-mechanics-flow');
  if (flow) flow.innerHTML = mechanicsFlowHtml(ruleset);
}

export function syncNpcsPanel(root: HTMLElement, ruleset: Ruleset, state: WorkbenchState): void {
  const options = ruleset.npcs.archetypes.map((npc) => ({ value: npc.id, label: npc.name }));
  setSelectOptions(root, '#workbench-npc-select', options, state.selectedNpcId);
  const npc = ruleset.npcs.archetypes.find((candidate) => candidate.id === state.selectedNpcId);
  if (!npc) return;
  setControlValue(root, '#workbench-npc-behavior', npc.behavior.mode);
  setControlValue(root, '#workbench-npc-aggro', String(npc.behavior.aggroRange));
  setControlValue(root, '#workbench-npc-speed', String(npc.speedMultiplier));
  setControlChecked(
    root,
    '#workbench-npc-session',
    ruleset.npcs.sessionSpawns.some((spawn) => spawn.archetypeId === npc.id),
  );
}

export function syncConditionalFields(root: HTMLElement, ruleset: Ruleset, invalidDraft: boolean): void {
  for (const field of root.querySelectorAll<HTMLElement>('[data-visible-when]')) {
    const [fieldId, expected] = (field.dataset.visibleWhen ?? '').split(':');
    const visible = fieldId === 'movementMode' ? ruleset.player.movement.mode === expected : true;
    field.hidden = !visible;
    for (const control of field.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, select, textarea')) {
      control.disabled = !visible;
    }
  }
  for (const input of root.querySelectorAll<HTMLInputElement>('[data-movement-package], [data-mechanic-preset]')) {
    input.disabled = invalidDraft;
  }
}

export function renderDiagnosticsHtml(diagnostics: readonly WorkbenchDiagnostic[]): string {
  if (diagnostics.length === 0) {
    return '<div class="workbench-diagnostics__ok">No validation issues</div>';
  }
  return diagnostics
    .map(
      (diagnostic) => `
          <button class="workbench-diagnostic workbench-diagnostic--${diagnostic.severity}" type="button" data-diagnostic-path="${escapeHtml(diagnostic.path)}">
            <strong>${escapeHtml(diagnostic.path)}</strong>
            <span>${escapeHtml(diagnostic.message)}</span>
          </button>
        `,
    )
    .join('');
}

export function renderLobbySummaryHtml(ruleset: Ruleset, invalidDraft: boolean): string {
  const abilities = ruleset.loadout.abilityIds
    .map((id) => ruleset.abilities.find((entry) => entry.id === id)?.name)
    .join(' / ');
  return `<strong>${escapeHtml(ruleset.name)}</strong><span>${escapeHtml(configurationSummary(ruleset))}</span><small>${escapeHtml(abilities)}</small>${invalidDraft ? '<p class="draft-warning">Invalid JSON draft. This is the last valid configuration.</p>' : ''}`;
}

export function findWorkbenchControlForPath(root: HTMLElement, path: string): HTMLElement | undefined {
  const controls = Array.from(root.querySelectorAll<HTMLElement>('[data-workbench-path]'));
  return (
    controls.find((control) => control.dataset.workbenchPath === path) ??
    controls.find((control) => path.startsWith(control.dataset.workbenchPath ?? '')) ??
    controls.find((control) => (control.dataset.workbenchPath ?? '').startsWith(path))
  );
}

function setControlValue(root: ParentNode, selector: string, value: string): void {
  const control = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector);
  if (control && control.value !== value) {
    control.value = value;
  }
}

function setControlChecked(root: ParentNode, selector: string, checked: boolean): void {
  const control = root.querySelector<HTMLInputElement>(selector);
  if (control) {
    control.checked = checked;
  }
}

function setSelectOptions(root: ParentNode, selector: string, options: Array<{ value: string; label: string }>, selected: string): void {
  const select = root.querySelector<HTMLSelectElement>(selector);
  if (!select) return;
  const previous = select.value;
  select.replaceChildren(
    ...options.map((option) => {
      const element = document.createElement('option');
      element.value = option.value;
      element.textContent = option.label;
      return element;
    }),
  );
  select.value = options.some((option) => option.value === selected) ? selected : previous;
}
