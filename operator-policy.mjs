import {validateRepo, validateWorker} from './config.mjs';
import {relativePath, taskKinds, validatePolicy, within} from './coordination.mjs';
import {namedPreset, presets} from './operator-presets.mjs';

const limits = {
  'max-active-tasks': [1, 20, presets.balanced.maxActiveTasks],
  'max-chain-depth': [0, 10, 2],
  'max-handoffs': [0, 20, 3],
  'max-task-minutes': [1, 1440, 60],
};
const fields = new Set(['path', 'kind', 'expires-at', 'allow-unassigned', 'preset', ...Object.keys(limits)]);

function scopeList(key, entries) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 30 ||
      entries.some(v => typeof v !== 'string' || !v || v.trim() !== v)) {
    throw new Error('Provide 1 to 30 values using --' + key + ' once per value');
  }
  if (key === 'kind' && entries.some(v => !taskKinds.includes(v))) {
    throw new Error('Choose --kind from ' + taskKinds.join(', '));
  }
  const items = key === 'path' ? entries.map(relativePath) : [...entries];
  if (new Set(items).size !== items.length) throw new Error('Remove duplicate --' + key + ' values');
  return items;
}

function futureUTC(value, now) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) {
    const at = Date.parse(value);
    if (at > now && new Date(at).toISOString().slice(0, 19) === value.slice(0, 19)) return value;
  }
  throw new Error('Set --expires-at to a future UTC timestamp ending in Z');
}

// Compare the effective scope. A different order or spelling alone grants nothing.
// Keep the raw file separate so unchanged fields retain their exact original values.
function summary(policy, now) {
  if (!policy) return {status:'absent'};
  const {allowed_paths, allowed_kinds, allow_unassigned, max_active_tasks,
    max_chain_depth, max_handoffs, max_task_minutes, expires_at, task_time_extensions} = policy;
  return {
    status: Date.parse(expires_at) > now ? 'configured' : 'expired',
    allowed_paths: [...new Set(allowed_paths)].sort(), allowed_kinds: [...allowed_kinds].sort(),
    allow_unassigned, max_active_tasks, max_chain_depth, max_handoffs, max_task_minutes,
    expires_at: new Date(expires_at).toISOString(), task_time_extensions: task_time_extensions?.length ?? 0,
  };
}

function explain(before, after) {
  const warnings = [];
  if (before.status === 'absent') warnings.push('Creates a local worker policy for the listed paths and kinds.');
  else {
    if (before.status === 'expired') warnings.push('Renews an expired worker policy.');
    else if (after.expires_at > before.expires_at) warnings.push('Extends the worker policy deadline.');
    if (after.allowed_paths.some(path => !before.allowed_paths.some(root => within(path, root)))) {
      warnings.push('Allows work in additional project paths.');
    }
    if (after.allowed_kinds.some(kind => !before.allowed_kinds.includes(kind))) {
      warnings.push('Allows additional kinds of work.');
    }
    if (Object.keys(limits).some(flag => {
      const key = flag.replaceAll('-', '_');
      return after[key] > before[key];
    })) warnings.push('Raises one or more worker limits.');
    if (before.max_task_minutes !== after.max_task_minutes) {
      warnings.push('Task time still runs from the first acceptance. The new limit also affects existing tasks.');
    }
  }
  if (after.allow_unassigned && !before.allow_unassigned) warnings.push('Allows acceptance of eligible unassigned tasks.');
  if (after.task_time_extensions) warnings.push('Preserves existing task deadline extensions.');
  return warnings;
}

export function proposePolicy({input, saved, values, now, preset}) {
  validateRepo(saved?.repo);
  validateWorker(saved, saved.repo, saved.login);
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid policy clock');
  if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length ||
      Object.keys(values).some(k => !fields.has(k))) throw new Error('Specify only supported policy options');
  const previous = input === undefined ? undefined : validatePolicy(input, saved.repo, saved.login);
  const next = previous ? structuredClone(input) : {
    version:1, repo:saved.repo, owner:saved.login, allow_unassigned:false,
  };

  if (!previous || Object.hasOwn(values, 'path')) next.allowed_paths = scopeList('path', values.path);
  if (!previous || Object.hasOwn(values, 'kind')) next.allowed_kinds = scopeList('kind', values.kind);
  if (Object.hasOwn(values, 'allow-unassigned')) {
    if (!['true','false'].includes(values['allow-unassigned'])) throw new Error('Use --allow-unassigned true or false');
    next.allow_unassigned = values['allow-unassigned'] === 'true';
  }

  if (Object.hasOwn(values, 'preset') && values.preset !== 'custom') {
    if (preset?.maxActiveTasks !== namedPreset(values.preset).maxActiveTasks) {
      throw new Error('The selected preset does not match the task limit');
    }
    if (Object.hasOwn(values, 'max-active-tasks')) throw new Error('Choose a named preset or --max-active-tasks');
    next.max_active_tasks = preset.maxActiveTasks;
  } else {
    if (preset !== undefined) throw new Error('Unexpected policy preset');
    if (values.preset === 'custom' && !Object.hasOwn(values, 'max-active-tasks')) {
      throw new Error('A custom preset requires --max-active-tasks');
    }
  }
  for (const [flag, [min, max, initial]] of Object.entries(limits)) {
    const key = flag.replaceAll('-', '_');
    if (!Object.hasOwn(values, flag)) {
      next[key] ??= initial;
      continue;
    }
    const raw = values[flag];
    if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      throw new Error('--' + flag + ' must be a whole number from ' + min + ' to ' + max);
    }
    next[key] = Number(raw);
  }
  if (Object.hasOwn(values, 'expires-at') || !previous || Date.parse(previous.expires_at) <= now) {
    next.expires_at = futureUTC(values['expires-at'], now);
  }
  if (next.task_time_extensions?.some(e => Date.parse(e.until) > Date.parse(next.expires_at))) {
    throw new Error('The new policy deadline would cut short an existing task extension. Choose a later --expires-at.');
  }

  const before = summary(previous, now);
  const after = summary(validatePolicy(next, saved.repo, saved.login), now);
  if (JSON.stringify(before) === JSON.stringify(after)) throw new Error('These options would not change the policy');
  return {next, before, after, warnings: explain(before, after)};
}
