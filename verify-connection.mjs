import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {isDeepStrictEqual,parseArgs} from 'node:util';
import {validateWorker} from './config.mjs';
import {questionText,answerText,connectionExchange} from './connection-exchange.mjs';
import {GitHubStore} from './github.mjs';
import {connectionInvitation,parseInvitation} from './invitations.mjs';
import {listenerStatus} from './listener-state.mjs';
import {Mailbox} from './mailbox.mjs';
import {hasPendingSend} from './outbox.mjs';
import {localRecord,saveNew} from './worker-state.mjs';

const runtime=fileURLToPath(new URL('./runtime/',import.meta.url));
const usage='node verify-connection.mjs --invite LOCATOR [--confirm CODE] [--json]';
const windowMs=300_000, interval=10_000;
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const expired='The verification window closed. Check the exchange before approving another attempt.';
const uncertain='Check the same invitation with node connect.mjs before retrying. Keep the local records and original request keys.';
const mismatch='Check your account, saved worker, mailbox and accepted invitation. Do not join again.';
class Stop extends Error {
  constructor(status,next) { super(next); this.status=status; }
}
const stop=(next,status='blocked')=>{throw new Stop(status,next);};

function options(argv) {
  try {
    const {values,tokens}=parseArgs({args:argv,tokens:true,options:{
      invite:{type:'string'},confirm:{type:'string'},json:{type:'boolean'},
    }});
    if (!values.invite || tokens.length!==Object.keys(values).length ||
        (values.confirm!==undefined && !/^\d{1,16}\.[a-f0-9]{64}$/.test(values.confirm))) throw Error();
    return values;
  } catch { stop(usage); }
}

// Bind the approval to the accepted pair in this direction. The digest is a
// stale-plan guard, not a credential or proof of another operator's consent.
function plan(invitation,role,version,issuedAt) {
  const {id,digest,repo,acceptedAt,expiresAt,inviterId,acceptedBy}=invitation;
  const inviter=role==='inviter';
  const scope={repo,role,workerId:inviter?inviterId:acceptedBy,peerId:inviter?acceptedBy:inviterId,
    invitationId:id,storageVersion:version,question:questionText,answer:answerText+' '+id,
    deadline:Math.min(issuedAt+windowMs,expiresAt)};
  return {...scope,confirmation:issuedAt+'.'+hash(['connection-v1',scope,digest,acceptedAt,issuedAt])};
}

// One immutable intent per local operation. A retry reads fresh evidence and
// derives its next action again. No general outbox replay can run these records.
async function remember(path,value) {
  try { await saveNew(path,value); }
  catch (error) { if (error.code!=='EEXIST') throw error; }
  if (!isDeepStrictEqual(await localRecord(path),value)) stop('Local verification evidence changed. Inspect the original records.','conflict');
}

// Manual checks can have no local records. Any saved automated receipt must
// still identify this worker and the same linked pair in the shared history.
export async function matchesVerification(prefix,role,agentId,question,answer) {
  const outgoing=role==='inviter'?question:answer, incoming=role==='inviter'?answer:question;
  const sent=await localRecord(prefix+'sent.json'),ack=await localRecord(prefix+'acknowledge_message.json');
  return (!sent || (sent.messageId===outgoing?.id && sent.agentId===agentId)) &&
    (!ack || (answer && ack.message_id===incoming?.id && ack.agent_id===agentId));
}

export async function runVerification(argv,{
  directory=runtime,env=process.env,store,now=Date.now,sleep=wait,
}={}) {
  let writing=false;
  try {
    const {invite,confirm}=options(argv);
    let parsed;
    try { parsed=parseInvitation(invite); }
    catch { stop('Use the complete dd1. locator from the original private invitation.'); }
    const {repo,id}=parsed;
    store??=new GitHubStore(repo);
    async function identity() {
      if (env.DEAD_DROP_TOOLS!==undefined || store.repo!==repo ||
          (env.AGENT_MAILBOX_REPO && env.AGENT_MAILBOX_REPO!==repo)) stop('Check tool restrictions and the selected mailbox.');
      const [config,saved,pending]=await Promise.all(['config.json','mailbox-worker.json','invite-pending.json']
        .map(name=>localRecord(join(directory,name))));
      if (pending || !saved || (config && config.repo!==repo) || (!config && env.AGENT_MAILBOX_REPO!==repo)) stop(mismatch);
      validateWorker(saved,repo,saved.login);
      return saved;
    }
    const {login,agentId}=await identity();
    const issuedAt=confirm ? Number(confirm.split('.')[0]) : now();
    if (!Number.isSafeInteger(issuedAt) || issuedAt<0 || issuedAt>now()) stop('Check the local clock and preview again.');
    let deadline=issuedAt+windowMs;
    const guard=()=>{
      if (now()<issuedAt || now()>=deadline) stop(expired,'expired');
    };
    const outbox=join(directory,'outbox',createHash('sha256').update(repo).digest('hex'));
    async function checkPending({role,questionId}) {
      if (role==='recipient') {
        const listener=await listenerStatus(directory);
        if (listener.status==='starting' || listener.nativeWake) {
          stop('A listener may handle this question. Use the manual connection check without starting a second handler.');
        }
        if (!questionId) return;
        const journal=await localRecord(join(directory,'native-wake-state.json'));
        if (journal && (!Array.isArray(journal.turns) ||
            journal.turns.some(turn=>turn?.id===questionId && ['running','pending'].includes(turn.status)))) {
          stop('Inspect the unfinished native reply before handling this question.');
        }
      }
      const key=role==='inviter'?'connection-question-'+id:'wake-reply-'+questionId;
      let pending;
      try { pending=await hasPendingSend(outbox,agentId,key,role==='recipient'?questionId:undefined); }
      catch { stop('Cannot verify CLI outbox integrity. Inspect local storage before continuing.'); }
      if (pending) stop('Reconcile the pending CLI send for this exchange first. Do not replay unrelated entries.');
    }
    async function authorize(exchange) {
      if (confirm) guard();
      if (await store.verify()!==login) stop(mismatch);
      if (exchange) await checkPending(exchange);
      if ((await identity()).agentId!==agentId) stop(mismatch);
      if (confirm) guard();
    }
    const prefix=join(directory,'verification-'+id+'-');
    const sentPath=prefix+'sent.json';
    async function inspect(state) {
      const time=now();
      if (![1,2].includes(state.version)) stop('Check storage compatibility.');
      const {invitation,role}=connectionInvitation(state,invite,{login,agentId,now:time});
      if (invitation.status!=='accepted') stop('Verify invitation acceptance with node connect.mjs first.');
      const preview=plan(invitation,role,state.version,issuedAt);
      if (confirm && confirm!==preview.confirmation) stop('Approval mismatch. Review a new preview in the intended worker checkout.');
      deadline=preview.deadline;
      const check=connectionExchange(state.messages,invitation,role,time,{automatic:true});
      if (['conflict','manual_review'].includes(check.status)) stop(check.next,check.status);
      const question=state.messages.find(m=>m.requestId==='connection-question-'+id);
      const answer=question && state.messages.find(m=>m.replyTo===question.id);
      await checkPending({role,questionId:question?.id});
      if (!await matchesVerification(prefix,role,agentId,question,answer)) {
        stop('The exchange no longer matches the local record. Inspect both histories.','conflict');
      }
      if (check.status!=='verified') guard();
      return {preview,check,questionId:question?.id,answerId:answer?.id};
    }

    // Re-evaluate the pending step on each compare-and-swap retry. A concurrent
    // handler may already have delivered it, or changed the reply or recipient.
    const changed=new Error('Recheck exchange');
    async function apply(snapshot,action,exchange) {
      const beforeWrite=()=>authorize(exchange);
      const input={...action.input,agent_id:agentId};
      await remember(prefix+action.tool+'.json',input);
      const scoped={
        repo,
        async read() {
          guard();
          if (snapshot) { const first=snapshot; snapshot=null; return first; }
          const fresh=await store.read();
          const {check}=await inspect(fresh.state);
          if (!isDeepStrictEqual(check.actions[0],action)) throw changed;
          return fresh;
        },
        async write(state,sha) {
          await beforeWrite();
          return store.write(state,sha,{beforeWrite});
        },
      };
      const box=new Mailbox(scoped,login,now);
      if (action.tool==='send_message') {
        const message=await box.send(input);
        await remember(sentPath,{agentId,messageId:message.id});
      } else if (action.tool==='acknowledge_message') {
        await box.acknowledge(input);
      } else stop('Unexpected verification action.');
    }

    let polls=0;
    const attempted=new Set(), inspected=new Set();
    for (;;) {
      await authorize();
      // GitHub can briefly report a previously observed tip after a write.
      // Never use the same immutable snapshot twice in this bounded run.
      // A new revision with missing evidence still triggers a conflict.
      const revision=confirm && store.probeRevision ? (await store.probeRevision()).revision : undefined;
      if (confirm) guard();
      if (!revision || !inspected.has(revision)) {
        const snapshot=await store.read(revision);
        const {preview,check,questionId,answerId}=await inspect(snapshot.state);
        if (revision) inspected.add(revision);
        if (check.status==='verified') {
          return {status:'verified',role:preview.role,peerId:preview.peerId,questionId,answerId,
            next:check.next};
        }
        if (!confirm) return {status:'preview',...preview,progress:check.status,
          next:'Approve only this exchange on this worker. Run again with --confirm CODE. The other worker needs its own approval.'};
        const [action]=check.actions;
        if (action) {
          if (attempted.has(action.tool)) stop('The expected write is missing. Inspect the connection before retrying.','conflict');
          attempted.add(action.tool);
          writing=true;
          try { await apply(snapshot,action,{role:preview.role,questionId}); }
          catch (error) { if (error!==changed) throw error; }
          writing=false;
          continue;
        }
      }
      guard();
      if (++polls>windowMs/interval) stop(expired,'expired');
      await sleep(Math.min(interval,deadline-now()));
    }
  } catch (error) {
    if (error instanceof Stop) return {status:error.status,next:error.message};
    return writing ? {status:'interrupted',next:uncertain} :
      {status:'blocked',next:mismatch+' Check connectivity and private repository write access.'};
  }
}

export function formatVerification(report) {
  const lines=['Connection check   '+report.status];
  if (report.status==='preview') {
    lines.push('Mailbox   '+report.repo,'This worker   '+report.workerId+' ('+report.role+')','Peer   '+report.peerId,
      'Question   '+report.question,'Answer   '+report.answer,
      report.role==='inviter'?'Send the question and acknowledge the linked answer.':'Send the linked answer and acknowledge the question.',
      'Only missing steps will run. No provider launch, trust grant or schedule.',
      'Deadline   '+new Date(report.deadline).toISOString(),'Confirmation   '+report.confirmation);
  }
  return [...lines,report.next].join('\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const args=process.argv.slice(2);
  if (args.length===1 && args[0]==='--help') console.log(usage);
  else {
    const report=await runVerification(args);
    console.log(args.includes('--json')?JSON.stringify(report,null,2):formatVerification(report));
    if (!['preview','verified'].includes(report.status)) process.exitCode=1;
  }
}
