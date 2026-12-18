import { validateWorker } from './config.mjs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { localRecord, saveNew, withWorkerLock } from './worker-state.mjs';
import { contactReader } from './contacts.mjs';
import { fileURLToPath } from 'node:url';
import { GitHubStore } from './github.mjs';
import { Mailbox } from './mailbox.mjs';
import { call, tools } from './tools.mjs';
import { normalizeAllowedTools, assertToolAllowed } from './tool-access.mjs';
import { policyReader } from './coordination.mjs';
import { createHash } from 'node:crypto';
import { runDurable, replayOutbox, supportsDurable } from './outbox.mjs';

export const workerPath=fileURLToPath(new URL('./runtime/mailbox-worker.json',import.meta.url));
const connectionTools = new Set(['create_invitation','list_invitations','revoke_invitation','list_contacts','recommend_agents']);

// A stdio server can outlive a GitHub account change. Keep discovery lazy
// and check the active account on every invitation, directory and route call.
export function mailboxSession(store, identityPath=workerPath) {
  let target;
  return async (name,args)=>{
    if (!target || connectionTools.has(name) || name === 'route_task') {
      const login = await store.verify();
      if (target && target.login !== login) throw new Error('GitHub account changed. Restart the MCP connection with the intended account.');
      target ??= new Mailbox(store,login,Date.now,policyReader(store.repo,login),
        undefined,contactReader(store.repo,login,dirname(identityPath)));
    }
    if (connectionTools.has(name)) {
      const saved = await worker(store,target.login,{unattended:true,identityPath});
      if (args?.agent_id !== saved.agentId) throw new Error('Use the saved worker for invitations and contacts');
    }
    return target;
  };
}
export async function worker(store,login,{unattended=false,allowedTools=null,identityPath=workerPath}={}) {
  const saved=await localRecord(identityPath);
  if(saved) {
    validateWorker(saved,store.repo,login);
    return saved;
  }
  if(unattended || allowedTools!==null)throw new Error('Unattended or restricted CLI requires an existing saved worker identity; run authorized setup first');
  const directory=dirname(identityPath);
  return withWorkerLock(directory,async()=>{
    const current=await localRecord(identityPath);
    if(current){validateWorker(current,store.repo,login);return current;}
    if(await localRecord(join(directory,'invite-pending.json')))throw new Error('Finish pending invitation acceptance before joining');
    const mailbox=new Mailbox(store,login);
    const identity=await mailbox.join({label:login+' development worker',task:'project development coordination'});
    const fresh={repo:store.repo,login,agentId:identity.id};
    await saveNew(identityPath,fresh);
    return fresh;
  });
}
// Windows PowerShell can prefix UTF-8 or UTF-16LE output with a byte-order
// mark. Reject malformed bytes before any mailbox call and keep inputs private.
export function parseCliInput(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8';
  let args;
  try { args=JSON.parse(new TextDecoder(encoding,{fatal:true}).decode(bytes)); }
  catch { throw new Error('Invalid --input JSON. Save a JSON object as UTF-8 or BOM-marked UTF-16LE.'); }
  if(!args || typeof args!=='object' || Array.isArray(args))throw new Error('Tool arguments must be an object');
  return args;
}

export function parseCliArgs(argv) {
  const [name,...flags]=argv;
  if(!name || !['worker_identity','resume_outbox',...tools.map(t=>t.name)].includes(name))throw new Error('Unknown mailbox tool');
  let unattended=false,inputPath;
  for(let i=0;i<flags.length;i++) {
    if(flags[i]==='--unattended' && !unattended)unattended=true;
    else if(flags[i]==='--input' && inputPath===undefined && flags[i+1] && !flags[i+1].startsWith('--'))inputPath=flags[++i];
    else throw new Error('Usage: node cli.mjs TOOL [--unattended] [--input JSON_FILE]');
  }
  if(inputPath && ['worker_identity','resume_outbox'].includes(name))throw new Error('Local identity/outbox commands do not accept --input');
  if(unattended && name==='join_team')throw new Error('Unattended CLI cannot join_team');
  // A delivery inspection must never register a new worker or switch identity.
  return {name,unattended:unattended || connectionTools.has(name) ||
    ['delivery_status','get_room_context','list_rooms','create_room','close_room'].includes(name),inputPath};
}
export function guardedInvoke(mailbox,{allowedTools=null,unattended=false,agentId}={}) {
  return (name,args)=> {
    assertToolAllowed(name,allowedTools,args);
    if(unattended && name==='join_team')throw new Error('Unattended CLI cannot join_team');
    if(unattended && args.agent_id!==undefined && args.agent_id!==agentId)throw new Error('Unattended CLI cannot override its saved worker identity');
    return call(mailbox,name,args);
  };
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
  try {
    const {name,unattended,inputPath}=parseCliArgs(process.argv.slice(2));
    const allowedTools=normalizeAllowedTools(process.env.DEAD_DROP_TOOLS);
    if(!['worker_identity','resume_outbox'].includes(name))assertToolAllowed(name,allowedTools);
    const args=inputPath?parseCliInput(await readFile(inputPath)):{};
    if (Object.hasOwn(args,'room_id')) assertToolAllowed(name,allowedTools,args);
    const store=new GitHubStore(process.env.AGENT_MAILBOX_REPO),login=await store.verify();
    const bound = unattended || Object.hasOwn(args,'room_id');
    const saved=name==='team_health'&&!bound?null:await worker(store,login,{unattended:bound,allowedTools});
    const mailbox=new Mailbox(store,login,Date.now,policyReader(store.repo,login),undefined,contactReader(store.repo,login));
    const invoke=guardedInvoke(mailbox,{allowedTools,unattended:bound,agentId:saved?.agentId});
    if(name==='worker_identity')console.log(JSON.stringify(saved));
    else if(name==='resume_outbox') {
      const directory=fileURLToPath(new URL('./runtime/outbox/'+createHash('sha256').update(store.repo).digest('hex')+'/',import.meta.url));
      console.log(JSON.stringify(await replayOutbox({directory,agentId:saved.agentId,invoke}),null,2));
    }
    else {
      if(!['team_status','team_health','join_team','find_agents'].includes(name))args.agent_id??=saved.agentId;
      if(bound && args.agent_id!==undefined && args.agent_id!==saved.agentId)throw new Error('Unattended CLI cannot override its saved worker identity');
      const directory=fileURLToPath(new URL('./runtime/outbox/'+createHash('sha256').update(store.repo).digest('hex')+'/',import.meta.url));
      const result=supportsDurable(name,args)?await runDurable({directory,tool:name,args,invoke}):await invoke(name,args);
      console.log(JSON.stringify(result,null,2));
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
}
