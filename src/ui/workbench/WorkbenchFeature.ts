import type { Ruleset } from '../../engine/protocol';
import { hashRuleset } from '../../engine/rulesHash';
import { createArenaClassicSetup } from '../../games/registry';
import type { GameSetup } from '../../games/types';
import { shortHash } from '../../utils/hash';
import { WorkbenchDraft, type DraftCommitResult } from './draftPipeline';
import { workbenchCommandFromButton, workbenchEditFromControl } from './fields';
import { rulesInspectorHtml } from './inspector';
import { kitSelectionFromControl, selectLibraryGroup } from './kitsView';
import {
  findWorkbenchControlForPath,
  renderDiagnosticsHtml,
  renderLobbySummaryHtml,
  syncAbilitiesPanel,
  syncConditionalFields,
  syncKitsPanel,
  syncMatchPanel,
  syncMechanicsPanel,
  syncNpcsPanel,
  syncPlayerPanel,
  syncTabsAndPanels,
} from './panelSync';
import { isWorkbenchTab, type WorkbenchState, type WorkbenchTab } from './state';

export { workbenchHtml } from './view';

export type WorkbenchLaunchMode = 'solo' | 'host' | 'lab';

export type WorkbenchCallbacks = {
  readonly onLaunch: (mode: WorkbenchLaunchMode) => void | Promise<void>;
  readonly onBackToMenu: () => void;
  readonly onRulesChanged: (ruleset: Ruleset) => void;
  readonly onLog: (message: string) => void;
};

type SelectorKey =
  | 'selectedAbilityId'
  | 'selectedTriggerId'
  | 'selectedNpcId'
  | 'selectedTeamId'
  | 'selectedObjectiveId'
  | 'selectedScoreZoneId';

const SELECTOR_ATTRS: ReadonlyArray<readonly [keyof DOMStringMap, SelectorKey]> = [
  ['abilitySelect', 'selectedAbilityId'],
  ['triggerSelect', 'selectedTriggerId'],
  ['npcSelect', 'selectedNpcId'],
  ['teamSelect', 'selectedTeamId'],
  ['objectiveSelect', 'selectedObjectiveId'],
  ['scoreZoneSelect', 'selectedScoreZoneId'],
];

/**
 * Owns the Arena Classic Workbench UI, draft ruleset, validation diagnostics,
 * and kit/experiment authoring interactions. Shaped after `ReplayFeature`.
 */
export class WorkbenchFeature {
  private readonly events = new AbortController();
  private readonly draft = new WorkbenchDraft();
  private readonly view: HTMLElement;
  private readonly tabsRoot: HTMLElement;
  private readonly panelsRoot: HTMLElement;
  private readonly jsonInput: HTMLTextAreaElement;
  private readonly hashLine: HTMLElement;
  private readonly validationLine: HTMLElement;
  private readonly inspector: HTMLElement;
  private readonly diagnosticsRoot: HTMLElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly applyButton: HTMLButtonElement;
  private readonly copyButton: HTMLButtonElement;
  private readonly backButton: HTMLButtonElement;
  private refreshSequence = 0;

  constructor(root: HTMLElement, private readonly callbacks: WorkbenchCallbacks) {
    const node = <T extends Element>(selector: string): T => {
      const element = root.querySelector<T>(selector);
      if (!element) throw new Error(`Missing workbench control ${selector}`);
      return element;
    };

    this.view = node<HTMLElement>('#workbench-view');
    this.tabsRoot = node<HTMLElement>('#workbench-tabs');
    this.panelsRoot = node<HTMLElement>('#workbench-panels');
    this.jsonInput = node<HTMLTextAreaElement>('#rules-json');
    this.hashLine = node<HTMLElement>('#rules-hash-line');
    this.validationLine = node<HTMLElement>('#rules-validation-line');
    this.inspector = node<HTMLElement>('#rules-inspector');
    this.diagnosticsRoot = node<HTMLElement>('#workbench-diagnostics');
    this.resetButton = node<HTMLButtonElement>('#reset-rules');
    this.applyButton = node<HTMLButtonElement>('#apply-rules');
    this.copyButton = node<HTMLButtonElement>('#copy-rules');
    this.backButton = node<HTMLButtonElement>('#workbench-back-menu');

    const signal = { signal: this.events.signal };
    this.backButton.addEventListener('click', () => this.callbacks.onBackToMenu(), signal);
    this.resetButton.addEventListener('click', () => void this.resetRules(), signal);
    this.applyButton.addEventListener('click', () => void this.applyJson(), signal);
    this.copyButton.addEventListener('click', () => void this.copyJson(), signal);
    this.jsonInput.addEventListener('input', () => void this.handleRawJsonInput(), signal);
    this.tabsRoot.addEventListener('click', (event) => this.handleTabClick(event), signal);
    this.tabsRoot.addEventListener('keydown', (event) => this.handleTabKeydown(event), signal);
    this.diagnosticsRoot.addEventListener('click', (event) => this.handleDiagnosticClick(event), signal);
    this.view.addEventListener('input', (event) => void this.handleControlInput(event), signal);
    this.view.addEventListener('change', (event) => void this.handleControlInput(event), signal);
    this.view.addEventListener('click', (event) => void this.handleCommandClick(event), signal);

    this.jsonInput.value = this.draft.serializedDocument();
    this.syncControls(false);
    void this.refreshInspector();
  }

  ruleset(): Ruleset {
    return this.draft.ruleset();
  }

  isOpen(): boolean {
    return !this.view.hidden;
  }

  show(tab?: WorkbenchTab): void {
    if (tab) this.draft.state.selectedTab = tab;
    this.view.hidden = false;
    this.setLocked(false);
    this.syncControls();
    this.view.scrollTop = 0;
    void this.refreshInspector();
  }

  hide(): void {
    this.view.hidden = true;
  }

  selectTab(tab: WorkbenchTab): void {
    this.draft.state.selectedTab = tab;
    this.syncControls();
    this.view.scrollTop = 0;
  }

  setLocked(locked: boolean): void {
    this.jsonInput.disabled = locked;
    this.resetButton.disabled = locked;
    this.applyButton.disabled = locked;
    this.copyButton.disabled = locked;
    for (const control of this.view.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement>(
      'input, select, textarea, button',
    )) {
      if (control.id !== 'workbench-back-menu') control.disabled = locked;
    }
  }

  syncLobbySummary(summaryEl: HTMLElement | null): void {
    if (!summaryEl) return;
    summaryEl.innerHTML = renderLobbySummaryHtml(this.draft.ruleset(), this.draft.hasInvalidJson());
  }

  focusJson(): void {
    this.jsonInput.focus();
  }

  /**
   * Returns a validated Arena Classic setup for launch, or `undefined` when
   * the Advanced JSON editor holds an invalid draft.
   */
  readSetupForLaunch(): GameSetup<Ruleset> | undefined {
    const result = this.draft.readForLaunch();
    if (!result.ok) {
      this.callbacks.onLog(`rules rejected: ${result.error}`);
      return undefined;
    }
    return createArenaClassicSetup(result.ruleset);
  }

  destroy(): void {
    this.events.abort();
  }

  private async applyResult(
    result: DraftCommitResult | undefined,
    options: { syncJsonText?: boolean; okLog?: string; rejectPrefix?: string } = {},
  ): Promise<void> {
    if (!result) return;
    if (result.ok) {
      if (options.syncJsonText !== false) {
        this.jsonInput.value = this.draft.serializedDocument();
      }
      await this.refreshInspector();
      this.syncControls();
      this.callbacks.onRulesChanged(result.ruleset);
      if (options.okLog) this.callbacks.onLog(options.okLog);
      return;
    }
    this.renderDiagnostics();
    this.syncControls();
    if (options.rejectPrefix) this.callbacks.onLog(`${options.rejectPrefix}: ${result.error}`);
  }

  private async handleRawJsonInput(): Promise<void> {
    this.draft.detachKit();
    const result = this.draft.commitJson(this.jsonInput.value);
    await this.refreshInspector();
    this.syncControls();
    if (result.ok) this.callbacks.onRulesChanged(result.ruleset);
  }

  private async resetRules(): Promise<void> {
    const result = this.draft.reset();
    await this.applyResult(result, { okLog: 'rules reset to default preset' });
  }

  private async applyJson(): Promise<void> {
    const result = this.draft.commitJson(this.jsonInput.value, { applyEditor: true });
    await this.applyResult(result, {
      okLog: result.ok ? `rules applied: ${result.ruleset.name}` : undefined,
      rejectPrefix: 'rules rejected',
    });
  }

  private async copyJson(): Promise<void> {
    const result = this.draft.commitJson(this.jsonInput.value);
    if (!result.ok) {
      this.renderDiagnostics();
      this.callbacks.onLog(`rules rejected: ${result.error}`);
      return;
    }
    const json = this.draft.serializedDocument();
    this.jsonInput.value = json;
    await navigator.clipboard?.writeText(json).catch(() => undefined);
    this.callbacks.onLog('rules JSON ready to export');
  }

  private async refreshInspector(): Promise<void> {
    const refreshId = ++this.refreshSequence;
    if (this.draft.hasInvalidJson()) {
      const error = this.draft.readForLaunch();
      const message = error.ok ? 'Invalid JSON' : error.error;
      this.validationLine.textContent = `invalid · ${message}`;
      this.validationLine.classList.add('is-error');
      this.inspector.innerHTML = '<div class="inspector-empty">Invalid JSON</div>';
      this.renderDiagnostics();
      return;
    }
    const ruleset = this.draft.ruleset();
    const hash = await hashRuleset(ruleset);
    if (refreshId !== this.refreshSequence || this.draft.hasInvalidJson()) return;
    this.hashLine.textContent = `${ruleset.name} · ${shortHash(hash)}`;
    this.validationLine.textContent = `valid · ${ruleset.abilities.length} abilities · ${ruleset.objectives.length} objectives · ${ruleset.mechanics.statuses.length} statuses · ${ruleset.mechanics.triggers.length} triggers · ${ruleset.npcs.archetypes.length} NPCs`;
    this.validationLine.classList.remove('is-error');
    this.inspector.innerHTML = rulesInspectorHtml(ruleset);
    this.renderDiagnostics();
  }

  private syncControls(notify = true): void {
    this.draft.ensureSelections();
    const ruleset = this.draft.ruleset();
    const state = this.draft.state;
    const invalidDraft = this.draft.hasInvalidJson();

    syncTabsAndPanels(this.tabsRoot, this.panelsRoot, state.selectedTab);
    syncKitsPanel(this.view, ruleset, this.draft.kitSelection(), invalidDraft);
    syncMatchPanel(this.view, ruleset, state);
    syncPlayerPanel(this.view, ruleset);
    syncAbilitiesPanel(this.view, ruleset, state);
    syncMechanicsPanel(this.view, ruleset, state);
    syncNpcsPanel(this.view, ruleset, state);
    syncConditionalFields(this.view, ruleset, invalidDraft);
    this.renderDiagnostics();
    if (notify) this.callbacks.onRulesChanged(ruleset);
  }

  private renderDiagnostics(): void {
    this.diagnosticsRoot.innerHTML = renderDiagnosticsHtml(this.draft.diagnostics());
  }

  private handleTabClick(event: Event): void {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-workbench-tab]');
    const tab = button?.dataset.workbenchTab;
    if (tab && isWorkbenchTab(tab)) this.selectTab(tab);
  }

  private handleTabKeydown(event: KeyboardEvent): void {
    const tabs = Array.from(this.tabsRoot.querySelectorAll<HTMLButtonElement>('[data-workbench-tab]'));
    const current = tabs.findIndex((tab) => tab === document.activeElement);
    if (current < 0) return;

    if (event.key === 'Enter' || event.key === ' ') {
      const tab = tabs[current]?.dataset.workbenchTab;
      if (tab && isWorkbenchTab(tab)) {
        event.preventDefault();
        this.selectTab(tab);
      }
      return;
    }
    const nextIndex = nextTabIndex(event.key, current, tabs.length);
    if (nextIndex === undefined) return;
    event.preventDefault();
    const next = tabs[nextIndex];
    const tabId = next?.dataset.workbenchTab;
    if (next && tabId && isWorkbenchTab(tabId)) {
      next.focus();
      this.selectTab(tabId);
    }
  }

  private handleDiagnosticClick(event: Event): void {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('[data-diagnostic-path]');
    const path = button?.dataset.diagnosticPath;
    if (!path) return;
    const control = findWorkbenchControlForPath(this.view, path);
    if (!control) return;
    const tab = control.closest<HTMLElement>('[data-workbench-panel]')?.dataset.workbenchPanel;
    if (tab && isWorkbenchTab(tab)) this.selectTab(tab);
    requestAnimationFrame(() => control.focus());
  }

  private async handleControlInput(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement)) return;
    if (target.id === 'rules-json') return;

    if (this.handleSelectionChange(target)) return;
    if (await this.handleSpecialControl(target, event.type)) return;

    const edit = workbenchEditFromControl(target);
    if (!edit) return;
    await this.applyResult(this.draft.applyFieldEdit(edit), { rejectPrefix: 'workbench rejected' });
  }

  private handleSelectionChange(target: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): boolean {
    for (const [attr, key] of SELECTOR_ATTRS) {
      if (target.dataset[attr] === 'true') {
        (this.draft.state as WorkbenchState)[key] = target.value;
        this.syncControls();
        return true;
      }
    }
    return false;
  }

  private async handleSpecialControl(
    target: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
    eventType: string,
  ): Promise<boolean> {
    if (target.hasAttribute('data-movement-package')) {
      if (eventType === 'change') await this.applyResult(this.draft.changeMovement(target.value), { rejectPrefix: 'workbench rejected' });
      return true;
    }
    if (target.dataset.mechanicPreset && target instanceof HTMLInputElement) {
      if (eventType === 'change') {
        await this.applyResult(this.draft.toggleMechanic(target.dataset.mechanicPreset, target.checked), { rejectPrefix: 'workbench rejected' });
      }
      return true;
    }
    if (target.matches('[data-kit-slot], [data-kit-mutator], [data-kit-bouncy]')) {
      const activeKit = this.draft.kitSelection();
      if (eventType === 'change' && activeKit && !(target instanceof HTMLTextAreaElement)) {
        const selection = kitSelectionFromControl(activeKit, target);
        if (selection) await this.applyResult(this.draft.applyKit(selection), { rejectPrefix: 'workbench rejected' });
      }
      return true;
    }
    if (target.dataset.objectiveKind === 'true') {
      const kind = target.value as 'relicPush' | 'deathmatch' | 'kingZone';
      await this.applyResult(this.draft.changeObjectiveKind(kind), { rejectPrefix: 'workbench rejected' });
      return true;
    }
    return false;
  }

  private async handleCommandClick(event: Event): Promise<void> {
    const target = event.target as Element | null;
    const inspectorButton = target?.closest<HTMLButtonElement>('[data-ability-lab], [data-inspect-trigger]');
    if (inspectorButton && !inspectorButton.disabled) {
      if (inspectorButton.hasAttribute('data-ability-lab')) {
        await this.callbacks.onLaunch('lab');
      } else {
        this.draft.state.selectedTriggerId = inspectorButton.dataset.inspectTrigger ?? '';
        this.selectTab('mechanics');
      }
      return;
    }
    const kitButton = target?.closest<HTMLButtonElement>(
      'button[data-kit-match], button[data-kit-customize], button[data-kit-start], button[data-library-group], button[data-experiment]',
    );
    if (kitButton && !kitButton.disabled) {
      await this.handleLibraryClick(kitButton);
      return;
    }
    const cmdButton = target?.closest<HTMLButtonElement>(
      'button[data-trigger-command], button[data-effect-command], button[data-condition-command], button[data-action-command], button[data-score-zone-command]',
    );
    if (!cmdButton || cmdButton.disabled) return;
    const command = workbenchCommandFromButton(cmdButton);
    if (!command) return;
    await this.applyResult(this.draft.applyCommand(command), { rejectPrefix: 'workbench rejected' });
  }

  private async handleLibraryClick(button: HTMLButtonElement): Promise<void> {
    if (button.dataset.libraryGroup) {
      selectLibraryGroup(this.view, button.dataset.libraryGroup);
      return;
    }
    if (button.dataset.experiment) {
      const id = button.dataset.experiment;
      await this.applyResult(this.draft.applyExperimentId(id), {
        okLog: `rules example applied: ${id}`,
        rejectPrefix: 'rules example rejected',
      });
      return;
    }
    if (button.dataset.kitMatch) {
      await this.applyResult(this.draft.applyMatchKit(button.dataset.kitMatch), { rejectPrefix: 'workbench rejected' });
    }
    if (button.dataset.kitCustomize) {
      this.customizeKit(button.dataset.kitCustomize, button.dataset.kitAbilitySlot);
    }
    if (button.dataset.kitStart === 'solo' || button.dataset.kitStart === 'host') {
      await this.callbacks.onLaunch(button.dataset.kitStart);
    }
  }

  private customizeKit(tab: string, abilitySlot: string | undefined): void {
    if (!isWorkbenchTab(tab)) return;
    const slot = Number(abilitySlot);
    if (Number.isInteger(slot) && slot >= 0 && slot < 4) {
      this.draft.state.selectedAbilityId = this.draft.ruleset().loadout.abilityIds[slot];
    }
    this.selectTab(tab);
  }
}

function nextTabIndex(key: string, current: number, length: number): number | undefined {
  if (key === 'ArrowRight') return (current + 1) % length;
  if (key === 'ArrowLeft') return (current - 1 + length) % length;
  if (key === 'Home') return 0;
  if (key === 'End') return length - 1;
  return undefined;
}
