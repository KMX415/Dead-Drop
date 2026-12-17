import test from 'node:test';
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {eligibility, taskDeadline, validatePolicy} from '../coordination.mjs';
import {proposePolicy} from '../operator-policy.mjs';

const saved = {repo:'sample/mail',login:'operator',agentId:'operator/12345678-1234-4111-8111-123456789abc'};
const now = Date.parse('2030-03-02T12:00:00Z');
const expiry = '2030-03-02T18:00:00Z';
const create = {path:['src'],kind:['review'],'expires-at':expiry};
const propose = (values, input, preset) => proposePolicy({input,saved,values,now,preset});
const current = {
  version:1,repo:saved.repo,owner:saved.login,allowed_paths:['Src/','Dev\\Tests'],allowed_kinds:['testing','review'],
  max_active_tasks:3,max_chain_depth:1,max_handoffs:2,max_task_minutes:30,allow_unassigned:false,expires_at:expiry,
  task_time_extensions:[{task_id:'private-task',started_at:now-5000,until:'2030-03-02T14:00:00Z',
    authorization_evidence:'private-evidence'}],
};

test('a first policy requires explicit paths, kinds and deadline with bounded defaults',()=>{
  const {values} = parseArgs({
    args:['--path','src','--path','Dev\\Tests','--kind','review','--kind','testing','--expires-at',expiry],
    options:{path:{type:'string',multiple:true},kind:{type:'string',multiple:true},'expires-at':{type:'string'}},
  });
  const {before,after,next} = propose(values);
  assert.deepEqual(before,{status:'absent'});
  assert.deepEqual(next,{
    version:1,repo:saved.repo,owner:saved.login,allowed_paths:['src','dev/tests'],allowed_kinds:['review','testing'],
    max_active_tasks:2,max_chain_depth:2,max_handoffs:3,max_task_minutes:60,allow_unassigned:false,expires_at:expiry,
  });
  assert.deepEqual(next,validatePolicy(next,saved.repo,saved.login));
  assert.equal(after.status,'configured');
  assert.equal(after.task_time_extensions,0);
  for(const field of Object.keys(create)) {
    const incomplete={...create};
    delete incomplete[field];
    assert.throws(()=>propose(incomplete),new RegExp('--'+field));
  }
});

test('a named preset only changes concurrency on an existing policy and preserves private grants',()=>{
  for(const [preset,maxActiveTasks] of [['conservative',1],['balanced',2],['active',4]]) {
    const input=structuredClone(current);
    const {next,before,after,warnings}=propose({preset},input,{maxActiveTasks});
    assert.deepEqual(next,{...current,max_active_tasks:maxActiveTasks});
    assert.deepEqual(input,current);
    assert.notEqual(next.task_time_extensions,input.task_time_extensions);
    assert.equal(before.max_active_tasks,3);
    assert.equal(after.max_active_tasks,maxActiveTasks);
    assert.equal(after.task_time_extensions,1);
    assert.doesNotMatch(JSON.stringify({before,after,warnings}),/private-task|private-evidence|operator|sample\/mail/);
    assert.equal(taskDeadline({id:'private-task',startedAt:now-5000},next),Date.parse('2030-03-02T14:00:00Z'));
  }
  assert.equal(propose({...create,preset:'active'},undefined,{maxActiveTasks:4}).next.max_active_tasks,4);
});

test('the existing eligibility check enforces the saved limit, including a blocked task in another room',()=>{
  const actor={id:saved.agentId};
  const task={id:'first',kind:'review',paths:['src/file'],dependsOn:[],assigneeId:actor.id,status:'ready'};
  const state={tasks:[task],rooms:[{tasks:[{id:'other',status:'blocked',assigneeId:actor.id}]}]};
  for(const [maxActiveTasks,allowed] of [[1,false],[2,true]]) {
    const {next}=propose({...create,preset:'custom','max-active-tasks':String(maxActiveTasks)});
    const verdict=eligibility(state,actor,task,next,now);
    assert.equal(verdict.allowed,allowed);
    if(!allowed)assert.deepEqual(verdict.reasons,['Active task limit reached']);
  }
});

test('scope edits replace only the named lists, and show broadened permissions',()=>{
  const {next,warnings}=propose({path:['DOCS/','src/api'],'allow-unassigned':'true','max-task-minutes':'55'},current);
  assert.deepEqual(next,{...current,allowed_paths:['docs','src/api'],allow_unassigned:true,max_task_minutes:55});
  assert.match(warnings.join(' '),/additional project paths/);
  assert.match(warnings.join(' '),/unassigned/);
  assert.match(warnings.join(' '),/first acceptance/);
  const updated=propose({kind:['research'],'allow-unassigned':'false'},next);
  assert.deepEqual(updated.next,{...next,allowed_kinds:['research'],allow_unassigned:false});
  assert.match(updated.warnings.join(' '),/additional kinds/);
  assert.doesNotMatch(propose({path:['src/api']},current).warnings.join(' '),/additional project paths/);
});

test('an expired policy needs explicit renewal and existing extensions cannot be truncated',()=>{
  const expired={...current,expires_at:new Date(now).toISOString(),task_time_extensions:[]};
  assert.throws(()=>propose({'max-task-minutes':'60'},expired),/--expires-at/);
  assert.throws(()=>propose({preset:'active'},expired,{maxActiveTasks:4}),/--expires-at/);
  const renewed=propose({'expires-at':expiry},expired);
  assert.equal(renewed.before.status,'expired');
  assert.equal(renewed.after.status,'configured');
  assert.match(renewed.warnings.join(' '),/Renews/);
  assert.throws(()=>propose({'expires-at':'2030-03-02T13:59:59.999Z'},current),/existing task extension/);
  assert.equal(propose({'expires-at':'2030-03-02T14:00:00Z'},current).next.task_time_extensions.length,1);
  for(const value of ['2030-03-02T12:00:00Z','2030-03-02T11:59:59Z','2030-03-03T24:00:00Z',
    '2031-02-29T10:00:00Z','2030-03-03T12:00:00+00:00','2030-03-03','today','',true,[expiry]]) {
    assert.throws(()=>propose({...create,'expires-at':value}),/future UTC/);
  }
  assert.equal(propose({...create,'expires-at':'2030-03-02T12:00:00.001Z'}).after.status,'configured');
});

test('whole number limits accept exact bounds and reject ambiguous values',()=>{
  for(const [flag,min,max] of [['max-active-tasks',1,20],['max-chain-depth',0,10],['max-handoffs',0,20],['max-task-minutes',1,1440]]) {
    for (const n of [min,max]) assert.equal(propose({[flag]:String(n)},current).next[flag.replaceAll('-','_')],n);
    for(const v of [String(min-1),String(max+1),'2.1','2.0','1e1',' 2','03','+4','0x2','',2,true,null,['1','2']]) {
      assert.throws(()=>propose({[flag]:v},current),new RegExp('--'+flag+' must be a whole number'));
    }
  }
  for(const v of [1,'0','TRUE',true,false,'yes',null,['true']]) {
    assert.throws(()=>propose({'allow-unassigned':v},current),/true or false/);
  }
});

test('empty, unknown, duplicate, invalid and ineffective requests fail closed',()=>{
  for(const values of [undefined,null,{},[],{unused:'1'},{owner:'other'},{task_time_extensions:[]},
    {kind:[]},{kind:['other']},{kind:['review','review']},{kind:'testing'},{kind:['review,testing']},
    {path:['../src']},{path:['/root']},{path:['src/*']},{path:['src ','docs']},{path:['src','SRC/']},{path:'src'},
    {preset:'custom'},{preset:'unexpected'},{preset:'active'},{preset:['custom']},
    {kind:['review','testing']},{path:['dev/tests','src']},{'expires-at':'2030-03-02T18:00:00.000Z'},
    {'max-handoffs':'2'},{'allow-unassigned':'false'}]) assert.throws(()=>propose(values,current));
  assert.throws(()=>propose({preset:'active','max-active-tasks':'2'},current,{maxActiveTasks:4}),/or --max-active-tasks/);
  assert.throws(()=>propose({preset:'balanced'},current,{maxActiveTasks:4}),/does not match/);
  assert.throws(()=>propose({preset:'custom','max-active-tasks':'5'},current,{maxActiveTasks:2}));
});

test('malformed or mismatched existing policy, worker, or clock cannot be overwritten',()=>{
  for(const patch of [{owner:'wrong'},{repo:'wrong/mail'},{unknown:true},{task_time_extensions:[{}]},{max_handoffs:1000}]) {
    assert.throws(()=>propose(create,{...current,...patch}));
  }
  assert.throws(()=>propose(create,null));
  assert.throws(()=>proposePolicy({saved:{...saved,login:'other'},values:create,now}));
  assert.throws(()=>proposePolicy({saved,values:create,now:NaN}));
});
