import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseNativeOptions, validateNativeConfig } from '../native-config.mjs';
import { invokeProvider, providerAvailability } from '../native-provider.mjs';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { writeJSON } from '../listener-state.mjs';
import { runListener } from '../listener.mjs';
import { openNative } from '../native-wake.mjs';
import { checkProvider, inspectNative, manageNative } from '../wake.mjs';
import { run } from '../github.mjs';

const repo = 'test/mailbox';
const saved = {repo,login:'a',agentId:'a/' + randomUUID()};
const peer = 'b/' + randomUUID();
const opts = ['--provider','hermes','--peer',peer,'--hours','1'];
const access = '--acknowledge-hermes-access';
const env = {AGENT_MAILBOX_REPO:repo,DEAD_DROP_HERMES_KEY:randomUUID()};
const parse = (args,vars = env) => parseNativeOptions(saved,args,Date.now(),undefined,vars);

test('gateway approval binds exact port and key, with no arbitrary routes or secrets in settings', async () => {
  assert.throws(() => parse(opts),/acknowledge-hermes/);
  for (const key of [undefined,'short',randomUUID()+'\n',' '+randomUUID()]) {
    assert.throws(() => parse([...opts,access],{DEAD_DROP_HERMES_KEY:key}),/DEAD_DROP_HERMES_KEY/);
  }
  for (const port of ['-1','443','1023','65536','12.34','8642/other','127.0.0.1']) {
    assert.throws(() => parse([...opts,access,'--hermes-port',port]));
  }
  const config = parse([...opts,access]);
  assert.equal(config.hermesPort,8642);
  assert.ok(!JSON.stringify(config).includes(env.DEAD_DROP_HERMES_KEY));
  for (const change of [{url:'https://example.com'},{provider:'claude'},{hermesPort:'8642'},
    {acknowledgeHermesAccess:false},{hermesKeyHash:null}]) {
    assert.throws(() => validateNativeConfig({...config,...change},saved));
  }
  assert.equal(await providerAvailability('hermes',config,env),'available');
  assert.equal(await providerAvailability('hermes',config,{DEAD_DROP_HERMES_KEY:randomUUID()}),'missing_key');
});

async function fixture(t) {
  const state = {posts:[],calls:[],counts:new Map()};
  const server = createServer(async (req,res) => {
    const send = (data,status=200,headers={}) => {
      res.writeHead(status,{'Content-Type':'application/json',...headers});
      res.end(JSON.stringify(data));
    };
    state.calls.push(req.url);
    if (state.redirect) return send({},302,{location:'/elsewhere'});
    if (!state.open && req.headers.authorization !== 'Bearer '+env.DEAD_DROP_HERMES_KEY) return send({},401);
    if (req.url === '/v1/toolsets') {
      if (state.hang) return;
      return send({object:'list',platform:'api_server',data:[{name:'shell',enabled:!!state.tool}]});
    }
    if (req.url.startsWith('/api/sessions/')) {
      const id = req.url.split('/').at(-1);
      return send({object:'hermes.session',session:{id,message_count:state.counts.get(id),tool_call_count:0,...state.session}});
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return send({},404);
    let body = '';
    for await (const chunk of req) body += chunk;
    const id = req.headers['x-hermes-session-id'];
    state.posts.push({id,body:JSON.parse(body),key:req.headers['idempotency-key']});
    state.counts.set(id,(state.counts.get(id) ?? 0) + 2);
    const message = {role:'assistant',content:'{"action":"answer","text":"green"}',...state.message};
    send({object:'chat.completion',choices:[{finish_reason:'stop',message,...state.choice}],...state.data},
      200,{'X-Hermes-Session-Id':state.echo ?? id});
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => {server.closeAllConnections(); server.close();});
  const args = [...opts,access,'--hermes-port',String(server.address().port)];
  const config = parse(args);
  const ask = patch => invokeProvider({provider:'hermes',config,env,prompt:'test',...patch});
  return {state,ask,args,config};
}

test('only the selected prompt goes to Hermes, with isolated, persistent session IDs', async t => {
  const {state,ask} = await fixture(t);
  const first = await ask();
  assert.equal(first.text,'{"action":"answer","text":"green"}');
  const sessionId = first.sessionId;
  const next = await ask({sessionId,messageCount:first.messageCount});
  assert.deepEqual(next,{...first,messageCount:4});
  assert.notEqual((await ask()).sessionId,first.sessionId);
  assert.deepEqual(state.posts[0].body,{model:'hermes-agent',stream:false,messages:[{role:'user',content:'test'}]});
  assert.equal(new Set(state.posts.map(p=>p.key)).size,3);
  assert.equal(state.posts[1].id,first.sessionId);
  for (const message_count of [0,6]) {
    state.session = {message_count};
    await assert.rejects(ask({sessionId,messageCount:next.messageCount}),{code:'PROVIDER_SESSION'});
  }
  assert.equal(state.posts.length,3);
});

test('failed preflight never sends prompts or follows redirects', async t => {
  const {state,ask} = await fixture(t);
  await assert.rejects(ask({env:{}}),{code:'PROVIDER_AUTH'});
  await assert.rejects(ask({sessionId:'../../elsewhere'}),{code:'PROVIDER_INPUT'});
  assert.deepEqual(state.calls,[]);
  state.redirect = true;
  await assert.rejects(ask(),{code:'PROVIDER_UNAVAILABLE'});
  assert.deepEqual(state.calls,['/v1/toolsets']);
  state.redirect = false;
  state.open = true;
  await assert.rejects(ask(),{code:'PROVIDER_ACCESS'});
  state.open = false;
  state.tool = true;
  await assert.rejects(ask(),{code:'PROVIDER_TOOL'});
  state.hang = true;
  await assert.rejects(ask({timeoutMs:80}),{code:'PROVIDER_TIMEOUT'});
  await assert.rejects(ask({signal:AbortSignal.abort()}),{code:'PROVIDER_ABORTED'});
  assert.equal(state.posts.length,0);
});

test('rejects ambiguous replies, partial answers, tool calls and unverified transcripts', async t => {
  const {state,ask} = await fixture(t);
  for (const [field,value,reason] of [
    ['echo',randomUUID(),'SESSION'], ['data',{choices:[]},'OUTPUT'], ['data',{hermes:{completed:false}},'OUTPUT'],
    ['data',{hermes:{error_code:'agent_error'}},'OUTPUT'], ['choice',{finish_reason:'length'},'OUTPUT'],
    ['message',{tool_calls:[{}]},'TOOL'], ['message',{role:'user'},'OUTPUT'],
    ['message',{content:env.DEAD_DROP_HERMES_KEY},'OUTPUT'], ['message',{content:'x'.repeat(1000001)},'OUTPUT'],
    ['session',{id:randomUUID()},'SESSION'], ['session',{tool_call_count:1},'TOOL'], ['session',{message_count:5},'SESSION'],
  ]) {
    state[field] = value;
    await assert.rejects(ask(),{code:'PROVIDER_'+reason});
    delete state[field];
  }
});

test('full wake flow preserves unread work and budget on preflight failure, never replays uncertain submissions', async t => {
  const {state, args} = await fixture(t);
  const directory = await mkdtemp(join(tmpdir(),'dd-gateway-'));
  t.after(() => rm(directory,{recursive:true,force:true}));
  const store = {
    repo,state:emptyState(), sha:0,
    async verify() { return saved.login; },
    async probeRevision() { return {revision:String(this.sha)}; },
    async read() { return {state:structuredClone(this.state),sha:this.sha}; },
    async write(data,sha,{beforeWrite}={}) { await beforeWrite?.(); assert.equal(sha,this.sha++); this.state=data; },
  };
  const m = new Mailbox(store,'b');
  for (const id of [saved.agentId,peer]) store.state.agents[id]={id,owner:id.split('/')[0]};
  const options = {env,store,directory};
  await writeJSON(join(directory,'mailbox-worker.json'),saved);
  await manageNative('configure',[...args,'--reply','--max-turns','3'],options);
  const status = () => inspectNative(directory,env);
  const run = () => runListener({...options,once:true,emit:()=>{},openConsumer:openNative});
  const send = () => m.send({agent_id:peer,to:saved.agentId,kind:'question',body:'Color?',request_id:randomUUID()});
  const first = await send();
  assert.equal((await checkProvider(directory,env)).check,'gateway_authenticated');
  assert.equal(state.posts.length,0);
  state.tool = true;
  await assert.rejects(run(),/No model request sent/);
  assert.equal((await status()).used,0);
  assert.equal(store.state.messages.length,1);
  state.tool = false;
  await run();
  await run();
  assert.equal(state.posts.length,1);
  assert.equal(store.state.messages.filter(m=>m.replyTo===first.id).length,1);
  assert.deepEqual(store.state.messages[0].acknowledgedBy,[saved.agentId]);
  const second = await send();
  state.echo = randomUUID();
  await assert.rejects(run(),/PROVIDER_SESSION/);
  await assert.rejects(run(),/Interrupted/);
  assert.equal(state.posts.length,2);
  assert.equal((await status()).used,2);
  assert.equal((await status()).status,'interrupted');
  assert.equal(store.state.messages.filter(m=>m.replyTo===second.id).length,0);
  await manageNative('skip',[(await status()).last.key],options);
  delete state.echo;
  const key = env.DEAD_DROP_HERMES_KEY;
  state.message = {content:'{"action":"answer","text":"\\u00'+key.charCodeAt(0).toString(16)+key.slice(1)+'"}'};
  assert.equal(JSON.parse(state.message.content).text,key);
  const third = await send();
  await assert.rejects(run(),/PROVIDER_OUTPUT/);
  assert.equal(store.state.messages.filter(m=>m.replyTo===third.id).length,0);
  for (const name of ['native-wake.json','native-wake-state.json','listener-state.json']) {
    assert.ok(!(await readFile(join(directory,name),'utf8')).includes(env.DEAD_DROP_HERMES_KEY));
  }
});

test('GitHub subprocesses never inherit the gateway credential', async () => {
  const old = process.env.DEAD_DROP_HERMES_KEY;
  try {
    process.env.DEAD_DROP_HERMES_KEY = randomUUID();
    assert.equal(await run(process.execPath,['-e','process.stdout.write(String("DEAD_DROP_HERMES_KEY" in process.env))']), 'false');
  } finally {
    if (old === undefined) delete process.env.DEAD_DROP_HERMES_KEY;
    else process.env.DEAD_DROP_HERMES_KEY = old;
  }
});
