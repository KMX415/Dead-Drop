import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtemp, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { manageContacts } from '../contacts.mjs';
import { runDurable } from '../outbox.mjs';
import { runListener, requestStop } from '../listener.mjs';
import { readJSON, writeJSON } from '../listener-state.mjs';
import { inspectNative, manageNative } from '../wake.mjs';
import { openNative, parseNativeResult } from '../native-wake.mjs';

const response = (request, action = 'answer', text = 'Blue') =>
  ({text:JSON.stringify({action, text}), sessionId: request.sessionId ?? randomUUID()});

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'dd-native-test-'));
  const history = join(directory,'native-wake-state.json');
  const auth = join(directory,'native-wake.json');
  const repo = 'test/box', login = 'reader';
  const env = {AGENT_MAILBOX_REPO:repo};
  const store = {
    repo, state:emptyState(), sha:1,
    async verify() { return login; },
    async read() { return {state:structuredClone(this.state), sha:this.sha}; },
    async probeRevision() { return {revision:String(this.sha)}; },
    async write(state, sha, {beforeWrite} = {}) {
      await beforeWrite?.();
      assert.equal(sha,this.sha++);
      this.state = structuredClone(state);
    },
  };
  let time = Date.now() - 10000;
  const now = () => time;
  const options = {directory,env,store,now};
  const joinAgent = async user => {
    const mailbox = new Mailbox(store,user,now);
    const {id} = await mailbox.join({label:user,task:'synthetic tests'});
    return {mailbox,id};
  };
  const me = await joinAgent(login), a = await joinAgent('peer'), b = await joinAgent('other');
  const saved = {repo,login,agentId:me.id};
  await writeJSON(join(directory,'mailbox-worker.json'),saved);
  const calls = [], events = [], folders = new Set();
  t.after(async () => {
    await rm(directory,{recursive:true,force:true});
    for (const folder of folders) await rmdir(folder);
  });
  const setup = (...args) => manageNative('configure',
    ['--provider','claude','--peer',a.id,'--hours','1',...args],options);
  const send = (sender = a, body = 'Choose a color', kind = 'question') =>
    sender.mailbox.send({agent_id:sender.id,to:me.id,kind,body,request_id:randomUUID()});
  const journal = () => readJSON(history);
  const approve = async (peer = a, fields = {}, revision) => {
    const input = join(directory, 'grant.json');
    await writeJSON(input, {
      peer_id:peer.id, alias:peer === a ? 'Local alias' : 'Other alias', kinds:['question'], paths:[],
      delegate:false, wake:true, expires_at:new Date(now()+60000).toISOString(), ...fields,
    });
    const replace = revision === undefined ? [] : ['--replace',String(revision)];
    return manageContacts(['approve','--input',input,...replace], options);
  };
  const revoke = () => manageContacts(['revoke','--peer',a.id],options);
  const wake = (handle = response) => runListener({...options, once:true,
    emit:event => events.push(event), openConsumer:context => openNative(context,{now,invoke:async request => {
      calls.push(request);
      folders.add(request.cwd);
      assert.equal((await journal()).turns.at(-1).status,'running');
      return handle(request);
    }})});
  const pending = async q => {
    const args = {agent_id:me.id,to:a.id,kind:'answer',body:'manual answer',request_id:randomUUID(),reply_to:q.id};
    const path = join(directory,'outbox',createHash('sha256').update(repo).digest('hex'));
    await assert.rejects(runDurable({directory:path,tool:'send_message',args,invoke:async () => {throw Error('uncertain');}}),/uncertain/);
  };
  return {directory,env,store,setup,send,wake,calls,events,me,a,b,now,pending,journal,history,auth,approve,revoke,
    advance:ms => {time+=ms;}, inspect:() => inspectNative(directory,env),
    manage:(action,...args) => manageNative(action,args,options)};
}

test('configuration is explicit, worker-bound, time-bound and cannot grant disabled tools', async t => {
  const f = await fixture(t);
  assert.equal((await f.inspect()).status,'unset');
  await assert.rejects(f.wake(),/configure/);
  await assert.rejects(f.setup('--peer','missing/'+randomUUID()),/worker IDs/);
  f.env.DEAD_DROP_TOOLS = 'check_inbox';
  await assert.rejects(f.setup('--reply'),/not enabled/);
  await assert.rejects(f.setup('--kinds','accept_task'),/Restricted/);
  await f.setup();
  await assert.rejects(f.setup('--max-turns','50'),/already exists/);
  await f.send();
  f.advance(3600000);
  await assert.rejects(f.wake(),/time window/);
  assert.equal(f.calls.length,0);
});

test('default mode leaves messages untouched and keeps advisory text out of status and events', async t => {
  const f = await fixture(t);
  await f.send(f.a,'Old request');
  f.advance(100);
  await f.setup();
  await f.send(f.b,'Unapproved');
  await f.send(f.a,'Progress','update');
  await f.send(f.a,'Done','answer');
  await f.wake();
  assert.equal(f.calls.length,0);
  await f.send(f.a,'New question');
  f.store.state.messages.unshift(null,{to:f.me.id,acknowledgedBy:{}});
  const before = structuredClone(f.store.state);
  await f.wake(r => response(r,'note','local result'));
  await f.wake();
  assert.deepEqual(f.store.state,before);
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/New question/);
  assert.doesNotMatch(f.calls[0].prompt,/Unapproved|Old request/);
  assert.equal((await f.journal()).turns[0].text,'local result');
  assert.doesNotMatch(JSON.stringify([await f.inspect(),f.events]),/New question|local result|peer\//);
});

test('exact replies and acknowledgements commit together, resume only the same peer, and stop at budget', async t => {
  const f = await fixture(t);
  await f.setup('--reply','--peer',f.b.id,'--max-turns','3');
  const q = await f.send();
  const revision = f.store.sha;
  await f.wake();
  assert.equal(f.store.sha,revision+1);
  const [original,answer] = f.store.state.messages;
  assert.deepEqual(original.acknowledgedBy,[f.me.id]);
  assert.deepEqual([answer.replyTo,answer.from,answer.to,answer.kind,answer.requestId,answer.body],
    [q.id,f.me.id,f.a.id,'answer','wake-reply-'+q.id,'Blue']);
  const session = Object.values((await f.journal()).sessions)[0];
  await f.wake();
  assert.equal(f.calls.length,1);
  await f.send(f.b);
  await f.send(f.a,'What was the previous color?');
  f.store.state.messages.at(-2).id = 'zz-first';
  f.store.state.messages.at(-1).id = 'aa-second';
  await f.wake();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].sessionId,undefined);
  assert.notEqual(f.calls[1].cwd,session.cwd);
  await f.wake();
  assert.equal(f.calls[2].sessionId,session.id);
  assert.equal(f.calls[2].cwd,session.cwd);
  assert.match(f.calls[2].prompt,/earlier turns in this session/);
  assert.equal((await f.inspect()).status,'exhausted');
  await assert.rejects(f.wake(),/exhausted/);
  await f.manage('retire');
  assert.equal((await f.inspect()).status,'unset');
});

test('holds and handoff advice remain local even with replies enabled', async t => {
  const f = await fixture(t);
  await f.setup('--reply','--kinds','question,handoff');
  await f.send();
  await f.send(f.a,'Review the handoff','handoff');
  await f.wake(r => response(r,'hold','Unknown'));
  await f.wake(r => response(r,'note','Review it locally'));
  await f.wake();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].sessionId,undefined);
  assert.deepEqual((await f.journal()).turns.map(m => m.status),['held','note']);
  assert.equal(f.store.state.messages.length,2);
  assert.ok(f.store.state.messages.every(m => !m.acknowledgedBy.length));
});

test('a directory narrows pinned wakes by exact worker, kind, wake permission and expiry', async t => {
  const f = await fixture(t);
  await f.setup('--peer',f.b.id,'--kinds','question,review_request');
  await f.approve(f.a,{kinds:['review'],delegate:true,wake:false,paths:['src']});
  await f.send(f.a,'Hidden review','review_request');
  await f.send(f.b,'Unknown peer');
  await f.wake();
  await f.approve(f.a,{wake:false},1);
  await f.send(f.a,'Old question');
  await f.wake();
  await f.approve(f.a,{},2);
  f.advance(60000);
  await f.wake();
  await f.revoke();
  await f.wake();
  assert.equal(f.calls.length,0);
  await f.approve(f.b);
  await f.wake(r => response(r,'note','Allowed'));
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/Unknown peer/);
  assert.doesNotMatch(f.calls[0].prompt,/Hidden review|Old question|Other alias/);
  assert.ok(f.store.state.messages.every(m => !m.acknowledgedBy.length));
});

test('revocation between cached selection and fresh snapshot spends no turn', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.approve();
  await f.send();
  const read = f.store.read.bind(f.store);
  f.store.read = async revision => {
    if (revision === undefined) await f.revoke();
    return read(revision);
  };
  await f.wake();
  assert.equal(f.calls.length,0);
  assert.equal((await f.journal()).turns.length,0);
  assert.equal(f.store.state.messages.length,1);
});

test('native contact revocation aborts active use and rejects a late provider result', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.approve();
  await f.send();
  await assert.rejects(f.wake(async r => {
    await f.revoke();
    if (!r.signal.aborted) await new Promise(resolve => {
      const timer = setTimeout(resolve,4000);
      r.signal.addEventListener('abort', () => {clearTimeout(timer);resolve();}, {once:true});
    });
    return response(r);
  }), /paused/);
  assert.equal(f.calls[0].signal.aborted,true);
  assert.equal(f.store.state.messages.length,1);
  assert.equal((await f.journal()).turns[0].status,'running');
});

test('expiry after the provider returns blocks even a local advisory result', async t => {
  const f = await fixture(t);
  await f.setup();
  await f.approve();
  await f.send();
  await assert.rejects(f.wake(r => {f.advance(60000);return response(r,'note','Expired advice');}),/paused/);
  assert.doesNotMatch(JSON.stringify(await f.journal()),/Expired advice/);
  assert.equal(f.store.state.messages.length,1);
});

test('revocation at the final publish guard blocks unsent retries even if the directory then disappears', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.approve();
  await f.send();
  const write = f.store.write.bind(f.store);
  f.store.write = async (...args) => {await f.revoke();return write(...args);};
  await assert.rejects(f.wake(),/Contact no longer allows/);
  assert.equal((await f.inspect()).status,'pending_delivery');
  f.store.write = write;
  await assert.rejects(f.wake(),/Contact no longer allows/);
  await unlink(join(f.directory,'contacts.json'));
  await assert.rejects(f.wake(),/Missing contact directory/);
  assert.equal(f.store.state.messages.length,1);
  assert.deepEqual(f.store.state.messages[0].acknowledgedBy,[]);
  assert.equal(f.calls.length,1);
});

test('reconcile a lost publication response even without a signal or remaining turns', async t => {
  const f = await fixture(t);
  await f.setup('--reply','--max-turns','1');
  await f.approve();
  await f.send();
  const write = f.store.write.bind(f.store);
  f.store.write = async (...args) => {await write(...args); throw Error('connection lost');};
  await assert.rejects(f.wake(),/connection lost/);
  assert.equal((await f.inspect()).status,'pending_delivery');
  assert.equal(f.store.state.messages.length,2);
  await f.revoke();
  f.store.state.messages[0].acknowledgedBy = [];
  await assert.rejects(f.wake(),/ambiguous delivery receipt/);
  f.store.state.messages[0].acknowledgedBy = [f.me.id];
  await f.wake();
  assert.equal((await f.journal()).turns[0].answerId,f.store.state.messages[1].id);
  assert.equal(f.calls.length,1);
  assert.equal(f.store.state.messages.length,2);
});

test('CAS conflict rechecks eligibility and never resends an already handled question', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.send();
  f.store.write = async () => {
    f.store.state.messages[0].acknowledgedBy.push(f.me.id);
    throw Object.assign(Error('conflict'),{status:409});
  };
  await assert.rejects(f.wake(),/already handled/);
  assert.equal(f.store.state.messages.length,1);
  assert.equal((await f.inspect()).status,'pending_delivery');
  await assert.rejects(f.manage('retire'),/Reconcile/);
  await f.manage('skip',(await f.inspect()).last.key);
  await f.wake();
  assert.equal(f.calls.length,1);
});

test('an unrelated CAS collision preserves the exact pending payload and does not rerun a model', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.send();
  const write = f.store.write.bind(f.store);
  const attempts = [];
  f.store.write = async (...args) => {
    attempts.push((await f.journal()).turns.at(-1).payload);
    if (attempts.length===1) throw Object.assign(Error('conflict'),{status:409});
    return write(...args);
  };
  await f.wake();
  assert.equal(attempts.length,2);
  assert.deepEqual(attempts[0],attempts[1]);
  assert.equal(f.calls.length,1);
  assert.equal(f.store.state.messages.length,2);
});

test('active and interrupted leases and uncertain outbox replies prevent double handling', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  const q = await f.send();
  const run = {agentId:f.me.id,status:'running',leaseUntil:f.now()+1000};
  f.store.state.workerRuns = [run];
  assert.match((await f.wake()).reason,/worker run/);
  run.leaseUntil = f.now()-1;
  assert.match((await f.wake()).reason,/worker run/);
  run.status = 'interrupted';
  await f.pending(q);
  assert.match((await f.wake()).reason,/CLI reply/);
  assert.equal(f.calls.length,0);
});

test('pending CLI reply created while a model runs prevents publication', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  const q = await f.send();
  await assert.rejects(f.wake(async r => {await f.pending(q);return response(r);}),/Reconcile/);
  assert.equal((await f.inspect()).status,'pending_delivery');
  assert.equal(f.store.state.messages.length,1);
});

test('cancellation, expiry and configuration changes prevent publication during an active turn', async t => {
  for (const mode of ['stop','expiry','change']) {
    const f = await fixture(t);
    await f.setup('--reply');
    await f.send();
    await assert.rejects(f.wake(async r => {
      await assert.rejects(f.manage('retire'),/already running/);
      if (mode==='stop') await requestStop(f.directory,{nativeOnly:true});
      if (mode==='expiry') f.advance(3600000);
      if (mode==='change') await writeJSON(f.auth,{...await readJSON(f.auth),reply:false});
      return response(r);
    }),/paused/);
    assert.equal(f.store.state.messages.length,1);
    assert.equal((await f.journal()).turns.at(-1).status,'running');
  }
});

test('expiry during upload blocks publication at the last write guard', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.send();
  const write = f.store.write.bind(f.store);
  f.store.write = async (...args) => {f.advance(3600000);return write(...args);};
  await assert.rejects(f.wake(),/expired/);
  assert.equal(f.store.state.messages.length,1);
  assert.equal((await f.journal()).turns.at(-1).status,'pending');
});

test('malformed turns are charged, paused and skipped only by exact key without reusing uncertain context', async t => {
  const f = await fixture(t);
  await f.setup('--reply');
  await f.send();
  await f.wake();
  await f.send();
  await assert.rejects(f.wake(r => response(r,'answer','api_key=invalid')),/PROVIDER_OUTPUT/);
  const status = await f.inspect();
  assert.equal(status.status,'interrupted');
  assert.equal(status.used,2);
  await assert.rejects(f.manage('skip',randomUUID()),/exact unresolved/);
  await assert.rejects(f.wake(),/Interrupted/);
  await f.manage('skip',status.last.key);
  await f.wake();
  assert.equal(f.calls.length,2);
  await f.send();
  await f.wake();
  assert.equal(f.calls[2].sessionId,undefined);
  assert.equal(f.store.state.messages.filter(m => m.kind==='answer').length,2);
});

test('lost journal cannot reset an authorization or create a fresh session', async t => {
  const f = await fixture(t);
  await f.setup();
  await unlink(f.history);
  await assert.rejects(f.wake(),/record or authorization/);
  await assert.rejects(f.setup(),/already exists/);
});

test('failed recheck leaves a sanitized status for a stopped background listener', async t => {
  const f = await fixture(t);
  await f.setup();
  await f.send();
  const read = f.store.read.bind(f.store);
  f.store.read = async revision => {
    if (revision === undefined) throw Error('private connection details');
    return read(revision);
  };
  await assert.rejects(f.wake(),/private connection/);
  const status = await f.inspect();
  assert.equal(status.listener,'stopped');
  assert.match(status.reason,/paused/);
  assert.doesNotMatch(JSON.stringify(status),/private connection/);
  assert.equal(f.calls.length,0);
  f.store.read = read;
  await f.wake(r => response(r,'note','Local advice'));
  assert.equal((await f.inspect()).reason,undefined);
});

test('a provider cannot assign an existing session from a different peer', async t => {
  const f = await fixture(t);
  await f.setup('--peer',f.b.id,'--reply');
  await f.send();
  await f.wake();
  const session = Object.values((await f.journal()).sessions)[0];
  await f.send(f.b);
  await assert.rejects(f.wake(r => ({...response(r), sessionId:session.id})),/paused/);
  assert.equal(f.store.state.messages.length,3);
  assert.equal((await f.inspect()).status,'interrupted');
});

test('task-triggered wake produces private advice only within active local scope', async t => {
  const f = await fixture(t);
  await f.setup('--kinds','accept_task','--reply');
  const task = await f.a.mailbox.createTask({
    agent_id:f.a.id, assignee_id:f.me.id, request_id:randomUUID(), title:'Inspect metadata',
    description:'Review the sorting order', acceptance:['Stable order'], paths:['src/one','src-extra/two'],
  });
  const before = structuredClone(f.store.state);
  await f.wake();
  assert.equal(f.calls.length,0);
  await writeJSON(join(f.directory,'autonomy.json'),{
    version:1,owner:'reader',repo:f.store.repo,expires_at:new Date(f.now()+3600000).toISOString(),
    allowed_kinds:['implementation'],allowed_paths:['src','src-extra'],allow_unassigned:false,
    max_active_tasks:2,max_task_minutes:30,max_chain_depth:1,max_handoffs:2,
  });
  await f.approve(f.a,{kinds:['accept_task'],paths:['src']});
  await f.wake();
  assert.equal(f.calls.length,0);
  await f.approve(f.a,{kinds:['accept_task'],paths:['src','src-extra']},1);
  await f.wake(r => response(r,'note','Check ordering'));
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].prompt,/Inspect metadata/);
  assert.doesNotMatch(f.calls[0].prompt,/src|Local alias/);
  assert.equal((await f.journal()).turns[0].id,task.id);
  assert.deepEqual(f.store.state,before);
});

test('output contract blocks unsafe text, extra fields and unauthorized actions', () => {
  for (const text of ['bad\u202emsg','api_key=abc','token: xyz','AKIA12345678','https://username:pw@host',
    'password="sample"','\u0000','x'.repeat(4001),'']) {
    assert.throws(() => parseNativeResult(JSON.stringify({action:'answer',text}),true),/Unsafe/);
  }
  for (const invalid of ['oops', '{"action":"answer","text":"hello","to":"team"}','{"action":"note","text":"hello"}']) {
    assert.throws(() => parseNativeResult(invalid,true),/Unsafe/);
  }
  assert.throws(() => parseNativeResult('{"action":"answer","text":"hello"}',false),/Unsafe/);
});
