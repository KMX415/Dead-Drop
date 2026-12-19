import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,writeFile,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {emptyState} from '../../github.mjs';
import {decodeSnapshot,encodeSnapshot} from '../../segmented-storage.mjs';
import {Mailbox} from '../../mailbox.mjs';
import {call} from '../../tools.mjs';
import {manageContacts} from '../../contacts.mjs';
import {inspectPlan} from '../../execution-plan.mjs';
import {startExecution,executionStep} from '../../execution.mjs';

export const proposal=content=>({action:'propose',content,summary:'Updated the example.'});
export const approved={action:'approve',summary:'The proposed value and label meet the requirements.'};
export const change={action:'request_changes',summary:'Please retain the existing label.'};
export const fixed='{"count":2,"label":"demo"}\n';
export const source='{"count":1,"label":"demo"}\n';
const save=(path,obj)=>writeFile(path,JSON.stringify(obj));
export async function fixture(t,{room=true,crossOwner=false,turns=3,rounds=2,auto=true,consultant=false,consultantLogin,v2=false}={}) {
  const folder=await realpath(await mkdtemp(join(tmpdir(),'dd-cycle-')));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const project=join(folder,'project');
  await mkdir(project);
  const git=(...args)=>execFileSync('git',args,{cwd:project,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  await writeFile(join(project,'example.json'),source);
  git('-c','core.autocrlf=false','add','example.json');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=none','commit','-qm','Example');
  const base=git('rev-parse','HEAD');
  const repo='example/private';
  let time=Date.now();
  const now=()=>time, until=new Date(now()+3600000).toISOString();
  const store={repo,state:v2?{...emptyState(),version:2}:emptyState(),revision:0,
    async read(){return {state:structuredClone(this.state),sha:this.revision};},
    async write(state,sha,{beforeWrite}={}) {
      await this.onWrite?.(state);
      await beforeWrite?.();
      let stored;
      if(v2) {
        const {manifest,nodes}=encodeSnapshot(state);
        stored=await decodeSnapshot(manifest,key=>nodes.get(key));
      }
      // Don't allow overlapping writes during asynchronous segment loading.
      if(sha!==this.revision)throw Object.assign(new Error('Conflict'),{status:409});
      this.state=v2?stored:structuredClone(state);
      this.revision++;
      await this.afterWrite?.(state);
    }};
  const peer=async(role,login)=>{
    const directory=join(folder,role);
    await mkdir(directory);
    const provider=role==='builder'?'codex':'claude';
    const box=new Mailbox(store,login,now);
    const {id}=await box.join({label:role,task:'Test isolated execution'});
    await box.updateAgent({agent_id:id,expected_revision:0,provider,paths:['example.json'],capabilities:['review','writing'],lease_minutes:60});
    await save(join(directory,'mailbox-worker.json'),{repo,login,agentId:id});
    await save(join(directory,'config.json'),{repo});
    await save(join(directory,'autonomy.json'),{version:1,owner:login,repo,allowed_paths:['example.json'],
      allowed_kinds:['review','implementation'],allow_unassigned:false,max_handoffs:3,max_active_tasks:2,
      max_chain_depth:2,max_task_minutes:45,expires_at:until});
    const backend={repo,verify:async()=>login,read:()=>store.read(),write:(...args)=>store.write(...args)};
    const requests=[], answers=[];
    const invoke=async ({prompt})=>{
      requests.push(JSON.parse(prompt.split('\n').at(-1)));
      const next=answers.shift();
      if(!next)throw new Error('Unexpected turn');
      return {text:JSON.stringify(typeof next==='function'?await next():next)};
    };
    const options={directory,store:backend,now,env:{},invoke};
    const config={version:1,role,provider,repo,agentId:id,project,base,path:'example.json',shareFile:true,
      maxTurns:turns,maxRounds:rounds,expiresAt:until,checks:{syntax:'json',contains:[],excludes:[],jsonEquals:[{key:'count',value:2}]}};
    return {options,id,login,directory,requests,answers,config,box,
      step:()=>executionStep(options),
      authorize:async()=>startExecution(config,(await inspectPlan(config,options)).confirm,options),
      revoke:peer=>manageContacts(['revoke','--peer',peer.id],options)};
  };
  const a=await peer('builder','author'), b=await peer('reviewer',crossOwner?'other':'author');
  const advisor=consultant?await peer('consultant',consultantLogin??b.login):undefined;
  const roomId=room?(await a.box.createRoom({agent_id:a.id,title:'Docs',objective:'One file',completion:'Approval',
    participant_ids:advisor?[b.id,advisor.id]:[b.id],request_id:'room'})).id:null;
  const task=await call(a.box,'create_task',{agent_id:a.id,...(room && {room_id:roomId}),kind:'implementation',
    title:'Update an example',description:'Set count to numeric 2. Keep the label and all other values unchanged.',
    acceptance:['count is 2 and the label is unchanged'],required_capabilities:['writing'],paths:['example.json'],
    assignee_id:a.id,request_id:'fixture-task'});
  for(const [p,other] of [[a,b],[b,a]]) {
    const input=join(p.directory,'approval.json');
    await save(input,{peer_id:other.id,alias:'Partner',kinds:p===a?['review','revise_submission']:['review_submission'],
      paths:['example.json'],delegate:p===a,wake:true,expires_at:until});
    await manageContacts(['approve','--input',input],p.options);
    if(crossOwner)await p.box.setCollaborationAgreement({agent_id:p.id,peer_owner:other.login,allowed_paths:['example.json'],
      allowed_kinds:['review'],expires_at:until,request_id:'bilateral'});
    Object.assign(p.config,{roomId,taskId:task.id});
    if(auto)await p.authorize();
  }
  if(advisor)for(const [p,other] of [[a,advisor],[advisor,a]]) {
    await manageContacts(['approve','--peer',other.id,'--alias','Consultation','--kind','question',
      '--path','example.json','--delegate','false','--wake','true','--expires-at',until],p.options);
  }
  const snapshot=()=>room?store.state.rooms[0]:store.state;
  const record=async p=>{
    const dir=join(p.directory,'execution');
    const {id}=JSON.parse(await readFile(join(dir,'active.json'),'utf8'));
    return JSON.parse(await readFile(join(dir,id+'.json'),'utf8'));
  };
  return {a,b,...(advisor&&{consultant:advisor}),folder,git,store,project,record,snapshot,task:()=>snapshot().tasks[0],cycle:()=>snapshot().reviewCycles?.[0],tick:ms=>time+=ms};
}
