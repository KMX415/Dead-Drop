// Presets are inputs to three separate choices. Loading one must never issue
// an authorization, replenish an existing budget or change another control.
export const presets = Object.freeze({
  conservative: Object.freeze({activeSeconds:60, idleSeconds:300, maxActiveTasks:1, maxTurns:20}),
  balanced: Object.freeze({activeSeconds:15, idleSeconds:300, maxActiveTasks:2, maxTurns:20}),
  active: Object.freeze({activeSeconds:10, idleSeconds:120, maxActiveTasks:4, maxTurns:100}),
});

export function namedPreset(name) {
  if (name === 'custom') return undefined;
  if (typeof name !== 'string' || !Object.hasOwn(presets,name)) {
    throw new Error('Choose conservative, balanced, active or custom for --preset.');
  }
  return presets[name];
}

export function formatPresets() {
  return [
    'Preset         Active check    Idle check    Active tasks    Wake turns',
    ...Object.entries(presets).map(([key,p]) =>
      key.padEnd(15) + (p.activeSeconds+'s').padEnd(16) + (p.idleSeconds+'s').padEnd(14) +
      String(p.maxActiveTasks).padEnd(16) + p.maxTurns),
    'custom         10–300s         up to 3600s   1–20            1–1000',
    '',
    'Choose each control separately. Changing the listener never grants permission.',
    '  Polling       node settings.mjs plan listener --preset balanced',
    '  Task limit    node settings.mjs plan policy --preset balanced  (existing policy)',
    '  New wake      node wake.mjs configure --provider codex --peer WORKER_ID --hours 4 --preset balanced',
    'Use node settings.mjs --help for custom values and new policies.',
  ].join('\n');
}
