import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {manageExecution} from '../execute.mjs';
import {executionUsage,ExecutionInputError,parseExecutionArgs} from '../execution-input.mjs';

const digest='abc1'.repeat(16);
const marker='private-example-value';
const hidden=error=>error instanceof ExecutionInputError && !error.message.includes(marker) && !error.cause;

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'dd-resolve-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const repo='example/private';
  const saved={repo,login:'builder',agentId:'builder/'+randomUUID()};
  await writeFile(join(directory,'mailbox-worker.json'),JSON.stringify(saved));
  await writeFile(join(directory,'config.json'),JSON.stringify({repo}));
  const input=join(directory,marker+' answer.json');
  const options={directory,env:{},store:{repo},runner:{},now:()=>1000,invoke:()=>assert.fail('Unexpected provider call')};
  return {directory,input,args:['resolve','--input',input],options};
}

test('resolve requires a file, permits only one optional full confirmation digest and never echoes arguments',()=>{
  const args=['resolve','--input','private file.json'];
  assert.deepEqual(parseExecutionArgs(args),{action:'resolve',input:args[2],confirm:undefined});
  assert.deepEqual(parseExecutionArgs([...args,'--confirm',digest]),{action:'resolve',input:args[2],confirm:digest});
  assert.match(executionUsage,/resolve --input FILE \[--confirm DIGEST\]/);
  for(const extra of [
    [],['--input'],['--input',' '],['--answer',marker],['--confirm',digest],
    ...[['--input',marker],['--confirm',digest,'--confirm',digest],['--task',marker],
      ['--role','builder'],['--share-file'],['--room',marker],['--max-turns','5'],
      ['--listen'],['--'],[marker],['--answer',marker],['--confirm',''],['--confirm',marker],
      ['--confirm',digest.toUpperCase()],['--confirm',digest.slice(1)]].map(args2=>[...args.slice(1),...args2]),
  ])assert.throws(()=>parseExecutionArgs(['resolve',...extra]),hidden);
});

test('resolve previews privately, rereads the file on confirmation and returns only the status fields',async t=>{
  const {input,args,options}=await fixture(t);
  const preview={answer:marker,confirm:digest};
  const status={status:'waiting',reason:'decision_recorded',turns:2,maxTurns:3,role:'builder'};
  const calls=[];
  options.runner.resolveExecution=async (answer,confirm,context)=>{
    calls.push({answer,confirm});
    for(const key of ['directory','store','env','now','invoke'])assert.equal(context[key],options[key]);
    return confirm===undefined ? preview : {...status,answer,confirm,untrustedSummary:marker};
  };
  await writeFile(input,JSON.stringify({answer:marker}));
  assert.deepEqual(await manageExecution(args,options),preview);
  const changed=marker+' revised';
  await writeFile(input,JSON.stringify({answer:changed}));
  assert.deepEqual(await manageExecution([...args,'--confirm',digest],options),status);
  assert.deepEqual(calls,[{answer:marker,confirm:undefined},{answer:changed,confirm:digest}]);
});

test('resolve rejects missing, invalid, redirected and non-file input without dispatching',async t=>{
  const {directory,input,args,options}=await fixture(t);
  let called=false;
  options.runner.resolveExecution=async()=>{called=true;};
  await assert.rejects(manageExecution(args,options),hidden);
  await assert.rejects(manageExecution(['resolve','--input',directory],options),hidden);
  for(const value of [null,[],marker,{}, {content:marker},{answer:null},{answer:' '},{answer:42},
    {answer:[marker]},{answer:marker,scope:'other'},{answer:marker,confirm:digest}]) {
    await writeFile(input,JSON.stringify(value));
    await assert.rejects(manageExecution(args,options),hidden);
  }
  await writeFile(input,'{"answer":"'+marker);
  await assert.rejects(manageExecution([...args,'--confirm',digest],options),hidden);
  await writeFile(input,JSON.stringify({answer:marker}));
  const link=join(directory,'redirected');
  await symlink(directory,link,process.platform==='win32'?'junction':'dir');
  await assert.rejects(manageExecution(['resolve','--input',join(link,marker+' answer.json')],options),hidden);
  assert.equal(called,false);
});

test('resolve enforces the original worker, mailbox and unrestricted environment',async t=>{
  const {input,directory,args,options}=await fixture(t);
  let called=false;
  options.runner.resolveExecution=async()=>{called=true;};
  await writeFile(input,JSON.stringify({answer:marker}));
  await assert.rejects(manageExecution(args,{...options,env:{DEAD_DROP_TOOLS:''}}),/restricted/);
  await assert.rejects(manageExecution(args,{...options,store:{repo:'wrong/box'}}),/mismatch/);
  await assert.rejects(manageExecution(args,{...options,env:{AGENT_MAILBOX_REPO:'wrong/box'}}),/another repository/);
  await writeFile(join(directory,'mailbox-worker.json'),'{}');
  await assert.rejects(manageExecution(args,options),/worker identity/);
  assert.equal(called,false);
});

test('resolve shows fixed guidance for stale or unusable decisions without exposing detailed errors',async t=>{
  const {input,args,options}=await fixture(t);
  await writeFile(input,JSON.stringify({answer:marker}));
  for(const [code,expected] of [['DECISION_CHANGED',/without --confirm/],['DECISION_INPUT',/private JSON file/],
    ['DECISION_UNAVAILABLE',/execute\.mjs decision/]]) {
    options.runner.resolveExecution=async()=>{throw Object.assign(new Error(marker),{code});};
    await assert.rejects(manageExecution([...args,'--confirm',digest],options),error=>hidden(error)&&expected.test(error.message));
  }
});
