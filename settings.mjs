import { listenerOptions } from './listener-core.mjs';
import { formatExecutionAlerts, formatHosts, inspectHosts } from './host-status.mjs';
import { nativeDefaults, validateNativeConfig } from './native-config.mjs';
import { resolve, sep } from 'node:path';
import { localRecord } from './worker-state.mjs';
import { changeSettings, formatChange } from './operator-changes.mjs';
import { formatPresets, presets } from './operator-presets.mjs';
import { formatTeam, inspectTeam } from './operator-team.mjs';
import { help, parseSettings } from './operator-options.mjs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { contactReader } from './contacts.mjs';
import { executionStatus } from './execution.mjs';
import { validateRepo, validateWorker } from './config.mjs';
import { validatePolicy } from './coordination.mjs';
import { normalizeAllowedTools } from './tool-access.mjs';
import { tools } from './tools.mjs';

import { workflowDefaults } from './workflow-defaults.mjs';

const runtime = new URL('./runtime/', import.meta.url);

async function localFile(dir, name) {
  return localRecord(fileURLToPath(new URL(name,dir)));
}

export async function inspectSettings(dir = runtime, env = process.env, now = Date.now()) {
  const config = env.AGENT_MAILBOX_REPO ? undefined : await localFile(dir,'config.json');
  const repo = env.AGENT_MAILBOX_REPO || config?.repo;
  if (config || repo !== undefined) validateRepo(repo);
  const worker = await localFile(dir,'mailbox-worker.json');
  if (worker) validateWorker(worker,repo,worker.login);
  const input = await localFile(dir,'autonomy.json');
  let policy = {status:'absent'};
  if (input) {
    if (!repo || !worker) throw new Error('Cannot match runtime/autonomy.json without a configured mailbox and saved worker');
    const validated = validatePolicy(input, repo, worker.login);
    const {version,repo:boundRepo,owner,task_time_extensions,...limits} = validated;
    policy = {status:Date.parse(limits.expires_at) <= now ? 'expired' : 'configured', ...limits,
      task_time_extensions:task_time_extensions?.length ?? 0};
  }
  const workflows = Object.entries(workflowDefaults).flatMap(([tool, defaults]) => {
    const schema = tools.find(t => t.name === tool).inputSchema.properties;
    return Object.entries(defaults).map(([field, defaultValue]) => ({
      tool, field, defaultValue, minimum:schema[field].minimum, maximum:schema[field].maximum,
    }));
  });
  const listener = listenerOptions(await localFile(dir,'listener.json'));
  const authorization = await localFile(dir, 'native-wake.json');
  let nativeWake = {status: 'unset', provider: null, peerCount: 0, ...nativeDefaults};
  if (authorization) {
    const {provider, peers, startsAt, expiresAt, kinds, maxTurns, timeoutSeconds, reply} =
      validateNativeConfig(authorization, worker);
    let status = 'configured';
    if (now < Date.parse(startsAt)) status = 'scheduled';
    if (now >= Date.parse(expiresAt)) status = 'expired';
    nativeWake = {status, provider, peerCount: peers.length, startsAt, expiresAt, kinds, maxTurns, timeoutSeconds, reply};
  }
  const hosts = await inspectHosts(dir,env,now);
  const book = contactReader(repo,worker?.login,fileURLToPath(dir))(worker?.agentId);
  const contacts = {status:book?'configured':'unset',active:0,expired:0,revoked:0};
  for (const c of book?.contacts ?? []) {
    contacts[c.revokedAt !== undefined ? 'revoked' : c.expiresAt <= now ? 'expired' : 'active']++;
  }
  const {status,role,reason,turns,maxTurns,round,maxRounds}=await executionStatus(fileURLToPath(dir),now);
  const execution={status,role,reason,turns,maxTurns,round,maxRounds};
  if (Number.isSafeInteger(maxTurns)) execution.remainingTurns = Math.max(0,maxTurns-turns);
  if (Number.isSafeInteger(maxRounds)) execution.remainingRounds = Math.max(0,maxRounds-round);
  return {listener,nativeWake,hosts,contacts,execution,repo:repo ?? null,repoSource:env.AGENT_MAILBOX_REPO ? 'AGENT_MAILBOX_REPO' : config ? 'runtime/config.json' : 'unset',
    tools:normalizeAllowedTools(env.DEAD_DROP_TOOLS), policy, workflows};
}

function details(report) {
  const native = report.nativeWake;
  const lines = [
    'Mailbox: ' + (report.repo ?? 'not configured') + ' (' + report.repoSource + ')',
    'Tools for this process (DEAD_DROP_TOOLS): ' + (report.tools?.join(', ') ?? 'all'),
    'Worker policy (runtime/autonomy.json, checked against saved local identity):',
    ...Object.entries(report.policy).map(([k,v]) => '  ' + k + ': ' + (Array.isArray(v) ? v.join(', ') : v)),
    'Workflow defaults (set on the named tool when starting the work):',
    ...report.workflows.map(w => '  ' + w.tool + '.' + w.field + ': ' + w.defaultValue +
      (w.minimum !== undefined && w.maximum !== undefined ? ' (' + w.minimum + ' to ' + w.maximum + ')' : '')),
    'Optional local listener (runtime/listener.json): ' + report.listener.preset +
      ', active ' + report.listener.activeSeconds + 's, idle ' + report.listener.idleSeconds + 's',
    'Check listener status: node listener.mjs status',
    'Native wake authorization (runtime/native-wake.json): ' + native.status,
    ...(native.provider ? [
      '  ' + native.provider + ', approved peers: ' + native.peerCount,
      '  window: ' + native.startsAt + ' to ' + native.expiresAt,
    ] : ['  Setup: node wake.mjs configure --provider PROVIDER --peer WORKER_ID --hours HOURS']),
    '  kinds: ' + native.kinds.join(', ') + ', automatic question replies: ' + (native.reply ? 'on' : 'off'),
    '  turn limit: ' + native.maxTurns + ', timeout: ' + native.timeoutSeconds + 's per turn',
    'Check active native wake and remaining budget: node wake.mjs status',
    'Check separate room authorizations and limits: node wake.mjs status --rooms',
    formatHosts(report.hosts),
    'Local contacts: ' + report.contacts.status + ', active ' + report.contacts.active +
      ', expired ' + report.contacts.expired + ', revoked ' + report.contacts.revoked,
    'Inspect grants: node contacts.mjs list. Invite a peer: docs/CONNECTIONS.md',
    'Scoped execution: ' + report.execution.status + (report.execution.role ? ' (' + report.execution.role + ')' : ''),
    'Inspect the current proposal: node execute.mjs status. Setup: docs/EXECUTION.md',
    'Choose settings for your use case: docs/OPERATOR-SETTINGS.md',
  ];
  return lines.join('\n');
}

function overview({repo, policy:p, listener:l, hosts, execution:e, contacts:c, tools}) {
  const channel = (name,h) => [
    name, h.provider, h.mode.replaceAll('_',' '), h.condition?.replaceAll('_',' '),
    h.provider && (h.reply ? 'replies enabled' : 'advice only'),
    h.remaining !== undefined && (h.remaining+'/'+h.maxTurns+' turns left'),
    h.expiresAt && ('expires '+h.expiresAt),
  ].filter(Boolean).join(' | ');
  const base = presets[l.preset];
  const pace = base?.activeSeconds === l.activeSeconds && base?.idleSeconds === l.idleSeconds ? l.preset : 'custom';
  const lines = [
    'Dead Drop   '+(repo ?? 'No mailbox configured')+'   (offline)',
    !repo && 'Start with docs/AGENT-START.md to connect a worker.',
    'Process tools   '+(tools?.join(', ') ?? 'all'),
    'Worker policy   '+p.status+(p.expires_at ? ' | expires '+p.expires_at : ''),
    p.status === 'configured' && '  '+p.allowed_kinds.join(', ')+' in '+p.allowed_paths.map(s=>JSON.stringify(s)).join(', '),
    p.status === 'configured' && '  '+p.max_active_tasks+' active tasks max | '+p.max_task_minutes+' min/task | '+p.max_handoffs+' handoffs | '+(p.allow_unassigned?'unassigned allowed':'assigned only'),
    p.status !== 'configured' && '  No current policy for task execution. Review scope and expiry before enabling work.',
    'Contacts   '+(c.status === 'unset' ? 'No local directory' : c.active+' active | '+c.expired+' expired | '+c.revoked+' revoked'),
    'Polling on start   '+pace+' | active '+l.activeSeconds+'s | idle '+l.idleSeconds+'s',
    channel('Inbox',hosts.inbox),
    ...hosts.rooms.map((h,i)=>channel('Room '+(i+1),h)),
    'Proposal   '+[e.role,e.status,e.reason?.replaceAll('_',' '),
      e.remainingTurns !== undefined && (e.remainingTurns+'/'+e.maxTurns+' turns left'),
      e.maxRounds && ('round '+e.round+' of '+e.maxRounds)].filter(Boolean).join(' | '),
    ...formatExecutionAlerts(hosts.alerts),
    'Local providers   '+(hosts.providers.filter(p=>p.availability==='available').map(p=>p.provider).join(', ') || 'none detected'),
    'Local detection does not verify sign-in, a running gateway or a schedule.',
  ].filter(Boolean);
  return [...lines,'','Compare limits    node settings.mjs presets',
    'All local details node settings.mjs --details',
    'Peer availability node settings.mjs team  (reads the private mailbox)',
    'Change settings   node settings.mjs --help'].join('\n');
}

export async function runSettings(argv,{directory=fileURLToPath(runtime),env=process.env,now=Date.now,store}={}) {
  const {action,target,values,confirm,json,details:verbose} = parseSettings(argv);
  const options = {directory,env,now,store};
  const render = (data,format) => json ? JSON.stringify(data,null,2) : format(data);
  switch (action) {
    case 'help': return help;
    case 'presets': return render({...presets,custom:{activeSeconds:[10,300],idleSeconds:[10,3600],maxActiveTasks:[1,20],maxTurns:[1,1000]}},formatPresets);
    case 'team': return render(await inspectTeam({...options,roomId:values.room,aliases:values.aliases}),formatTeam);
    case 'plan':
    case 'apply': return render(await changeSettings(action,target,values,confirm,options),formatChange);
    default: return render(await inspectSettings(pathToFileURL(resolve(directory)+sep),env,now()),verbose ? details : overview);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(await runSettings(process.argv.slice(2))); }
  catch (error) {
    console.error(error.code ? 'Unable to read or save settings. Inspect the local runtime files and permissions.' : error.message);
    process.exitCode = 1;
  }
}
