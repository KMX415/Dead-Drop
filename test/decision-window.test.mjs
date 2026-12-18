import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {ChildProcess} from 'node:child_process';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {openDecisionWindow,panelState} from '../decision-window.mjs';
import {sendDesktopAlert} from '../desktop-alert.mjs';
import {manageExecution} from '../execute.mjs';
import {parseExecutionArgs,ExecutionInputError} from '../execution-input.mjs';
import {resolveExecution} from '../execution.mjs';
import {fixture,proposal,fixed} from './helpers/execution-fixture.mjs';

const question='Should I keep the private Indigo label?';
const key='a'.repeat(64);
const file=fileURLToPath(new URL('../decision-window.mjs',import.meta.url));
// Path comparisons only. All launcher tests replace fork, including negative cases.
const root=dirname(file),directory=join(root,'runtime');

test('window launch passes only the event key and mode, isolates the host and waits for ready',async()=>{
  const keep={SystemRoot:'D:\\Windows',TEMP:'D:\\Temp',AGENT_MAILBOX_REPO:'example/private'};
  const env={...keep,GH_TOKEN:question,NODE_OPTIONS:question,PSModulePath:question,PATH:question};
  for(const mode of ['auto','open']){
    const calls=[];
    const child=new EventEmitter();
    Object.assign(child,{connected:true,disconnect(){this.connected=false;},unref(){this.released=true;}});
    const launch=(...args)=>{calls.push(args);queueMicrotask(()=>child.emit('message','ready'));return child;};
    assert.equal(await openDecisionWindow({directory,env},{id:key,summary:question},mode,{platform:'win32',launch}),true);
    assert.equal(calls.length,1);
    const [script,args,options]=calls[0];
    assert.equal(script,file);
    assert.deepEqual(args,[key,mode]);
    assert.deepEqual(options.env,keep);
    assert.deepEqual(options.execArgv,[]);
    assert.equal(options.cwd,root);
    assert.equal(options.windowsHide,true);
    assert.equal(options.detached,true);
    assert.deepEqual(options.stdio,['ignore','ignore','ignore','ipc']);
    assert.equal(child.connected,false);
    assert.equal(child.released,true);
  }
});

test('window launch rejects a foreign checkout, restricted session, invalid event or unsupported platform',async()=>{
  let launches=0;
  const launch=()=>{launches++;throw Error('Unexpected window launch');};
  for(const [dir,env,id,mode,platform] of [
    [join(directory,'other'),{},key,'auto','win32'],
    [directory,{DEAD_DROP_TOOLS:''},key,'open','win32'],
    [directory,{},key+'x','open','win32'],
    [directory,{},key,'other','win32'],
    [directory,{},key,'auto','linux'],
  ])assert.equal(await openDecisionWindow({directory:dir,env},{id},mode,{platform,launch}),false);
  assert.equal(launches,0);
});

test('an error, premature exit or unexpected IPC message does not report a ready window',async()=>{
  for(const event of ['throw','error','exit','message']){
    const launch=()=>{
      if(event==='throw')throw Error(question);
      const child=new EventEmitter();
      child.unref=()=>{};
      queueMicrotask(()=>child.emit(event,event==='error'?Error(question):event==='exit'?0:'unrecognized'));
      return child;
    };
    assert.equal(await openDecisionWindow({directory,env:{}},{id:key},'auto',{platform:'win32',launch}),false);
  }
});

test('the Windows banner directs the operator to a ready panel without exposing private text',async()=>{
  const calls=[];
  const run=async(...args)=>{calls.push(args);return {stdout:'shown\n'};};
  const env={SystemRoot:'D:\\Windows',GH_TOKEN:question};
  assert.equal(await sendDesktopAlert('receipt',{platform:'win32',env,panel:true,run}),true);
  assert.equal(calls.length,1);
  assert.match(calls[0][1].at(-1),/Dead Drop on the Windows taskbar/);
  assert.ok(!JSON.stringify(calls).includes(question));
});

async function held(t){
  const f=await fixture(t,{consultant:true,auto:false});
  const {a,b,consultant}=f;
  a.options.desktopNotify=async()=>{throw Error('Unexpected notice');};
  a.config.consultation={peerId:consultant.id,maxQuestions:1};
  await a.authorize();
  await b.authorize();
  assert.equal((await a.step()).reason,'accepted');
  a.answers.push({action:'hold',summary:question});
  assert.equal((await a.step()).reason,'provider_requested_decision');
  const alerts=(...args)=>manageExecution(['alerts',...args],a.options);
  const {event}=await alerts();
  const resolve=async()=>{
    const answer='Keep the private Orchid label.';
    const {confirm}=await resolveExecution(answer,undefined,a.options);
    await resolveExecution(answer,confirm,a.options);
  };
  return {...f,alerts,event,resolve};
}

test('opening the window is a read-only request and never acknowledges a paused decision',async t=>{
  assert.deepEqual(parseExecutionArgs(['alerts','--open']),{action:'alerts',alert:{operation:'open'}});
  for(const flags of [['--open',key],['--open','--ack',key],['--open','--desktop','on']]){
    assert.throws(()=>parseExecutionArgs(['alerts',...flags]),ExecutionInputError);
  }
  const {alerts,record,a,store}=await held(t);
  const original=await alerts(),job=await record(a),revision=store.revision;
  let attempts=0;
  t.mock.method(ChildProcess.prototype,'spawn',()=>{attempts++;throw Error('Unexpected process');});
  const deny=()=>{attempts++;throw Error('Unexpected remote operation');};
  a.options.store={repo:store.repo,verify:deny,read:deny,write:deny};
  // The fixture is not the installed checkout, so even on Windows no process may start.
  const opened=await alerts('--open');
  assert.equal(opened.window,'unavailable');
  assert.equal(opened.status,'pending');
  assert.ok(!JSON.stringify(opened).includes(question));
  assert.deepEqual(await alerts(),original);
  assert.deepEqual(await record(a),job);
  assert.equal(store.revision,revision);
  assert.equal(a.requests.length,1);
  assert.equal(attempts,0);
});

test('automatic visibility is opt-in, explicit details are private and stale or resolved holds disappear',async t=>{
  const {a,event,alerts,resolve}=await held(t);
  const options=a.options;
  assert.equal(await panelState(options,event.id,'auto'),undefined);
  assert.deepEqual(await panelState(options,event.id,'open'),{kind:'clarification'});
  await alerts('--desktop','on');
  assert.deepEqual(await panelState(options,event.id,'auto'),{kind:'clarification'});
  const details=await panelState(options,event.id,'auto',true);
  assert.equal(details.summary,question);
  assert.equal(details.provider,'Codex');
  assert.equal(details.checkout,dirname(a.directory));
  assert.equal(details.expiresAt,event.expiresAt);
  assert.ok(!JSON.stringify(details).includes(event.id));
  assert.equal(await panelState(options,key,'open',true),undefined);
  assert.equal(await panelState({...options,env:{DEAD_DROP_TOOLS:''}},event.id,'open',true),undefined);
  await alerts('--desktop','off');
  assert.equal(await panelState(options,event.id,'auto',true),undefined);
  assert.equal((await panelState(options,event.id,'open',true)).summary,question);
  await resolve();
  assert.equal(await panelState(options,event.id,'open',true),undefined);
  assert.equal((await alerts('--open')).status,'none');
});

test('an expiry during a details read suppresses the entire disclosure',async t=>{
  const {a,event}=await held(t);
  let reads=0;
  const now=()=>++reads<3?a.options.now():Date.parse(event.expiresAt);
  assert.equal(await panelState({...a.options,now},event.id,'open',true),undefined);
  assert.ok(reads>=3);
});

test('a later receipt window cannot reveal the earlier question or its private answer',async t=>{
  const {a,cycle,alerts,event,resolve}=await held(t);
  await resolve();
  const backend=a.options.store,read=backend.read;
  backend.read=async(...args)=>{
    if(cycle()){backend.read=read;throw Error('Cannot inspect published proposal');}
    return read(...args);
  };
  a.answers.push(proposal(fixed));
  assert.equal((await a.step()).reason,'operator_review_required');
  const {event:receipt}=await alerts();
  assert.equal(await panelState(a.options,event.id,'open',true),undefined);
  const details=await panelState(a.options,receipt.id,'open',true);
  assert.match(details.next,/receipt/i);
  assert.doesNotMatch(JSON.stringify(details),/Indigo|Orchid/);
});
