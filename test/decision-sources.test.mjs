import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,relative} from 'node:path';
import {addSource,decisionSources,DecisionSourceError,removeSource,verifySource} from '../decision-sources.mjs';

const save=(file,value)=>writeFile(file,JSON.stringify(value));
const failed=(promise,pattern=/./)=>assert.rejects(promise,error=>{
  assert.ok(error instanceof DecisionSourceError);
  assert.match(error.message,pattern);
  assert.doesNotMatch(error.message,/private-|canary|[a-f0-9]{8}-|[a-f0-9]{64}|ENOENT/i);
  return true;
});
async function setup(t) {
  const folder=await realpath(await mkdtemp(join(tmpdir(),'private-dd-canary-')));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const create=async(name,repo='example/private-team',login='canary')=>{
    const root=join(folder,name),directory=join(root,'runtime');
    await mkdir(directory,{recursive:true});
    const worker={repo,login,agentId:login+'/'+randomUUID()};
    const config=join(directory,'config.json'),identity=join(directory,'mailbox-worker.json');
    await save(config,{repo});
    await save(identity,worker);
    return {root,directory,config,identity,worker};
  };
  const home=await create('Home'),one=await create('Peer One'),two=await create('Other','example/private-other','other');
  const options={directory:home.directory,env:{AGENT_MAILBOX_REPO:home.worker.repo,GH_TOKEN:'canary'}};
  const file=join(home.directory,'decision-sources.json');
  return {folder,home,one,two,options,file,create};
}

test('home is implicit and reads never install a worker, scan peers or create a registry',async t=>{
  const {home,options}=await setup(t);
  const [here,...rest]=await decisionSources(options);
  assert.equal(rest.length,0);
  assert.equal(here.name,'here');
  assert.equal(here.directory,home.directory);
  assert.match(here.binding,/^[a-f0-9]{64}$/);
  assert.deepEqual(await verifySource(here,options.env),{directory:home.directory,env:{AGENT_MAILBOX_REPO:home.worker.repo}});
  assert.deepEqual((await readdir(home.directory)).sort(),['config.json','mailbox-worker.json']);
  await unlink(home.config);
  assert.deepEqual(await decisionSources(options),[here]);
  await failed(decisionSources({...options,env:{}}),/configured local/);
  await writeFile(home.config,'{canary');
  await failed(decisionSources(options),/configured local/);
  await unlink(home.identity);
  await failed(decisionSources(options),/configured local/);
});

test('relative links persist canonical absolute runtime paths and inherit no mailbox override or secrets',async t=>{
  const {one,two,options,file}=await setup(t);
  // A relative path cannot span drives on Windows. In that case Node returns an absolute path.
  assert.equal(await addSource('Peer_1',relative(process.cwd(),one.root),options),'peer_1');
  assert.equal(await addSource('Peer-2',two.root,options),'peer-2');
  const sources=await decisionSources(options);
  assert.deepEqual(sources.map(s=>s.name),['here','peer_1','peer-2']);
  for(const [i,peer] of [[1,one],[2,two]]) {
    assert.deepEqual(await verifySource(sources[i],options.env),{directory:peer.directory,env:{}});
    assert.deepEqual((await readdir(peer.directory)).sort(),['config.json','mailbox-worker.json']);
  }
  const data=await readFile(file,'utf8');
  assert.doesNotMatch(data,/example\/|canary\/|GH_TOKEN|mailbox-worker/);
  if(process.platform!=='win32')assert.equal((await stat(file)).mode & 0o077,0);
  assert.equal(await removeSource('PEER_1',options),'peer_1');
  assert.deepEqual(await decisionSources(options),[sources[0],sources[2]]);
  await failed(removeSource('peer_1',options),/label/);
});

test('aliases, checkout paths and worker bindings must be unique, including home',async t=>{
  const {home,one,two,options,file}=await setup(t);
  for(const name of ['here','HERE','',' peer','_peer','-peer','p/eer','é','a'.repeat(33),'peer\n','p\u202eeer'])
    await failed(addSource(name,one.root,options),/label/);
  await failed(removeSource('Here',options),/label/);
  await failed(addSource('duplicate',home.root,options),/checkout/);
  const name='x'.repeat(32);
  await addSource(name,one.root,options);
  const before=await readFile(file);
  await failed(addSource(name.toUpperCase(),two.root,options),/label/);
  await failed(addSource('other',one.root,options),/checkout/);
  for(const peer of [home,one]) {
    await copyFile(peer.config,two.config);
    await copyFile(peer.identity,two.identity);
    await failed(addSource('other',two.root,options),/worker/);
  }
  assert.deepEqual(await readFile(file),before);
});

test('a linked worker that moves, changes accounts, or loses its config cannot be silently replaced',async t=>{
  const {one,two,options}=await setup(t);
  await addSource('first',one.root,options);
  await addSource('second',two.root,options);
  const sources=await decisionSources(options);
  const checkPeer=()=>verifySource(sources[1],options.env);
  await unlink(one.config);
  await failed(checkPeer());
  await failed(addSource('new',one.root,options));
  await save(one.config,{repo:one.worker.repo});
  await save(one.identity,{...one.worker,agentId:one.worker.login+'/'+randomUUID()});
  await failed(checkPeer());
  await copyFile(two.config,one.config);
  await copyFile(two.identity,one.identity);
  await failed(checkPeer());
  await rename(one.root,one.root+'-offline');
  await failed(checkPeer());
  assert.deepEqual(await decisionSources(options),sources);
  assert.equal((await verifySource(sources[2],options.env)).directory,two.directory);
  assert.equal(await removeSource('first',options),'first');
});

test('a registry is bound to the exact home worker and checkout, including copies',async t=>{
  const {home,one,two,options,file}=await setup(t);
  await addSource('first',one.root,options);
  await copyFile(home.config,two.config);
  await copyFile(home.identity,two.identity);
  await copyFile(file,join(two.directory,'decision-sources.json'));
  await failed(decisionSources({...options,directory:two.directory}),/original checkout/);
  await failed(decisionSources({...options,env:{AGENT_MAILBOX_REPO:'example/private-other'}}),/configured local/);
  await copyFile(one.identity,home.identity);
  await failed(decisionSources(options),/original checkout/);
  await failed(removeSource('first',options),/original checkout/);
});

test('restricted tools cannot inspect or edit decision sources, even across mailbox overrides',async t=>{
  const {two,options}=await setup(t);
  await addSource('test',two.root,options);
  const [source,linked]=await decisionSources(options);
  const environments=[{DEAD_DROP_TOOLS:''},{DEAD_DROP_TOOLS:'check_inbox'}];
  if(process.platform==='win32')environments.push({Dead_Drop_Tools:'check_inbox'});
  for(const env of environments) {
    await failed(decisionSources({...options,env}),/restricted/);
    await failed(verifySource(source,env),/restricted/);
    await failed(verifySource(linked,env),/restricted/);
    await failed(addSource('test',two.root,{...options,env}),/restricted/);
    await failed(removeSource('test',{...options,env}),/restricted/);
  }
  await failed(verifySource(source,{AGENT_MAILBOX_REPO:two.worker.repo}),/configured local/);
  assert.deepEqual(await verifySource(linked,{AGENT_MAILBOX_REPO:'example/private-otherbox'}),{directory:two.directory,env:{}});
});

test('the setup lock blocks edits and a corrupt registry is never replaced',async t=>{
  const {one,two,options,file}=await setup(t);
  await addSource('one',one.root,options);
  const lock=join(options.directory,'worker-setup.lock');
  await writeFile(lock,'canary');
  await failed(addSource('two',two.root,options),/lock/);
  await failed(removeSource('one',options),/lock/);
  assert.equal(await readFile(lock,'utf8'),'canary');
  await unlink(lock);
  const saved=JSON.parse(await readFile(file,'utf8'));
  const [link]=saved.links;
  for(const bad of [{...saved,version:2},{...saved,extra:true},{...saved,links:[link,link]},
    ...[{name:'here'},{name:'ONE'},{name:'one\u2028'},{name:'one\u2029'},{directory:'../runtime'},
      {directory:'//private-server/test/runtime'},{directory:'\\\\?\\UNC\\canary\\runtime'},
      ...['\u2028','\u2029','\u202e','\ud800','\0'].map(c=>({directory:join(one.root+c,'runtime')})),
      {directory:two.root},{binding:'canary'},{extra:true}].map(change=>({...saved,links:[{...link,...change}]}))]) {
    await save(file,bad);
    await failed(decisionSources(options),/decision-sources/);
    await failed(addSource('two',two.root,options),/decision-sources/);
    assert.deepEqual(JSON.parse(await readFile(file,'utf8')),bad);
  }
});

test('ambiguous paths, network roots, device paths and redirected ancestors are rejected',async t=>{
  const {folder,one,options,create}=await setup(t);
  for(const path of ['',null,'//private-server/share','\\\\private-server\\share','\\\\?\\C:\\private-share',
    '\\\\.\\pipe\\canary','\\rooted','C:relative','C:','test\u0000x','test\n'])
    await failed(addSource('test',path,options));
  for(const c of ['\u2028','\u2029']) {
    const malformed=await create('private'+c+'checkout');
    await failed(addSource('test',malformed.root,options));
  }
  await create(join('container','child'));
  const redirect=join(folder,'redirect');
  await symlink(join(folder,'container'),redirect,process.platform==='win32'?'junction':'dir');
  await failed(addSource('test',join(redirect,'child'),options));
  await addSource('one',one.root,options);
  const [,source]=await decisionSources(options);
  await rename(one.directory,one.directory+'-original');
  await symlink(one.directory+'-original',one.directory,process.platform==='win32'?'junction':'dir');
  await failed(verifySource(source,options.env));
  assert.equal(await removeSource('one',options),'one');
});

test('non-regular identity and registry files cannot redirect reads or writes',async t=>{
  const {options,one,two,file}=await setup(t);
  await addSource('one',one.root,options);
  const [,source]=await decisionSources(options);
  const kind=process.platform==='win32'?'junction':'file';
  const redirect=async path=>{
    await rename(path,path+'.old');
    await symlink(process.platform==='win32'?two.directory:path+'.old',path,kind);
  };
  await redirect(one.identity);
  await failed(verifySource(source,options.env));
  await redirect(file);
  await failed(decisionSources(options),/decision-sources/);
  await failed(removeSource('one',options),/decision-sources/);
  assert.deepEqual(JSON.parse(await readFile(file+'.old','utf8')).links,[source]);
});

test('up to 32 workers may be linked and a removed slot is reusable',async t=>{
  const {create,one,options}=await setup(t);
  for(let i=0;i<32;i++)await addSource('peer'+i,(await create('slot'+i)).root,options);
  await failed(addSource('extra',one.root,options),/32/);
  assert.equal((await decisionSources(options)).length,33);
  await removeSource('peer0',options);
  assert.equal(await addSource('new',one.root,options),'new');
});
