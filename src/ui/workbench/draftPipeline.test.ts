import { describe, expect, it } from 'vitest';
import { WorkbenchDraft } from './draftPipeline';

describe('WorkbenchDraft unified commit pipeline', () => {
  it('commits structured edits, kits, movement packages, and resets through one pipeline', () => {
    const draft = new WorkbenchDraft();
    expect(draft.hasInvalidJson()).toBe(false);
    expect(draft.kitSelection()).toBeDefined();

    const kitResult = draft.applyMatchKit('relic');
    expect(kitResult?.ok).toBe(true);
    expect(draft.kitSelection()?.match).toBe('relic');
    expect(draft.ruleset().objectives[0]?.kind).toBe('relicPush');

    const moveResult = draft.changeMovement('platform');
    expect(moveResult?.ok).toBe(true);
    expect(draft.ruleset().player.movement.mode).toBe('platform');
    expect(draft.kitSelection()?.chassis).toBe('platform');

    const editResult = draft.applyFieldEdit({ kind: 'rules', fieldId: 'name', value: 'Custom Arena' });
    expect(editResult?.ok).toBe(true);
    expect(draft.ruleset().name).toBe('Custom Arena');
    // Editing outside kit controls detaches the kit recipe.
    expect(draft.kitSelection()).toBeUndefined();

    // No-op re-edit returns undefined so focus is not disrupted.
    expect(draft.applyFieldEdit({ kind: 'rules', fieldId: 'name', value: 'Custom Arena' })).toBeUndefined();

    const resetResult = draft.reset();
    expect(resetResult.ok).toBe(true);
    expect(draft.kitSelection()).toBeDefined();
    expect(draft.diagnostics()).toEqual([]);
  });

  it('keeps the last accepted ruleset intact while blocking launch on an invalid JSON draft', () => {
    const draft = new WorkbenchDraft();
    const initialName = draft.ruleset().name;

    draft.detachKit();
    const bad = draft.commitJson('{"unfinished":');
    expect(bad.ok).toBe(false);
    expect(draft.hasInvalidJson()).toBe(true);
    expect(draft.ruleset().name).toBe(initialName);
    expect(draft.diagnostics().length).toBeGreaterThan(0);

    // Launch is blocked while the JSON editor holds an invalid draft.
    const launchBlocked = draft.readForLaunch();
    expect(launchBlocked.ok).toBe(false);

    // Movement and mechanic toggles are suppressed while JSON is invalid.
    expect(draft.changeMovement('tank')).toBeUndefined();
    expect(draft.toggleMechanic('combos', true)).toBeUndefined();

    // Repairing JSON clears invalid state and unblocks launch.
    const repaired = draft.commitJson(draft.serializedDocument());
    expect(repaired.ok).toBe(true);
    expect(draft.hasInvalidJson()).toBe(false);
    expect(draft.readForLaunch().ok).toBe(true);
  });

  it('attaches preferred edit paths to diagnostics when a structured edit fails validation', () => {
    const draft = new WorkbenchDraft();
    const rejected = draft.applyFieldEdit({ kind: 'rules', fieldId: 'playerSpeed', value: '-999' });
    expect(rejected?.ok).toBe(false);
    expect(draft.diagnostics().length).toBeGreaterThan(0);
    // Accepted ruleset remains valid after a rejected edit.
    expect(draft.ruleset().player.speed).toBeGreaterThan(0);
    expect(draft.readForLaunch().ok).toBe(true);
  });
});
