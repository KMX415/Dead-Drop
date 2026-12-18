import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runConnect} from '../../connect.mjs';
import {emptyState} from '../../github.mjs';
import {manageInvite} from '../../invite.mjs';
import {Mailbox} from '../../mailbox.mjs';
import {runDurable} from '../../outbox.mjs';
import {decodeSnapshot, encodeSnapshot} from '../../segmented-storage.mjs';
import {call} from '../../tools.mjs';

// Persist a different local identity on each side of one synthetic mailbox.
// Round-trip the selected storage format on every write, including acceptance.
export async function fixture(t,version,recipient) {
  const root=await mkdtemp(join(tmpdir(),'dd-connect-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const repo='example/private';
  let time=Date.parse('2030-01-01T00:00:00Z'),revision=0;
  let state={...emptyState(),version};
  const now=()=>time;
  async function actor(role,login) {
    const directory=join(root,role);
    await mkdir(directory);
    const store={
      repo,verify:async()=>login,
      async read(){return {state:structuredClone(state),sha:revision};},
      async write(next,sha,{beforeWrite}={}) {
        await beforeWrite?.();
        assert.equal(next.version,version);
        let stored;
        if (version===2) {
          const {manifest,nodes}=encodeSnapshot(next);
          stored=await decodeSnapshot(manifest,key=>nodes.get(key));
        } else stored=JSON.parse(JSON.stringify(next));
        // Both workers can read a revision before either writes. Check it after
        // async encoding and commit atomically, like the GitHub store.
        if (sha!==revision) throw Object.assign(new Error('Stale mailbox revision'),{status:409});
        state=stored;
        revision++;
      },
    };
    const options={directory,store,env:{},now,availability:async()=>'unavailable'};
    return {directory,role,login,options,box:new Mailbox(store,login,now)};
  }
  const a=await actor('inviter','alice'), b=await actor('recipient',recipient);
  a.id=(await a.box.join({label:'Sender',task:'Isolated connection'})).id;
  await writeFile(join(a.directory,'config.json'),JSON.stringify({repo}));
  await writeFile(join(a.directory,'mailbox-worker.json'),JSON.stringify({repo,login:a.login,agentId:a.id}));
  const other=await a.box.join({label:'Unrelated private worker',task:'Unrelated private task'});
  await call(a.box,'send_message',{agent_id:other.id,to:a.id,kind:'question',
    request_id:'other-message',body:'Unrelated private content'});
  const {locator,digest}=await call(a.box,'create_invitation',{agent_id:a.id,recipient,
    request_id:'connect-test',project:'Example',scope:'Review documentation',kinds:['review'],
    paths:['docs'],expires_at:new Date(time+3600000).toISOString()});

  async function accept() {
    const inspected=await manageInvite(['inspect',locator],b.options);
    assert.equal(inspected.invitation.digest,digest);
    const result=await manageInvite(['accept',locator,'--confirm',digest],b.options);
    b.id=result.worker.agentId;
    assert.notEqual(b.id,a.id);
    assert.equal(result.peerId,a.id);
  }
  async function localFiles() {
    const entries=await readdir(root,{recursive:true,withFileTypes:true});
    const files=await Promise.all(entries.map(async entry=>{
      const path=join(entry.parentPath,entry.name);
      return [path,entry.isDirectory()?null:await readFile(path,'utf8')];
    }));
    return files.sort(([a],[b])=>a.localeCompare(b));
  }
  async function check(status) {
    const before=revision,files=await localFiles();
    const views=[];
    for(const [worker,peer] of [[a,b],[b,a]]) {
      const view=await runConnect(['--invite',locator,'--json'],worker.options);
      assert.equal(view.role,worker.role);
      assert.equal(view.storageVersion,version);
      assert.equal(view.status,status??(worker===a?'waiting_for_acceptance':'needs_acceptance'));
      if(!status)assert.deepEqual(view.actions,[]);
      if(peer.id)assert.equal(view.peerId,peer.id);
      assert.doesNotMatch(JSON.stringify(view),/Unrelated private/);
      assert.ok(!JSON.stringify(view).includes(other.id));
      views.push(view);
    }
    assert.equal(revision,before,'connection checks cannot write to the mailbox');
    assert.deepEqual(await localFiles(),files,'connection checks cannot change either checkout');
    return views;
  }
  return {a,b,accept,check,locator,localFiles,snapshot:()=>structuredClone(state),revision:()=>revision,
    messages:()=>state.messages,advance:()=>{time+=1000;}};
}

// Simulate the operator approving just the generated CLI input. No hand-edited IDs.
export async function apply(worker,action) {
  const {tool,input}=action;
  assert.equal(input.agent_id,worker.id);
  const args=input;
  const invoke=(name,payload)=>call(worker.box,name,payload);
  if (tool==='send_message')return runDurable({directory:join(worker.directory,'outbox'),tool,args,invoke});
  assert.equal(tool,'acknowledge_message');
  return invoke(tool,args);
}
