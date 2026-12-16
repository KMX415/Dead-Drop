import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {emptyState} from '../github.mjs';
import {Mailbox} from '../mailbox.mjs';
import {call} from '../tools.mjs';
import {runListener,requestStop} from '../listener.mjs';
import {readJSON,writeJSON} from '../listener-state.mjs';
import {manageNative,inspectNative,inspectRooms} from '../wake.mjs';
import {nativeScope,openNative} from '../native-wake.mjs';
import {parseNativeOptions,wakeDirectory} from '../native-config.mjs';
import {recoverExchanges} from '../room-history.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(),'dd-room-test-'));
  const roots = new Set();
  t.after(async () => {
    for (const folder of roots) await rmdir(folder).catch(e=>{if(e.code!=='ENOENT')throw e;});
    await rm(directory,{recursive:true,force:true});
  });
  let time = Date.now()-10000;
  const now = () => ++time;
  const store = {
    repo:'test/rooms', state:emptyState(), sha:0,
    async verify(){ return 'worker'; },
    async read(){ return {state:structuredClone(this.state),sha:this.sha}; },
    async probeRevision(){ return {revision:String(this.sha)}; },
    async write(state,sha,options){
      await options?.beforeWrite?.();
      if (sha !== this.sha) throw Object.assign(Error('conflict'),{status:409});
      this.state = structuredClone(state);
      this.sha++;
      if (this.lose) {this.lose=false;throw Error('lost response');}
    },
  };
  const env = {AGENT_MAILBOX_REPO:store.repo};
  const worker = new Mailbox(store,'worker',now), peer = new Mailbox(store,'peer',now);
  const me = (await worker.join({label:'worker',task:'test'})).id;
  const sender = (await peer.join({label:'peer',task:'test'})).id;
  const saved = {agentId:me,repo:store.repo,login:'worker'};
  await writeJSON(join(directory,'mailbox-worker.json'),saved);
  const room = async title => (await call(peer,'create_room',{agent_id:sender,title,objective:'Private objective',
    completion:'Finish',participant_ids:[me],request_id:randomUUID()})).id;
  const left = await room('Left'), right = await room('Right');
  const options = roomId => ({directory,store,env,now,roomId});
  const args = ['--provider','codex','--peer',sender,'--hours','1','--reply'];
  const grant = (id,...extra) => manageNative('configure',[...args,...extra],options(id));
  const question = (roomId,body) => call(peer,'send_message',{agent_id:sender,...(roomId && {room_id:roomId}),
    to:me,kind:'question',body,request_id:randomUUID()});
  const close = id => call(peer,'close_room',{agent_id:sender,room_id:id,
    expected_revision:store.state.rooms.find(r=>r.id===id).revision,summary:'done',request_id:randomUUID()});
  const status = id => inspectNative(directory,env,id);
  const invocations = [];
  const wake = (id,hook) => runListener({...options(id),once:true,emit:()=>{},
    openConsumer:context => openNative(context,{now,invoke:async req=>{
      invocations.push(req);
      roots.add(req.cwd);
      await hook?.(req);
      return {sessionId:req.sessionId??randomUUID(),text:JSON.stringify({action:'answer',text:'Answer recorded'})};
    }})});
  const journal = id => readJSON(join(wakeDirectory(directory,id),'native-wake-state.json'));
  return {left,right,now,store,env,sender,me,saved,args,grant,question,close,wake,status,invocations,journal,options,directory};
}

test('same worker handles two rooms simultaneously, each serially, with separate budgets and context', async t => {
  const f = await fixture(t);
  const {left,right} = f;
  await f.grant(left,'--max-turns','2');
  await f.grant(right,'--max-turns','1');
  await f.grant(undefined);
  await f.question(left,'Alpha question');
  await f.question(left,'Alpha followup');
  await f.question(right,'Beta question');
  await f.wake(undefined);
  assert.equal(f.invocations.length,0);
  const barrier = Promise.withResolvers();
  const timer = setTimeout(()=>barrier.reject(Error('turns did not overlap')),5000);
  try {
    await Promise.all([left,right].map(room=>f.wake(room,async req=>{
      assert.match(req.prompt,room===left?/Alpha question/:/Beta question/);
      assert.doesNotMatch(req.prompt,room===left?/Beta|followup/:/Alpha/);
      if (f.invocations.length===2) barrier.resolve();
      await barrier.promise;
      await assert.rejects(f.wake(room),/already running/);
    })));
  } finally {clearTimeout(timer);}
  const session = async id => Object.values((await f.journal(id)).sessions)[0];
  const a = await session(left), b = await session(right);
  assert.notEqual(a.id,b.id);
  assert.notEqual(a.cwd,b.cwd);
  await f.wake(left);
  assert.equal(f.invocations[2].sessionId,a.id);
  assert.match(f.invocations[2].prompt,/Alpha followup/);
  assert.ok((await inspectRooms(f.directory,f.env)).every(r=>r.status==='exhausted'));
  assert.equal((await f.status(undefined)).used,0);
  assert.equal(f.store.state.messages.length,0);
  assert.deepEqual(f.store.state.rooms.map(r=>r.messages.length),[4,2]);
});

test('authorization, recovery permission and disk state are bound to the exact room',async t=>{
  const f = await fixture(t);
  assert.throws(()=>wakeDirectory(f.directory,'../escape'),/room_id/);
  assert.throws(()=>parseNativeOptions(f.saved,[...f.args,'--history-pairs','1']),/--room/);
  await assert.rejects(f.grant(f.left,'--history-pairs','6'),/whole number/);
  await assert.rejects(f.grant(randomUUID()),/Room unavailable/);
  const config = parseNativeOptions(f.saved,[...f.args,'--history-pairs','1'],f.now(),f.left);
  const subset = 'check_inbox,send_message,acknowledge_message';
  assert.throws(()=>nativeScope(config,{DEAD_DROP_TOOLS:subset}),/not enabled/);
  assert.throws(()=>nativeScope(config,{DEAD_DROP_TOOLS:subset+',list_rooms'}),/not enabled/);
  await f.grant(f.left);
  await f.grant(f.right);
  const file = id=>join(wakeDirectory(f.directory,id),'native-wake-state.json');
  await writeJSON(file(f.left),await readJSON(file(f.right)));
  await assert.rejects(f.wake(f.left),/record or authorization/);
  assert.equal(f.invocations.length,0);
});

test('losing the empty workspace restores confirmed exchanges without forwarding a sibling conversation',async t=>{
  const f = await fixture(t);
  await f.grant(f.left);
  await f.question(f.left,'First alpha');
  await f.question(f.right,'Private beta');
  await f.wake(f.left);
  await rmdir(f.invocations[0].cwd);
  await f.question(f.left,'Continue this room');
  await f.wake(f.left);
  const next = f.invocations[1];
  assert.equal(next.sessionId,undefined);
  assert.match(next.prompt,/First alpha/);
  assert.match(next.prompt,/Answer recorded/);
  assert.doesNotMatch(next.prompt,/beta|Private objective/);
  assert.equal((await f.status(f.left)).used,2);
});

test('previous authorizations are excluded until an explicit history allowance',async t=>{
  const f = await fixture(t);
  const retire = () => manageNative('retire',[],f.options(f.left));
  await f.grant(f.left);
  await f.question(f.left,'First sample');
  await f.wake(f.left);
  await retire();
  await f.grant(f.left);
  await f.question(f.left,'Second sample');
  await f.wake(f.left);
  assert.doesNotMatch(f.invocations[1].prompt,/First sample/);
  await retire();
  await f.grant(f.left,'--history-pairs','1');
  await f.question(f.left,'Third sample');
  await f.wake(f.left);
  assert.doesNotMatch(f.invocations[2].prompt,/First sample/);
  assert.match(f.invocations[2].prompt,/Second sample/);
});

test('room recovery rejects ambiguous, unacknowledged and sensitive historical pairs', async t=>{
  const f = await fixture(t);
  await f.grant(f.left);
  await f.question(f.left,'Test history');
  await f.wake(f.left);
  const q = await f.question(f.left,'Followup');
  const {agents,rooms} = f.store.state;
  const state = {room:rooms[0],agents,messages:rooms[0].messages};
  const recover = () => recoverExchanges(state,{peer:f.sender,id:q.id,kind:'question'},
    {agentId:f.me,roomId:f.left,peers:[f.sender],historyPairs:1},[]);
  assert.equal(recover().length,1);
  state.messages.push({...state.messages[1],id:randomUUID()});
  assert.deepEqual(recover(),[]);
  state.messages.pop();
  state.messages[0].acknowledgedBy = [];
  assert.deepEqual(recover(),[]);
  state.messages[0].acknowledgedBy = [f.me];
  state.messages[0].body = 'token=synthetic';
  assert.deepEqual(recover(),[]);
});

test('closed room can reconcile a committed answer after a lost response, never launches again',async t=>{
  const f = await fixture(t);
  await f.grant(f.left,'--max-turns','1');
  await f.question(f.left,'Test');
  f.store.lose = true;
  await assert.rejects(f.wake(f.left),/lost response/);
  assert.equal((await f.status(f.left)).status,'pending_delivery');
  await f.close(f.left);
  assert.equal((await f.wake(f.left)).status,'stopped');
  assert.equal((await f.status(f.left)).last.status,'sent');
  assert.equal(f.invocations.length,1);
  assert.equal(f.store.state.rooms[0].messages.length,2);
});

test('closing or stopping one room during a turn prevents sending and leaves sibling active',async t=>{
  const f = await fixture(t);
  await f.grant(f.left);
  await f.grant(f.right);
  await f.question(f.left,'Close while thinking');
  await f.question(f.right,'Stop while thinking');
  await assert.rejects(f.wake(f.left,()=>f.close(f.left)),/already handled/);
  assert.equal((await f.status(f.right)).used,0);
  await assert.rejects(f.wake(f.right,()=>requestStop(wakeDirectory(f.directory,f.right),{nativeOnly:true})),/paused/);
  assert.deepEqual(f.store.state.rooms.map(r=>r.messages.length),[1,1]);
  assert.equal((await f.status(f.left)).status,'pending_delivery');
  assert.equal((await f.status(f.right)).status,'interrupted');
});
