import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {toolkitSourceHash} from './activation.mjs';
import {validateRepo, validateWorker} from './config.mjs';
import {connectionExchange} from './connection-exchange.mjs';
import {GitHubStore, accessDiagnostic} from './github.mjs';
import {parseInvitation, connectionInvitation} from './invitations.mjs';
import {providerAvailability} from './native-provider.mjs';
import {namedPreset} from './operator-presets.mjs';
import {localRecord} from './worker-state.mjs';

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url));
const usage = 'node connect.mjs [--invite LOCATOR] [--mode solo|pair|team] [--json]\nFor a local check use npm run connect -- solo, pair or team. Use node directly with flags in PowerShell.';
const profiles = {
  solo: ['balanced', 'Give each provider its own worker checkout. Keep the same account if you own both workers.'],
  pair: ['balanced', 'Check the other operator and the file scope before approving any grants.'],
  team: ['conservative', 'Invite one worker at a time. Use rooms for separate tasks and review each grant independently.'],
};
const boundary = 'Read-only check. Drafts require separate approval before any write. Confirm provider sign-in separately. A past exchange cannot verify current listener status or permissions.';

function options(argv) {
  // npm.ps1 can consume --mode and forward only the mode name. This
  // shorthand is local only. Never infer a mailbox from a positional value.
  if (argv.length === 1 && Object.hasOwn(profiles,argv[0])) return {mode:argv[0]};
  let args;
  try {
    args = parseArgs({args:argv, tokens:true, options:{
      invite:{type:'string'}, mode:{type:'string'}, json:{type:'boolean'},
    }});
  } catch { throw new Error(usage); }
  const {values,tokens} = args;
  if (tokens.length !== Object.keys(values).length || !Object.hasOwn(profiles,values.mode ?? 'pair')) throw new Error(usage);
  return values;
}

async function activationCheck(directory, saved) {
  try {
    const receipt = await localRecord(join(directory,'activation.json'));
    if (!receipt) return 'no_receipt';
    const scope = receipt.scope;
    if (!saved || receipt.version !== 1 || receipt.selfReported !== true ||
        scope?.repo !== saved.repo || scope.login !== saved.login || scope.agentId !== saved.agentId ||
        scope.relayRoot !== dirname(directory) || !/^[a-f0-9]{64}$/.test(receipt.toolkitHash)) return 'inspect_receipt';
    return receipt.toolkitHash === await toolkitSourceHash() ? 'source_matches' : 'source_changed';
  } catch { return 'inspect_receipt'; }
}

function accessHint(error) {
  const diagnostic = accessDiagnostic(error);
  if (diagnostic) return diagnostic;
  if (error?.status === 429 || error?.retryAfterMs) return 'GitHub rate limit reached. Wait for the reset before checking again.';
  if (error?.code === 'ENOENT') return 'Install GitHub CLI and make gh available on PATH.';
  if (error?.status === 401) return 'Check the intended account with gh auth status. Sign in on this host.';
  if ([403,404].includes(error?.status)) return 'Check the account, private repository invitation and write access. Do not initialize a replacement.';
  return 'Check GitHub CLI sign-in, network access and the private mailbox with npm run doctor.';
}

// No implicit join, provider launch, message send, receipt write or new trust.
// One read supplies both the membership record and all exchange evidence.
export async function runConnect(argv, {
  directory=runtime, env=process.env, store, now=Date.now, availability=providerAvailability,
}={}) {
  if (env.DEAD_DROP_TOOLS !== undefined) throw new Error('Connection setup is unavailable in restricted tool sessions.');
  const {invite,mode='pair'} = options(argv);
  const [preset,guidance] = profiles[mode];
  const providers = {};
  for (const name of ['codex','claude','cursor','hermes']) {
    const found = await availability(name,undefined,env);
    providers[name] = name === 'hermes' ? (found === 'available' ? 'key_present' : 'missing_key') :
      (found === 'available' ? 'cli_found' : 'unavailable');
  }
  const report = {providers,suggestion:{mode,preset,...namedPreset(preset),guidance},notice:boundary,actions:[]};
  const stop = (reason,next) => ({...report,status:'blocked',reason,next});
  let repo;
  if (invite !== undefined) {
    try { ({repo}=parseInvitation(invite)); }
    catch { return stop('invalid_locator','Use the complete dd1. locator from the private invitation.'); }
  }
  let config,saved,pending;
  try {
    [config,saved,pending] = await Promise.all(['config.json','mailbox-worker.json','invite-pending.json']
      .map(name=>localRecord(join(directory,name))));
    if (config) validateRepo(config.repo);
    if (saved) {
      validateRepo(saved.repo);
      validateWorker(saved, saved.repo, saved.login);
    }
  } catch { return stop('local_record','Inspect the saved configuration and worker files. Keep them in place.'); }
  report.activation = await activationCheck(directory,saved);
  if (pending) return stop('pending_acceptance','Reconcile the pending invitation in this checkout. Retry the original accept command unchanged. Do not join again.');
  const repos = [config?.repo,saved?.repo,env.AGENT_MAILBOX_REPO].filter(Boolean);
  if (new Set(repos).size > 1) return stop('different_mailbox','Check AGENT_MAILBOX_REPO and the worker checkout. Use a separate checkout for another mailbox.');
  if (invite === undefined) {
    return {...report,status:'local_only',worker:saved ? 'saved' : 'new',next:saved ?
      'Use the original invitation with --invite to check the connection, or run npm run doctor to check your existing setup.' :
      'Have an invitation? Run node invite.mjs inspect LOCATOR before joining. Otherwise follow docs/AGENT-START.md.'};
  }

  if (repos.some(r=>r!==repo) || (store && store.repo!==repo)) {
    return stop('different_mailbox','Use the intended worker checkout. Do not overwrite another mailbox configuration.');
  }
  store ??= new GitHubStore(repo);
  let login,state;
  try { login = await store.verify(); }
  catch (error) { return stop('access',accessHint(error)); }
  if (saved) {
    try { validateWorker(saved,repo,login); }
    catch { return stop('wrong_account','Use the GitHub account that owns this worker or switch to its original checkout.'); }
  }
  try { ({state}=await store.read()); }
  catch (error) {
    if (error?.status || accessDiagnostic(error)) return stop('access',accessHint(error));
    return stop('mailbox_read','Check the mailbox and installed toolkit version with npm run doctor. Do not initialize or migrate it.');
  }
  if (![1,2].includes(state?.version) || !Array.isArray(state.messages)) {
    return stop('unsupported_storage','Check toolkit compatibility on every host before changing storage.');
  }
  report.storageVersion = state.version;
  const checkedAt = now();
  let invitation;
  try {
    ({invitation, role:report.role}=connectionInvitation(state,invite,{login,agentId:saved?.agentId,now:checkedAt}));
  } catch {
    return stop('invitation_mismatch','Verify the original invitation, GitHub account and exact worker checkout. Check the clock and ask the inviter to inspect its status.');
  }
  const sender = report.role === 'inviter';
  if (invitation.status === 'open') return {...report,...(!sender && {peerId:invitation.inviterId}),
    status:sender ? 'waiting_for_acceptance' : 'needs_acceptance',
    next:sender ? 'Wait for the recipient to accept, then repeat this check.' :
      'Run node invite.mjs inspect LOCATOR. Verify the sender and terms before approving acceptance.'};
  if (invitation.status !== 'accepted') return stop(invitation.status,'This invitation is closed. Ask the inviter for a new one if needed.');
  if (!saved || (!config && !env.AGENT_MAILBOX_REPO)) return stop('incomplete_setup','Finish setup in the original checkout before checking the exchange.');
  const peerId = sender ? invitation.acceptedBy : invitation.inviterId;
  const exchange = connectionExchange(state.messages,invitation,report.role,checkedAt);
  // Let the existing unattended CLI reject a draft copied to a different worker.
  const actions = exchange.actions.map(({tool,input})=>({tool,input:{...input,agent_id:saved.agentId}}));
  return {...report,peerId,...exchange,actions};
}

export function formatConnection(report) {
  const {status,next,providers,suggestion,activation,storageVersion,actions,notice}=report;
  const lines = ['Connection   '+status.replaceAll('_',' '), next, '',
    ...Object.entries(providers).map(([k,v])=>k.padEnd(13)+v.replaceAll('_',' '))];
  if (storageVersion) lines.push('Mailbox      version '+storageVersion+' readable locally');
  if (activation && !['source_matches','no_receipt'].includes(activation)) {
    lines.push('Check your saved activation after upgrading. See docs/ACTIVATION-NEXT-ACTIONS.md.');
  }
  if (report.role) lines.push('This worker  '+report.role);
  if (actions.length) lines.push('Use --json for the draft. Get approval before any write. See docs/CONNECTIONS.md.');
  lines.push('',suggestion.guidance,'Preview only   node settings.mjs plan listener --preset '+suggestion.preset,notice);
  return lines.join('\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') console.log(usage);
  else {
    try {
      const report = await runConnect(args);
      console.log(args.includes('--json') ? JSON.stringify(report,null,2) : formatConnection(report));
      if (['blocked','conflict'].includes(report.status)) process.exitCode=1;
    } catch (error) {
      console.error(error.message===usage ? usage : 'Cannot inspect the connection. Check local setup and any tool restrictions.');
      process.exitCode=1;
    }
  }
}
