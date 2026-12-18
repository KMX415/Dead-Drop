import { Mailbox } from './mailbox.mjs';
import { roomTarget } from './room-tools.mjs';
import { digest,requireThat } from './execution-plan.mjs';
import { within,relativePath } from './coordination.mjs';

// Stage domain operations against one private copy, including any room write.
// The task, verdict, lease receipt and claim release publish together or none
// do. No provider or project process may run inside a CAS retry.
export async function publish(context,change,{returnHead=false}={}) {
  const {store,config:c,login,now,guard,policy,contacts}=context;
  for(let attempt=0;attempt<5;attempt++) {
    const {state:original,sha}=await store.read();
    const beforeWrite=()=>guard(original);
    await beforeWrite();
    const staging={
      state:structuredClone(original),repo:c.repo,
      async read(){return {state:this.state,sha};},
      async write(value){this.state=value;},
    };
    const root=new Mailbox(staging,login,now,policy,undefined,contacts);
    const box=c.roomId ? roomTarget(root,'get_task',{room_id:c.roomId,agent_id:c.agentId}) : root;
    const result=await change({original,root,box});
    if(JSON.stringify(original)===JSON.stringify(staging.state))return returnHead?undefined:result;
    const confirmAccount=async()=>{
      requireThat(await store.verify()===login,'Account changed before publication');
      await beforeWrite();
    };
    await confirmAccount();
    try {
      const written=await store.write(staging.state,sha,{beforeWrite:confirmAccount});
      return returnHead?written?.head:result;
    } catch(error) {
      if(![409,422].includes(error.status)||attempt===4)throw error;
    }
  }
}

const branch = key=>'proposal/'+key;
export function runFor(root,c,key) {
  const found=(root.workerRuns??[]).filter(r=>r.agentId===c.agentId && r.requestId===key);
  requireThat(found.length<=1,'Ambiguous execution receipt');
  return found[0];
}

export function verifyLease(root,c,pending,now) {
  const run=runFor(root,c,pending.id);
  requireThat(run?.status==='running' && run.leaseUntil>now && run.evidence[0]===pending.subject &&
    run.evidence[1]===pending.consultation && run.evidence[2]===pending.resolution &&
    !(root.workerRuns??[]).some(r=>r.agentId===c.agentId && r.status==='running' && r.id!==run.id),
    'Check interrupted or conflicting worker run before continuing');
  if(c.role==='builder') {
    const path=relativePath(c.path);
    const claims=root.claims.filter(cl=>cl.expiresAt>now && (cl.agentId===c.agentId ||
      cl.paths.some(p=>within(p,path)||within(path,p))));
    requireThat(claims.length===1 && claims[0].agentId===c.agentId && claims[0].branch===branch(pending.id) &&
      claims[0].paths.length===1 && claims[0].paths[0]===path,'Execution claim lost or changed');
  }
  return run;
}

export async function reserve(context,pending) {
  const {config:c,now}=context;
  return publish(context,async({original,root})=>{
    const existing=runFor(original,c,pending.id);
    if(existing)return verifyLease(original,c,pending,now());
    requireThat(!original.workerRuns?.some(r=>r.agentId===c.agentId && r.status==='running'),
      'Review the unfinished worker run before starting execution');
    if(c.role==='builder'){
      requireThat(!original.claims.some(cl=>cl.agentId===c.agentId && cl.expiresAt>now()),
        'An existing worker claim must be preserved');
      const result=await root.claim({agent_id:c.agentId,task:'Isolated proposal',branch:branch(pending.id),
        paths:[c.path],lease_minutes:5});
      requireThat(result.claimed,'A file claim overlaps the proposed work');
    }
    return root.beginWorkerRun({agent_id:c.agentId,host:'local execution',provider:c.provider,
      trigger:'interactive',request_id:pending.id,lease_minutes:5,
      evidence:[pending.subject,pending.consultation,pending.resolution].filter(value=>value!==undefined)});
  });
}

export function receipt(run,pending) {
  const expected=pending.answer.action==='hold'?'blocked':pending.answer.action==='retry'?'failed':'completed';
  requireThat(run?.finishRequestId===pending.id+'-finish' &&
    run.resultEvidence?.[0]===digest(pending.answer) && run.evidence[0]===pending.subject &&
    run.evidence[1]===pending.consultation && run.evidence[2]===pending.resolution &&
    run.status===expected,'Check the exact worker receipt before retrying');
}
export async function finish(root,c,pending,run,status,summary,extraEvidence) {
  const evidence=[digest(pending.answer)];
  if(extraEvidence)evidence.push(extraEvidence);
  const result=await root.finishWorkerRun({agent_id:c.agentId,run_id:run.id,request_id:pending.id+'-finish',
    expected_revision:1,status,summary,evidence});
  requireThat(result.status===status,'Worker lease expired before publication');
  if(c.role==='builder'){
    // Remove just this attempt's exact claim. Leave all unrelated records alone.
    const {state}=await root.store.read();
    state.claims=state.claims.filter(cl=>!(cl.agentId===c.agentId && cl.branch===branch(pending.id)));
  }
}
