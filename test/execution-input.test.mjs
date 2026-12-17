import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {manageExecution} from '../execute.mjs';
import {jobFromFlags,parseExecutionArgs} from '../execution-input.mjs';
import {fixture,proposal,approved,change,fixed,source} from './helpers/execution-fixture.mjs';
import {call} from '../tools.mjs';

const saved={repo:'example/private',agentId:'tester/11111111-1111-4111-8111-111111111111'};
const common=['--task','22222222-2222-4222-8222-222222222222','--path','example.json','--expires-at','2030-01-01T12:00:00Z'];
const builder=['--role','builder',...common,'--provider','codex','--project','sample project','--base','a'.repeat(40),'--share-file','--syntax','json'];
const toJob=async args=>jobFromFlags(parseExecutionArgs(['plan',...args]).flags,saved);
const flags=({config:c},base='HEAD')=>[
  '--role',c.role,'--task',c.taskId,'--path',c.path,'--expires-at',c.expiresAt,...(c.roomId?['--room',c.roomId]:[]),
  '--project',c.project,'--base',base,'--provider',c.provider,'--syntax','json','--json-equals','count=2','--json-string','label=demo','--share-file',
];

test('direct options support exact literal and typed JSON checks with independent limits',async()=>{
  const job=await toJob([...builder,'--contains','a','--contains','b','--excludes','x','--excludes','y',
    '--json-equals','count=2','--json-string','label=42','--json-equals','empty=null','--json-equals','ready=false',
    '--json-equals','rate=1.25','--json-string','note=a=b','--json-string','missing=','--max-turns','20','--max-rounds','5']);
  assert.deepEqual(job.checks,{syntax:'json',contains:['a','b'],excludes:['x','y'],jsonEquals:[
    {key:'count',value:2},{key:'label',value:'42'},{key:'empty',value:null},{key:'ready',value:false},
    {key:'rate',value:1.25},{key:'note',value:'a=b'},{key:'missing',value:''}]});
  assert.equal(job.maxTurns,20);
  assert.equal(job.maxRounds,5);
  assert.equal(job.roomId,null);
  assert.equal(job.agentId,saved.agentId);
  assert.equal(job.repo,saved.repo);
  const text=await toJob([...builder.slice(0,-1),'text','--contains','must keep']);
  assert.deepEqual(text.checks,{syntax:'text',contains:['must keep'],excludes:[]});
});

test('ambiguous flags, unapproved sharing, invalid checks and Git expressions fail closed',async()=>{
  for(const extra of [
    ['--room','bad'],['--provider','codex'],['--share-file'],['--path','other'],['--max-attempts','1'],
    ['--input','job.json'],['--confirm','a'.repeat(64)],['--'],['unexpected'],['--json-equals','count=1','--json-string','count=2'],
    ['--json-equals','=1'],['--json-equals','x=[]'],['--json-equals','x={}'],['--json-equals','x=1e999'],
    ['--json-equals','x=9007199254740993'],['--json-equals','x='],['--json-string','oops'],['--json-string','token=secret-token'],
    ['--max-turns','0'],['--max-turns','21'],['--max-rounds','6'],['--max-rounds','1.5'],['--max-turns','0x10'],
    ['--max-turns','1e1'],['--contains',''],['--login','tester'],['--repo','owner/box'],['--worker','another'],
  ])await assert.rejects(toJob([...builder,...extra]));
  await assert.rejects(toJob(builder.map(x=>x==='a'.repeat(40)?'-h':x)),/missing value/);
  for(const base of ['main','HEAD~1','HEAD^{commit}','a'.repeat(39),'A'.repeat(40)]) {
    await assert.rejects(toJob(builder.map(x=>x==='a'.repeat(40)?base:x)),/--base/);
  }
  await assert.rejects(toJob(builder.filter(x=>x!=='--share-file')),/share-file/);
  await assert.rejects(toJob([...builder.slice(0,-1),'text']),/assertion/);
  await assert.rejects(toJob([...builder.slice(0,-1),'javascript','--json-equals','count=2']),/json/);
  await assert.rejects(toJob(['--role','dispatcher',...common,'--share-file']));
  await assert.rejects(toJob(['--role','dispatcher',...common,'--max-attempts','11']));
  await assert.rejects(toJob(['--role','dispatcher',...common,'--timeout-minutes','1441']));
  assert.throws(()=>parseExecutionArgs(['authorize',...builder]),/--confirm/);
  assert.throws(()=>parseExecutionArgs(['authorize',...builder,'--confirm','a'.repeat(64),'--confirm','b'.repeat(64)]));
});

test('sensitive assertions never reach plan output or authorization from flags or JSON files',async t=>{
  const {a,store}=await fixture(t,{auto:false,room:false});
  const file=join(a.directory,'job.json'),revision=store.revision;
  const cases=[
    [['--json-string','token=abc'],{jsonEquals:[{key:'token',value:'abc'}]}],
    [['--json-equals','password=null'],{jsonEquals:[{key:'password',value:null}]}],
    [['--contains','Bearer example'],{contains:['Bearer example']}],
    [['--excludes','Bearer example'],{excludes:['Bearer example']}],
  ];
  const blocked=error=>!/token|password|abc|Bearer example/i.test(error.message) && !error.cause;
  for(const [args,unsafe] of cases) {
    await writeFile(file,JSON.stringify({...a.config,checks:{...a.config.checks,...unsafe}}));
    for(const options of [[...flags(a,a.config.base),...args],['--input',file]]) {
      await assert.rejects(manageExecution(['plan',...options],a.options),blocked);
      await assert.rejects(manageExecution(['authorize',...options,'--confirm','0'.repeat(64)],a.options),blocked);
    }
  }
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,0);
  assert.ok(!(await readdir(a.directory)).includes('execution'));
});

test('plan rejects unsafe mailbox task text before displaying it',async t=>{
  const {a,task,store}=await fixture(t,{auto:false,room:false});
  const revision=store.revision;
  const original=structuredClone(task());
  for(const change of [{title:'Bearer example'},{description:'password=abc'},{acceptance:['token=abc']}]) {
    Object.assign(task(),original,change);
    await assert.rejects(manageExecution(['plan',...flags(a,a.config.base)],a.options),
      error=>!/token|password|abc|Bearer example/i.test(error.message) && !error.cause);
  }
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,0);
});

test('unsafe pinned source cannot be authorized even if it passes the basic file checks',async t=>{
  const {a,git,project,store}=await fixture(t,{auto:false});
  await writeFile(join(project,'example.json'),'{"label":"Bearer example"}');
  git('-c','core.autocrlf=false','add','example.json');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=none','commit','-qm','Synthetic source');
  const revision=store.revision;
  await assert.rejects(manageExecution(['plan',...flags(a)],a.options),{code:'PROVIDER_INPUT'});
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,0);
});

test('unsafe review feedback holds the repair before reserving a worker run or file claim',async t=>{
  const {a,b,cycle,store}=await fixture(t);
  a.answers.push(proposal('{"count":2}'));
  b.answers.push(change);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'changes_requested');
  cycle().history.at(-1).summary='Bearer example';
  const before=structuredClone(store.state),revision=store.revision;
  const held=await a.step();
  assert.equal(held.status,'held');
  assert.equal(held.reason,'invalid_provider_input');
  assert.equal((await a.step()).reason,'invalid_provider_input');
  assert.equal(held.turns,1);
  assert.equal(a.requests.length,1);
  assert.equal(store.revision,revision);
  assert.deepEqual(store.state,before);
});

test('plan never writes or calls a provider, and a moved HEAD requires confirmation even for an identical file',async t=>{
  const f=await fixture(t,{auto:false,room:false});
  const {a,git,store}=f;
  const files=await readdir(a.directory),revision=store.revision;
  const plan=await manageExecution(['plan',...flags(a)],a.options);
  assert.equal(plan.config.base,a.config.base);
  assert.equal(plan.config.maxTurns,3);
  assert.equal(plan.config.maxRounds,2);
  assert.equal(plan.config.roomId,null);
  assert.deepEqual(await readdir(a.directory),files);
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false',
    '-c','core.hooksPath=none','commit','-qm','Advance HEAD','--allow-empty');
  assert.notEqual(git('rev-parse','HEAD'),plan.config.base);
  await assert.rejects(manageExecution(['authorize',...flags(a),'--confirm',plan.confirm],a.options),/Plan changed/);
  assert.deepEqual(await readdir(a.directory),files);
  const active=await manageExecution(['authorize',...flags(a,plan.config.base),'--confirm',plan.confirm],a.options);
  assert.equal(active.status,'waiting');
  assert.equal((await f.record(a)).config.base,plan.config.base);
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,0);
});

test('separate operators can plan and complete one exact proposal in a room without input files',async t=>{
  const f=await fixture(t,{auto:false,crossOwner:true});
  const {a,b}=f;
  for(const peer of [a,b]) {
    const args=flags(peer);
    const plan=await manageExecution(['plan',...args],peer.options);
    assert.equal(plan.config.agentId,peer.id);
    assert.equal(plan.config.roomId,peer.config.roomId);
    assert.equal(plan.config.provider,peer.config.provider);
    assert.equal(plan.config.shareFile,true);
    if(peer===a) {
      await assert.rejects(manageExecution(['authorize',...args,'--max-turns','4','--confirm',plan.confirm],peer.options),/Plan changed/);
    }
    await manageExecution(['authorize',...args,'--confirm',plan.confirm],peer.options);
    assert.equal(peer.requests.length,0);
  }
  a.answers.push(proposal(fixed)); b.answers.push(approved);
  assert.equal((await a.step()).reason,'accepted');
  assert.equal((await a.step()).reason,'review_requested');
  assert.equal((await b.step()).reason,'review_approved');
  assert.equal((await a.step()).reason,'proposal_approved');
  assert.equal(await readFile(join(f.project,'example.json'),'utf8'),source);
  assert.equal(f.git('status','--porcelain'),'');
});

test('dispatcher flags bind delivery limits and require no provider or file sharing',async t=>{
  const {a,store}=await fixture(t,{room:false,auto:false});
  const task=await call(a.box,'create_task',{agent_id:a.id,title:'Dispatch example',description:'One proposal',
    acceptance:['Checked'],required_capabilities:['writing'],paths:['example.json'],kind:'implementation',request_id:'dispatch-example'});
  const revision=store.revision;
  const args=['--role','dispatcher','--task',task.id,'--path','example.json','--expires-at',a.config.expiresAt];
  const plan=await manageExecution(['plan',...args],a.options);
  assert.equal(plan.config.maxAttempts,3);
  assert.equal(plan.config.timeoutMinutes,30);
  assert.equal(plan.sourceHash,null);
  assert.equal(plan.config.provider,undefined);
  assert.equal(plan.config.shareFile,undefined);
  await assert.rejects(manageExecution(['authorize',...args,'--max-attempts','1','--confirm',plan.confirm],a.options),/Plan changed/);
  assert.equal((await manageExecution(['authorize',...args,'--confirm',plan.confirm],a.options)).status,'waiting');
  assert.equal(store.revision,revision);
});

test('CLI help and parser errors omit untrusted arguments and require no mailbox access',()=>{
  const run=(...args)=>spawnSync(process.execPath,[fileURLToPath(new URL('../execute.mjs',import.meta.url)),...args],
    {windowsHide:true,encoding:'utf8',env:{}});
  const help=run('--help');
  assert.equal(help.status,0);
  assert.match(help.stdout,/--share-file/);
  assert.match(help.stdout,/--input FILE/);
  const failure=run('plan','--untrusted-private-value');
  assert.equal(failure.status,1);
  assert.doesNotMatch(failure.stderr,/untrusted-private-value/);
  assert.match(failure.stderr,/--help/);
});
