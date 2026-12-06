import { parseUiPreferences, type UiPreferences } from './preferences';

export function settingsHtml(): string {
  return `<details id="settings"><summary>Settings</summary>
    <div class="settings-grid">
      <label class="field"><span>Game volume</span><input id="pref-sound-volume" data-pref-field="soundVolume" type="range" min="0" max="1" step="0.05" /></label>
      <label class="field field--inline"><input id="pref-sound-muted" data-pref-field="soundMuted" type="checkbox" /><span>Mute game audio</span></label>
      <label class="field"><span>HUD scale</span><input id="pref-hud-scale" data-pref-field="hudScale" type="number" min="0.75" max="1.35" step="0.05" /></label>
      <label class="field"><span>HUD density</span><select id="pref-hud-density" data-pref-field="hudDensity"><option value="detailed">Detailed</option><option value="compact">Compact</option></select></label>
      <label class="field"><span>Skill bar</span><select id="pref-skill-position" data-pref-field="skillBarPosition"><option value="bottom">Bottom</option><option value="left">Left</option><option value="right">Right</option></select></label>
      <label class="field"><span>Touch layout</span><select id="pref-touch-handedness" data-pref-field="touchHandedness"><option value="right">Right handed</option><option value="left">Left handed</option></select></label>
      <label class="field"><span>Touch scale</span><input id="pref-touch-scale" data-pref-field="touchScale" type="number" min="0.75" max="1.35" step="0.05" /></label>
      <label class="field"><span>Touch opacity</span><input id="pref-touch-opacity" data-pref-field="touchOpacity" type="number" min="0.25" max="1" step="0.05" /></label>
      <label class="field field--inline"><input id="pref-trace-open" data-pref-field="traceDefaultOpen" type="checkbox" /><span>Open trace by default</span></label>
      <label class="field field--inline"><input id="pref-relay-only" data-pref-field="relayOnly" type="checkbox" /><span>Hide IP via TURN relay (higher ping)</span></label>
    </div>
  </details>`;
}

export function bindSettings(root: HTMLElement, initial: UiPreferences, onChange: (value: UiPreferences) => void): void {
  let preferences = initial;
  for (const control of root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-pref-field]')) {
    const field = control.dataset.prefField as keyof UiPreferences;
    const value = preferences[field];
    if (control instanceof HTMLInputElement && control.type === 'checkbox') control.checked = Boolean(value);
    else control.value = String(value);

    control.addEventListener('input', () => {
      if (!control.checkValidity() || control.value === '') return;
      const next = control instanceof HTMLInputElement ? readPreferenceInput(control) : control.value;
      preferences = parseUiPreferences({ ...preferences, [field]: next });
      onChange(preferences);
    });
  }
}

function readPreferenceInput(control: HTMLInputElement): number | boolean {
  return control.type === 'checkbox' ? control.checked : control.valueAsNumber;
}
