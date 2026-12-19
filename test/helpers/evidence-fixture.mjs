import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,rmdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {manageContacts} from '../../contacts.mjs';
import {runListener} from '../../listener.mjs';
import {openNative} from '../../native-wake.mjs';
import {call} from '../../tools.mjs';
import {manageNative} from '../../wake.mjs';
import {fixture,fixed,proposal} from './execution-fixture.mjs';

// Only the second line is relevant. Neither the checked-out file nor the
// executable proposal carries the answer at the start of the review.
const path='reference.txt';
const reference='Calibration register\nOrchid count is 75. Record OC-521.\nUnrelated row: Cedar 28.\n';
const dirty='Uncommitted local replacement\nOrchid count is 91. Record OC-999.\n';
const question='What count and record does the Orchid reference specify?';
const paths=['example.json',path];

export async function evidenceFixture(t,{v2=true,crossOwner=true,turns=3,rounds=2,consultantLogin,secondSource}={}) {
  const f=await fixture(t,{room:false,auto:false,consultant:true,v2,crossOwner,turns,rounds,consultantLogin});
  const {a,b,consultant:expert,git,project,store}=f;
  const {now}=b.options;
  // The native listener's Mailbox and the execution fixture must share a clock.
  t.mock.method(Date,'now',now);
  await writeFile(join(project,path),reference);
  git('-c','core.autocrlf=false','add',path);
  if(secondSource) {
    await writeFile(join(project,secondSource.path),secondSource.content);
    git('-c','core.autocrlf=false','add',secondSource.path);
  }
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=none','commit','-qm','Pin reference');
  const base=git('rev-parse','HEAD');
  await writeFile(join(project,path),dirty);

  // Replace the generic fixture's count assertion with a calibration task.
  // Its checks must not reveal the expected answer to either model.
  store.state.tasks=[];
  const task=await call(a.box,'create_task',{
    agent_id:a.id,kind:'implementation',title:'Calibrate the example',
    description:'Use a provisional count of 2. Verify it against the Orchid reference before approval.',
    acceptance:['Keep the demo label. The final count must match the Orchid reference.'],
    required_capabilities:['writing'],paths:[a.config.path],assignee_id:a.id,request_id:'calibration-task',
  });
  for(const p of [a,b,expert]){
    Object.assign(p.config,{base,taskId:task.id,roomId:null});
    p.config.checks.jsonEquals=[{key:'label',value:'demo'}];
    p.options.store.probeRevision=async()=>({revision:store.revision.toString(16).padStart(40,'0')});
  }
  b.config.investigation={path,capability:'review'};
  for(const p of [b,expert]){
    const policy=join(p.directory,'autonomy.json');
    const doc=JSON.parse(await readFile(policy,'utf8'));
    await writeFile(policy,JSON.stringify({...doc,allowed_paths:paths}));
    await p.box.updateAgent({agent_id:p.id,expected_revision:1,provider:p===b?'claude':'codex',
      paths,capabilities:['review'],lease_minutes:60});
  }
  const allow=(p,id,alias)=>manageContacts(['approve','--peer',id,'--alias',alias,'--kind','question',
    '--path',paths[0],'--path',path,'--delegate','false','--wake','true','--expires-at',b.config.expiresAt],p.options);
  await allow(b,expert.id,'Reference');
  await allow(expert,b.id,'Reviewer');
  const addExpert=async(alias,capability='review')=>{
    const {id}=await b.box.join({label:alias,task:'Reference expert'});
    await b.box.updateAgent({agent_id:id,expected_revision:0,provider:'codex',paths,
      capabilities:[capability],lease_minutes:60});
    await allow(b,id,alias);
    return {id,login:b.login,box:b.box};
  };
  const native={...expert.options,env:{AGENT_MAILBOX_REPO:store.repo}};
  const settings=['--provider','codex','--peer',b.id,'--hours','1','--max-turns','1','--reply',
    '--evidence-project',project,'--evidence-base',base,'--evidence-task',task.id,
    '--evidence-source',path,'--share-source'];
  const ask=async()=>{
    await a.authorize();
    await b.authorize();
    a.answers.push(proposal(fixed));
    b.answers.push({action:'ask',summary:question});
    assert.equal((await a.step()).reason,'accepted');
    assert.equal((await a.step()).reason,'review_requested');
    return b.step();
  };
  return {...f,expert,reference,dirty,question,ask,addExpert,...nativeExpert(t,native,settings)};
}

export function nativeExpert(t,native,settings) {
  const {now}=native;
  const configure=()=>manageNative('configure',settings,native);
  const prompts=[];
  const respond=async(result={action:'cite',start:2,end:2})=>{
    const invoke=async({prompt,sessionId,cwd})=>{
      t.after(()=>rmdir(cwd).catch(error=>{if(error.code!=='ENOENT')throw error;}));
      assert.equal(sessionId,undefined);
      prompts.push(prompt);
      const answer=typeof result==='function'?await result():result;
      return {text:JSON.stringify(answer),sessionId:randomUUID()};
    };
    return runListener({...native,once:true,emit:()=>{},openConsumer:context=>openNative(context,{now,invoke})});
  };
  return {native,settings,configure,respond,prompts};
}
