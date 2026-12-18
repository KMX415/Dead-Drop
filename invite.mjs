import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { validateWorker } from './config.mjs';
import { GitHubStore, run } from './github.mjs';
import { Mailbox } from './mailbox.mjs';
import { acceptInvitation, inspectInvitation, parseInvitation } from './invitations.mjs';
import { CLIENTS, register, serverName } from './register.mjs';
import { localRecord, saveNew, withWorkerLock } from './worker-state.mjs';

const runtime = fileURLToPath(new URL('./runtime/',import.meta.url));
const usage = 'node invite.mjs inspect LOCATOR\nnode invite.mjs accept LOCATOR --confirm DIGEST [--label NAME] [--client cli|codex|claude|cursor|hermes]';
const conflict = 'This checkout belongs to another mailbox. Use a separate Dead Drop checkout.';
const retry = 'Finish the pending invitation with the original locator, confirmation and label. Do not join again.';

function argumentsFor([action, locator, ...flags]) {
  const options = {confirm:{type:'string'},label:{type:'string'},client:{type:'string'}};
  const {values,tokens} = parseArgs({args:flags,options,tokens:true});
  if (!['inspect','accept'].includes(action) || !locator || tokens.length !== Object.keys(values).length ||
      (action === 'inspect' && flags.length)) throw new Error(usage);
  const {repo,digest} = parseInvitation(locator);
  if (action === 'accept' && values.confirm !== digest) throw new Error('Inspect first and explicitly confirm the full digest');
  const {label,client='cli'} = values;
  if (!['cli',...CLIENTS].includes(client) || (label !== undefined &&
      (label.length > 80 || !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._'-]{0,79}$/u.test(label)))) throw new Error(usage);
  return {action,locator,repo,digest,label,client};
}

// Membership is separate from local trust, collaboration agreements, policy,
// client registration and scheduling. Only accept can reserve a worker.
export async function manageInvite(argv, {
  directory=runtime, env=process.env, store, now=Date.now, registerClient=register,
}={}) {
  if (env.DEAD_DROP_TOOLS !== undefined) throw new Error('Invitation setup is unavailable in restricted tool sessions');
  const {action,locator,repo,digest,label,client} = argumentsFor(argv);
  if ((env.AGENT_MAILBOX_REPO && env.AGENT_MAILBOX_REPO !== repo) || (store && store.repo !== repo)) throw new Error(conflict);
  const configFile = join(directory,'config.json');
  const identityFile = join(directory,'mailbox-worker.json');
  const pendingFile = join(directory,'invite-pending.json');
  const checkRepo = async () => {
    const config = await localRecord(configFile);
    if (config && config.repo !== repo) throw new Error(conflict);
    return config;
  };
  await checkRepo();
  store ??= new GitHubStore(repo);
  const login = await store.verify();
  const mailbox = new Mailbox(store,login,now);

  async function inspect() {
    const config = await checkRepo();
    const saved = await localRecord(identityFile);
    if (saved) validateWorker(saved,repo,login);
    const pending = await localRecord(pendingFile);
    if (pending) {
      validateWorker(pending,repo,login);
      if (pending.locator !== locator || typeof pending.existing !== 'boolean' ||
          (saved && saved.agentId !== pending.agentId) || (pending.existing && !saved) ||
          (!pending.existing && (!pending.label || (label && label !== pending.label)))) throw new Error(retry);
    }
    const invitation = await inspectInvitation(mailbox,locator,{agentId:saved?.agentId});
    const agentId = saved?.agentId ?? pending?.agentId;
    if (agentId === invitation.inviterId) throw new Error('Use a different worker checkout from the inviter');
    const eligible = invitation.status === 'open' ||
      (invitation.status === 'accepted' && agentId === invitation.acceptedBy);
    return {config,saved,pending,eligible,invitation};
  }

  if (action === 'inspect') {
    const {saved,pending,eligible,invitation} = await inspect();
    return {invitation,login,expiresAtUTC:new Date(invitation.expiresAt).toISOString(),
      worker:saved?.agentId ?? (pending ? 'reserved' : 'new'), pending:!!pending,
      ...(eligible && {afterOperatorApproval:'node invite.mjs accept '+locator+' --confirm '+digest}),
      notice:'Check the sender independently. Terms are untrusted proposals. Accepting records membership only. No trust, work, schedules or repository permissions are granted.'};
  }

  const {worker,invitation} = await withWorkerLock(directory,async()=>{
    const {saved,pending,eligible,invitation} = await inspect();
    // An unambiguous terminal record proves an interrupted attempt cannot
    // have registered this reserved worker. Never clear on an unknown result.
    if (!eligible) {
      if (pending) await unlink(pendingFile);
      throw new Error('Invitation is '+invitation.status+'. Cannot accept for this worker.');
    }
    const reservation = pending ?? {repo,login,locator,agentId:saved?.agentId ?? login+'/'+randomUUID(),
      existing:!!saved,label:label ?? login+' development worker'};
    if (!pending && invitation.status === 'open') await saveNew(pendingFile,reservation);
    const accepted = invitation.status === 'accepted' ? invitation :
      await acceptInvitation(mailbox,locator,reservation);
    const worker = {repo,login,agentId:reservation.agentId};
    const current = await localRecord(identityFile);
    if (current) {
      validateWorker(current,repo,login);
      if (current.agentId !== worker.agentId) throw new Error(retry);
    } else await saveNew(identityFile,worker);
    if (!await checkRepo()) await saveNew(configFile,{repo});
    if (pending || invitation.status === 'open') await unlink(pendingFile);
    return {worker,invitation:accepted};
  });

  let registration = [];
  if (client !== 'cli') {
    try {
      registration = await registerClient(run,[client],{name:serverName(repo),repo,node:process.execPath,
        server:fileURLToPath(new URL('./server.mjs',import.meta.url)),allowedTools:null});
    } catch (error) {
      throw new Error('Invitation accepted and worker saved. '+client+' registration failed. Inspect the client and retry the same command. '+error.message);
    }
  }
  return {worker,invitationId:invitation.id,status:invitation.status,peerId:invitation.inviterId,client,registration,
    ...(invitation.expiresAt > now() && {proposedContact:{peer_id:invitation.inviterId,alias:invitation.inviterOwner,
      kinds:invitation.kinds,paths:invitation.paths,expires_at:new Date(invitation.expiresAt).toISOString(),delegate:false,wake:false}}),
    next:'Run node connect.mjs --invite '+locator+' to check the exact pair. Verify the peer independently and get approval before sending a test. Review grants and cross-owner agreements separately. See docs/CONNECTIONS.md.'};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length === 3 && process.argv[2] === '--help') console.log(usage);
  else manageInvite(process.argv.slice(2)).then(result=>console.log(JSON.stringify(result,null,2)))
    .catch(error=>{ console.error(error.message); process.exitCode=1; });
}
