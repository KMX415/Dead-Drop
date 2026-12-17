import {createHash} from 'node:crypto';
import {join, resolve} from 'node:path';
import {validateRepo, validateWorker} from './config.mjs';
import {localRecord, saveNew, withWorkerLock} from './worker-state.mjs';
import {writeJSON} from './listener-state.mjs';
import {listenerOptions} from './listener-core.mjs';
import {namedPreset} from './operator-presets.mjs';
import {proposePolicy} from './operator-policy.mjs';

const files = {listener:'listener.json', policy:'autonomy.json'};

function seconds(value, key) {
  if (!/^[1-9]\d*$/.test(value)) throw new Error('Specify --'+key+' in whole seconds.');
  return Number(value);
}

function proposeListener(input, values, preset) {
  const before = listenerOptions(input);
  if (preset && ('active-seconds' in values || 'idle-seconds' in values)) {
    throw new Error('Choose a named preset or both custom intervals.');
  }
  const next = preset ? {preset:values.preset} : {
    preset:'custom',
    activeSeconds:seconds(values['active-seconds'],'active-seconds'),
    idleSeconds:seconds(values['idle-seconds'],'idle-seconds'),
  };
  const after = listenerOptions(next);
  const warnings = ['Existing listeners keep their intervals until you restart them. No listeners or agents will start.'];
  if (after.activeSeconds < before.activeSeconds || after.idleSeconds < before.idleSeconds) {
    warnings.push('More frequent polling can increase GitHub API use.');
  }
  return {before,after,next,warnings};
}

// Only the summary leaves this module. The digest binds unabridged local
// records, including the worker, previous scope and any extension evidence.
async function prepare(target, values, {directory,env,now}) {
  if (!Object.hasOwn(files,target)) throw new Error('Choose listener or policy.');
  if (env.DEAD_DROP_TOOLS !== undefined) throw new Error('Restricted sessions cannot change local settings.');
  const config = await localRecord(join(directory,'config.json'));
  const saved = await localRecord(join(directory,'mailbox-worker.json'));
  const repo = env.AGENT_MAILBOX_REPO || config?.repo;
  if (config || repo !== undefined || saved) validateRepo(repo);
  if (config && config.repo !== repo) throw new Error('The environment and saved mailbox differ. Check this checkout.');
  if (saved) validateWorker(saved,repo,saved.login);
  if (target === 'policy' && !saved) throw new Error('Connect this worker before setting task permissions.');
  const file = join(directory,files[target]);
  const input = await localRecord(file);
  const preset = values.preset === undefined ? undefined : namedPreset(values.preset);
  const {before,after,next,warnings} = target === 'listener'
    ? proposeListener(input,values,preset)
    : proposePolicy({input,saved,values,now:now(),preset});
  const preview = {target, mailbox:repo ?? null, file:'runtime/'+files[target], before, after, warnings};
  const confirm = createHash('sha256').update(JSON.stringify([
    'dead-drop-settings-v1',resolve(directory),config,saved,input,next,preview,
  ])).digest('hex');
  return {file,create:input === undefined,next,preview,confirm};
}

export async function changeSettings(action, target, values, confirm, options) {
  const plan = await prepare(target,values,options);
  if (action === 'plan' && confirm === undefined) return {...plan.preview,applied:false,confirm:plan.confirm};
  if (action !== 'apply' || !confirm || plan.confirm !== confirm) {
    throw new Error('Use plan first. Confirm the current settings with the exact --confirm digest.');
  }
  return withWorkerLock(options.directory,async()=>{
    const current = await prepare(target,values,options);
    if (current.confirm !== confirm) throw new Error('Local settings changed. Review a new plan.');
    if (current.create) await saveNew(current.file,current.next);
    else await writeJSON(current.file,current.next);
    return {...current.preview,applied:true};
  });
}

const labels = {
  status:'Policy', allowed_paths:'Paths', allowed_kinds:'Work kinds', allow_unassigned:'Allow unassigned',
  max_active_tasks:'Active tasks', max_chain_depth:'Follow-up depth', max_handoffs:'Handoffs',
  max_task_minutes:'Minutes per task', expires_at:'Expires', task_time_extensions:'Task extensions',
  preset:'Preset', activeSeconds:'Active seconds', idleSeconds:'Idle seconds',
};

export function formatChange({file,mailbox,before,after,applied,confirm,warnings}) {
  const show = x => x === undefined ? 'unset' : Array.isArray(x) ? x.map(s=>JSON.stringify(s)).join(', ') : String(x);
  const lines = [applied ? 'Saved '+file : 'Preview for '+file+' (no changes saved)', 'Mailbox  '+(mailbox ?? 'not set'),''];
  for (const [key,value] of Object.entries(after)) {
    const old = show(before[key]), proposed = show(value);
    lines.push((labels[key] ?? key).padEnd(21) + (old === proposed ? proposed : old+' -> '+proposed));
  }
  lines.push('',...warnings);
  if (!applied) lines.push('','To approve, replace plan with apply, keep the same options and add','--confirm '+confirm);
  return lines.join('\n');
}
