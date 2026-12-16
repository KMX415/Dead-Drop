import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { guardedInvoke, parseCliArgs } from '../cli.mjs';
import { emptyState } from '../github.mjs';
import { Mailbox } from '../mailbox.mjs';
import { hasPendingReply, replayOutbox, runDurable } from '../outbox.mjs';

const repo = 'example/synthetic-room-tests';
const agentId = 'operator/' + randomUUID();
const peer = 'reviewer/' + randomUUID();
const source = fileURLToPath(new URL('../',import.meta.url));
const request = title => ({agent_id:agentId,title,objective:'Independent work',completion:'Reviewed',
  participant_ids:[peer],request_id:title});
const run = promisify(execFile);
const legacy = ['check_inbox','send_message','acknowledge_message'];

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(),'dd-room-boundaries-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}

function mailbox() {
  const store = {
    repo, state:emptyState(), revision:0,
    async read() {return {state:structuredClone(this.state),sha:this.revision};},
    async write(state,sha) {
      assert.equal(sha,this.revision++);
      this.state = structuredClone(state);
    },
  };
  for (const id of [agentId,peer]) store.state.agents[id] = {id,owner:id.split('/')[0]};
  return new Mailbox(store,'operator');
}

const restricted = (box,allowedTools) => guardedInvoke(box,{unattended:true,agentId,allowedTools});

test('restricted CLI keeps the original inbox available and requires both permissions for a room',async () => {
  const box = mailbox();
  const room = await box.createRoom(request('Review'));
  const root = restricted(box,legacy);
  const discovery = restricted(box,['list_rooms']);
  const scoped = restricted(box,[...legacy,'list_rooms']);
  const args = {agent_id:agentId,room_id:room.id};
  const send = {to:peer,kind:'question',request_id:'test',body:'Room question',...args};
  const previous = box.store.revision;
  assert.throws(() => root('check_inbox',args),/list_rooms/);
  assert.throws(() => root('send_message',send),/list_rooms/);
  assert.throws(() => discovery('send_message',send),/not enabled/);
  assert.throws(() => scoped('get_room_context',args),/not enabled/);
  assert.throws(() => scoped('check_inbox',{...args,agent_id:peer}),/override/);
  assert.equal(box.store.revision,previous);
  await scoped('send_message',send);
  const existing = await root('send_message',{agent_id:agentId,to:peer,request_id:'test',body:'Legacy question'});
  assert.equal((await discovery('list_rooms',{agent_id:agentId})).rooms[0].id,room.id);
  assert.deepEqual((await root('check_inbox',{agent_id:agentId})).messages,[]);
  assert.deepEqual(box.store.state.messages.map(m => m.id),[existing.id]);
  assert.equal(box.store.state.rooms[0].messages.length,1);
});

test('lost responses replay the same room payload once, even with identical keys at the root and in a sibling',async t => {
  const directory = await temporary(t);
  const box = mailbox();
  const a = await box.createRoom(request('One')), b = await box.createRoom(request('Two'));
  const invoke = restricted(box,['list_rooms','send_message']);
  const tool = 'send_message';
  const send = args => runDurable({directory,tool,invoke,args});
  const original = {agent_id:agentId,to:peer,kind:'question',body:'Default',request_id:'shared'};
  const first = {...original,room_id:a.id,body:'First'};
  const sibling = {...original,room_id:b.id,body:'Second'};
  await send(original);
  const legacyKey = createHash('sha256').update(JSON.stringify({agentId,requestId:'shared',target:null,tool})).digest('hex');
  assert.ok((await readdir(directory)).includes(legacyKey+'.done'));
  let committed;
  await assert.rejects(runDurable({directory,tool,args:first,invoke:async (name,args) => {
    committed = await invoke(name,args);
    throw new Error('Response lost');
  }}),/Response lost/);
  await send(sibling);
  await assert.rejects(send({...first,body:'Replaced'}),/different content/);
  const previous = box.store.revision;
  const denied = await replayOutbox({directory,agentId,invoke:restricted(box,legacy)});
  assert.deepEqual(denied.operations.map(op => op.status),['pending']);
  const replay = await replayOutbox({directory,agentId,invoke});
  assert.deepEqual(replay.operations.map(op => op.status),['delivered']);
  assert.equal((await send(first)).id,committed.id);
  assert.equal(box.store.revision,previous);
  assert.deepEqual((await replayOutbox({directory,agentId,invoke})).operations,[]);
  assert.deepEqual(box.store.state.rooms.map(r => r.messages.map(m => m.body)),[['First'],['Second']]);
  assert.deepEqual(box.store.state.messages.map(m => m.body),['Default']);
});

test('pending replies and receipt digests belong to the exact room, even with the same target and reply key',async t => {
  const directory = await temporary(t);
  const left = randomUUID(), right = randomUUID(), question = randomUUID();
  const tool = 'send_message';
  const args = {agent_id:agentId,to:peer,kind:'answer',reply_to:question,
    request_id:'wake-reply-'+question,body:'Same answer'};
  const pending = roomId => hasPendingReply(directory,agentId,question,roomId);
  const send = (room_id,invoke) => runDurable({directory,tool,args:{...args,room_id},invoke});
  await assert.rejects(send(left,async () => {throw Error('Disconnected');}),/Disconnected/);
  await send(right,async () => {});
  assert.equal(await pending(left),true);
  assert.equal(await pending(right),false);
  assert.equal(await pending(),false);
  const files = await readdir(directory);
  const receipt = files.find(f => f.endsWith('.done'));
  const missing = files.find(f => f.endsWith('.json') && !files.includes(f.replace('.json','.done')));
  await copyFile(join(directory,receipt),join(directory,missing.replace('.json','.done')));
  await assert.rejects(pending(left),/delivery marker/);
  let calls = 0;
  await assert.rejects(replayOutbox({directory,agentId,invoke:async () => calls++}),/delivery marker/);
  assert.equal(calls,0);
});

test('actual CLI reaches each room operation using only a saved synthetic identity and offline store', {timeout:30000},async t => {
  const dir = await temporary(t);
  // The CLI resolves runtime relative to its own file. Copy source only and
  // replace GitHub access in the isolated process before loading that CLI.
  for (const file of await readdir(source)) {
    if (file.endsWith('.mjs')) await copyFile(join(source,file),join(dir,file));
  }
  await mkdir(join(dir,'runtime'));
  await writeFile(join(dir,'state.json'),JSON.stringify(mailbox().store.state));
  await writeFile(join(dir,'offline.mjs'),[
    "import { GitHubStore } from './github.mjs';",
    "import { readFile,writeFile } from 'node:fs/promises';",
    "GitHubStore.prototype.api = async () => { throw Error('Unexpected GitHub request'); };",
    "GitHubStore.prototype.verify = async () => 'operator';",
    "GitHubStore.prototype.read = async () => ({state:JSON.parse(await readFile('state.json','utf8'))});",
    "GitHubStore.prototype.write = async state => writeFile('state.json',JSON.stringify(state));",
  ].join('\n'));
  const cli = async (name,args,subset) => {
    const env = {AGENT_MAILBOX_REPO:repo,PATH:'',...(subset && {DEAD_DROP_TOOLS:subset.join(',')})};
    await writeFile(join(dir,'input.json'),JSON.stringify(args));
    const {stdout} = await run(process.execPath,['--import','./offline.mjs','cli.mjs',name,'--input','input.json'],
      {cwd:dir,env,windowsHide:true,timeout:10000});
    return JSON.parse(stdout);
  };
  for (const name of ['create_room','list_rooms','get_room_context','close_room']) {
    assert.equal(parseCliArgs([name,'--input','input.json']).unattended,true);
  }
  await assert.rejects(cli('list_rooms',{}),/existing saved worker/);
  await assert.rejects(cli('check_inbox',{room_id:randomUUID()}),/existing saved worker/);
  await writeFile(join(dir,'runtime','mailbox-worker.json'),JSON.stringify({repo,login:'operator',agentId}));
  const room = await cli('create_room',request('Offline'));
  const target = {room_id:room.id};
  await assert.rejects(cli('check_inbox',target,legacy),/list_rooms/);
  await assert.rejects(cli('check_inbox',{...target,agent_id:peer}),/override/);
  await cli('send_message',{...target,request_id:'ask',to:peer,kind:'question',body:'Offline question'},
    ['send_message','list_rooms']);
  const context = await cli('get_room_context',target,['list_rooms','get_room_context']);
  assert.deepEqual(context.messages.map(m => m.body),['Offline question']);
  const [current] = (await cli('list_rooms',{})).rooms;
  const close = {...target,expected_revision:current.revision,request_id:'close',summary:'Done'};
  assert.equal((await cli('close_room',close)).status,'closed');
  assert.equal((await cli('close_room',close)).revision,current.revision+1);
  const data = JSON.parse(await readFile(join(dir,'state.json'),'utf8'));
  assert.deepEqual(data.messages,[]);
  assert.equal(data.rooms[0].messages.length,1);
});

test('stdio MCP advertises room fields only on room-aware connections and rejects hidden calls before authentication',
  {timeout:30000},async () => {
  for (const subset of [[...legacy,'get_room_context','close_room'],[...legacy,'list_rooms','get_room_context'],null]) {
    const client = new Client({name:'room-schema-test',version:'1.0'});
    try {
      const env = {AGENT_MAILBOX_REPO:repo,PATH:'',...(subset && {DEAD_DROP_TOOLS:subset.join(',')})};
      await client.connect(new StdioClientTransport({command:process.execPath,args:[join(source,'server.mjs')],env}));
      const listed = (await client.listTools()).tools;
      const find = name => listed.find(tool => tool.name===name);
      const aware = !subset || subset.includes('list_rooms');
      for (const name of legacy) {
        const schema = find(name).inputSchema;
        assert.equal(Object.hasOwn(schema.properties,'room_id'),aware);
        assert.equal(schema.required.includes('room_id'),false);
      }
      if (!aware) {
        assert.deepEqual(listed.map(tool => tool.name).sort(),[...legacy].sort());
        for (const name of ['check_inbox','get_room_context','close_room']) {
          const result = await client.callTool({name,arguments:{room_id:randomUUID(),agent_id:agentId}});
          assert.equal(result.isError,true);
          assert.match(result.content[0].text,/list_rooms/);
        }
      } else {
        assert.equal(find('list_rooms').annotations.readOnlyHint,true);
        assert.equal(find('get_room_context').annotations.readOnlyHint,true);
        assert.ok(find('get_room_context').inputSchema.required.includes('room_id'));
        if (subset) assert.equal(find('create_room'),undefined);
        else {
          assert.equal(find('create_room').annotations.readOnlyHint,false);
          assert.ok(find('create_room').inputSchema.required.includes('participant_ids'));
          assert.equal(find('close_room').annotations.readOnlyHint,false);
          assert.ok(find('close_room').inputSchema.required.includes('expected_revision'));
          assert.equal(find('claim_work').inputSchema.properties.room_id,undefined);
          assert.equal(find('save_checkpoint').inputSchema.properties.room_id.type,'string');
        }
      }
    } finally {
      await client.close();
    }
  }
});
