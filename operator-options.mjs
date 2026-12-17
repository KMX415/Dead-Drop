import {parseArgs} from 'node:util';

export const help = `Dead Drop operator settings

node settings.mjs [--details | --json]           Inspect local limits and permissions offline
node settings.mjs presets                       Compare independent preset values
node settings.mjs team [--room UUID] [--aliases]  Read team profiles and current workload from GitHub

Preview a local change
  node settings.mjs plan listener --preset balanced
  node settings.mjs plan listener --preset custom --active-seconds 20 --idle-seconds 180
  node settings.mjs plan policy --kind review --path docs --expires-at YYYY-MM-DDTHH:MM:SSZ
  node settings.mjs plan policy --max-active-tasks 3

Save one reviewed change
  Replace plan with apply, repeat the options and append --confirm FULL_DIGEST.

Presets   conservative, balanced, active, custom
Policy    --path and --kind repeat. Supplying either replaces its whole list.
          --kind implementation|review|research|documentation|testing
          --expires-at UTC_TIMESTAMP  --allow-unassigned true|false
          --preset NAME or --max-active-tasks 1..20
          --max-handoffs 0..20  --max-task-minutes 1..1440  --max-chain-depth 0..10
          A new policy needs a path, a kind and a future deadline.
          Changes require the operator's explicit approval.

Use --json for machine-readable output. No command here starts a model or a listener.
See docs/OPERATOR-SETTINGS.md for wake budgets and proposal setup.`;

const text = {type:'string'};
const flag = {type:'boolean'};
const repeated = {type:'string',multiple:true};
const policy = {path:repeated, kind:repeated, 'expires-at':text, 'allow-unassigned':text,
  'max-active-tasks':text, 'max-handoffs':text,'max-task-minutes':text, 'max-chain-depth':text};
const usage = 'Check the command and options with node settings.mjs --help.';

export function parseSettings(argv) {
  if (argv.length === 1 && argv[0] === '--help') return {action:'help'};
  const args = [...argv];
  const action = args.length && !args[0].startsWith('-') ? args.shift() : 'inspect';
  const options = {json:flag};
  let target;
  if (action === 'inspect') options.details = flag;
  else if (action === 'team') Object.assign(options,{room:text,aliases:flag});
  else if (action === 'plan' || action === 'apply') {
    target = args.shift();
    if (target !== 'listener' && target !== 'policy') throw new Error('Choose listener or policy. '+usage);
    options.preset = text;
    if (action === 'apply') options.confirm = text;
    Object.assign(options,target === 'listener' ? {'active-seconds':text,'idle-seconds':text} : policy);
  } else if (action !== 'presets') throw new Error(usage);
  let parsed;
  try { parsed = parseArgs({args,options,tokens:true}); }
  catch { throw new Error(usage); }
  const seen = new Set();
  for (const token of parsed.tokens) {
    if (token.kind !== 'option' || !Object.hasOwn(options,token.name)) throw new Error(usage);
    if (seen.has(token.name) && !options[token.name].multiple) throw new Error('Specify --'+token.name+' only once.');
    seen.add(token.name);
  }
  const {json,details,confirm,...values} = parsed.values;
  if (action === 'apply' && !/^[a-f0-9]{64}$/.test(confirm ?? '')) throw new Error('Supply the full --confirm digest from plan.');
  return {action,target,json,details,confirm,values};
}
