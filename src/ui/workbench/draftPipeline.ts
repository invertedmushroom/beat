import { createDefaultRuleset, defaultObjectiveForKind } from '../../engine/defaultRules';
import type { Ruleset } from '../../engine/protocol';
import { rulesetFingerprint } from '../../engine/rulesHash';
import { validateRuleset } from '../../engine/rulesValidation';
import { applyExperiment, isExperimentAddonId, isMechanicPresetId, toggleMechanicPreset } from './experiments';
import {
  applyWorkbenchCommand,
  applyWorkbenchFieldEdit,
  diagnosticsFromError,
  workbenchCommandPath,
  workbenchFieldPath,
  type WorkbenchCommand,
  type WorkbenchDiagnostic,
  type WorkbenchFieldEdit,
} from './fields';
import { parseWorkbenchDocumentJson, stringifyRulesDocument } from './jsonSync';
import {
  MATCH_KITS,
  MOVEMENT_CHASSIS,
  compileKit,
  createExperimentSelection,
  createKitSelection,
  withExperimentSelection,
  withMovementPackage,
  type KitSelection,
} from './kits';
import {
  createWorkbenchState,
  ensureWorkbenchSelections,
  updateWorkbenchDraft,
  type WorkbenchEditorState,
  type WorkbenchState,
} from './state';

export type DraftCommitResult =
  | { readonly ok: true; readonly ruleset: Ruleset }
  | { readonly ok: false; readonly error: string };

export type KitDraft = {
  readonly selection: KitSelection;
  readonly fingerprint: string;
};

/**
 * Single authoritative owner of the Arena Classic rules draft, kit attachment,
 * and validation diagnostics. Keeps the last valid Ruleset intact while
 * tracking invalid JSON edits separately so launches never silently ignore
 * an unfinished draft.
 */
export class WorkbenchDraft {
  private accepted: Ruleset;
  state: WorkbenchState;
  private kit?: KitDraft;
  private diagnosticsList: WorkbenchDiagnostic[] = [];
  private invalidJsonError?: string;

  constructor(initial: Ruleset = createDefaultRuleset()) {
    this.accepted = validateRuleset(initial);
    this.state = createWorkbenchState(this.accepted);
    this.kit = {
      selection: createExperimentSelection('combo-preset'),
      fingerprint: rulesetFingerprint(this.accepted),
    };
  }

  ruleset(): Ruleset {
    return this.accepted;
  }

  diagnostics(): readonly WorkbenchDiagnostic[] {
    return this.diagnosticsList;
  }

  kitSelection(): KitSelection | undefined {
    if (this.kit && this.kit.fingerprint !== rulesetFingerprint(this.accepted)) {
      this.kit = undefined;
    }
    return this.kit?.selection;
  }

  hasInvalidJson(): boolean {
    return this.invalidJsonError !== undefined;
  }

  detachKit(): void {
    this.kit = undefined;
  }

  serializedDocument(): string {
    return stringifyRulesDocument(this.accepted);
  }

  /** Unified commit pipeline for structured edits, kits, resets, and experiments. */
  commitRules(
    nextRuleset: Ruleset,
    options: { path?: string; editor?: WorkbenchEditorState; preserveKit?: boolean } = {},
  ): DraftCommitResult {
    try {
      const validated = validateRuleset(nextRuleset);
      this.accepted = validated;
      if (options.editor) {
        this.state = createWorkbenchState(validated, options.editor);
      } else {
        updateWorkbenchDraft(this.state, validated);
      }
      if (!options.preserveKit && this.kit && this.kit.fingerprint !== rulesetFingerprint(validated)) {
        this.kit = undefined;
      }
      this.diagnosticsList = [];
      this.invalidJsonError = undefined;
      return { ok: true, ruleset: validated };
    } catch (error) {
      const message = readError(error);
      this.diagnosticsList = diagnosticsFromError(error).map((diagnostic) => ({
        ...diagnostic,
        path: shouldPreferEditPath(diagnostic.path) ? (options.path ?? diagnostic.path) : diagnostic.path,
      }));
      return { ok: false, error: message };
    }
  }

  /** Parse and validate raw JSON from the Advanced JSON editor. */
  commitJson(rawJson: string, options: { applyEditor?: boolean } = {}): DraftCommitResult {
    try {
      const parsed = parseWorkbenchDocumentJson(rawJson);
      return this.commitRules(parsed.ruleset, {
        editor: options.applyEditor ? parsed.editor : undefined,
      });
    } catch (error) {
      const message = readError(error);
      this.invalidJsonError = message;
      this.diagnosticsList = diagnosticsFromError(error);
      return { ok: false, error: message };
    }
  }

  /** Returns the accepted Ruleset for launch, or fails if the JSON editor holds an invalid draft. */
  readForLaunch(): DraftCommitResult {
    if (this.invalidJsonError !== undefined) {
      return { ok: false, error: this.invalidJsonError };
    }
    return { ok: true, ruleset: this.accepted };
  }

  reset(): DraftCommitResult {
    const fresh = createDefaultRuleset();
    this.kit = {
      selection: createExperimentSelection('combo-preset'),
      fingerprint: rulesetFingerprint(fresh),
    };
    return this.commitRules(fresh, { preserveKit: true });
  }

  applyKit(selection: KitSelection): DraftCommitResult {
    const compiled = compileKit(selection);
    this.kit = { selection, fingerprint: rulesetFingerprint(compiled) };
    return this.commitRules(compiled, { preserveKit: true });
  }

  applyMatchKit(matchId: string): DraftCommitResult | undefined {
    const match = MATCH_KITS.find((entry) => entry.id === matchId);
    if (!match) return undefined;
    return this.applyKit(createKitSelection(match.id));
  }

  applyExperimentId(experimentId: string): DraftCommitResult {
    const selection = withExperimentSelection(this.kitSelection(), experimentId);
    if (selection) {
      return this.applyKit(selection);
    }
    try {
      const next = applyExperiment(this.accepted, experimentId);
      return this.commitRules(next);
    } catch (error) {
      const message = readError(error);
      this.diagnosticsList = diagnosticsFromError(error);
      return { ok: false, error: message };
    }
  }

  toggleMechanic(presetId: string, enabled: boolean): DraftCommitResult | undefined {
    if (this.hasInvalidJson() || !isMechanicPresetId(presetId)) return undefined;
    const activeKit = this.kitSelection();
    if (activeKit) {
      const nextSelection = structuredClone(activeKit);
      if (presetId === 'combos') {
        nextSelection.combos = enabled;
      } else if (isExperimentAddonId(presetId)) {
        const addons = (nextSelection.addons ?? []).filter((id) => id !== presetId);
        if (enabled) addons.push(presetId);
        nextSelection.addons = addons;
      }
      return this.applyKit(nextSelection);
    }
    return this.commitRules(toggleMechanicPreset(this.accepted, presetId, enabled), { path: 'mechanics' });
  }

  changeMovement(chassisId: string): DraftCommitResult | undefined {
    if (this.hasInvalidJson()) return undefined;
    const chassis = MOVEMENT_CHASSIS.find((entry) => entry.id === chassisId);
    if (!chassis) return undefined;
    const activeKit = this.kitSelection();
    if (activeKit) {
      return this.applyKit({ ...structuredClone(activeKit), chassis: chassis.id });
    }
    return this.commitRules(withMovementPackage(this.accepted, chassis.id), { path: 'player' });
  }

  changeObjectiveKind(nextKind: 'relicPush' | 'deathmatch' | 'kingZone'): DraftCommitResult | undefined {
    const current = this.accepted.objectives[0];
    if (!current || current.kind === nextKind) return undefined;
    const next = structuredClone(this.accepted);
    next.objectives = [defaultObjectiveForKind(nextKind, current.id, next)];
    this.state.selectedObjectiveId = next.objectives[0].id;
    this.state.selectedScoreZoneId = '';
    return this.commitRules(next, { path: 'objectives' });
  }

  applyFieldEdit(edit: WorkbenchFieldEdit): DraftCommitResult | undefined {
    const next = structuredClone(this.accepted);
    if (!applyWorkbenchFieldEdit(next, this.state, edit)) return undefined;
    // Skip no-op change/blur events after an accepted input so focus isn't disrupted.
    if (rulesetFingerprint(next) === rulesetFingerprint(this.accepted)) return undefined;
    return this.commitRules(next, { path: workbenchFieldPath(edit, this.state) });
  }

  applyCommand(command: WorkbenchCommand): DraftCommitResult | undefined {
    const next = structuredClone(this.accepted);
    if (!applyWorkbenchCommand(next, this.state, command)) return undefined;
    return this.commitRules(next, { path: workbenchCommandPath(command, this.state) });
  }

  ensureSelections(): void {
    ensureWorkbenchSelections(this.state, this.accepted);
  }
}

function shouldPreferEditPath(diagnosticPath: string): boolean {
  return (
    diagnosticPath === '$' ||
    diagnosticPath.startsWith('ability.effect') ||
    diagnosticPath.startsWith('mechanics.trigger') ||
    diagnosticPath.startsWith('objective.')
  );
}

function readError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
