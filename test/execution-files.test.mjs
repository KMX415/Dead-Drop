import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,rm,realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readSource,validateCandidate,assertChecks,assertContent,safePath } from '../execution-files.mjs';

test('pinned source reads commit content without editing checkout and rejects unsafe inputs',async()=>{
 const project=await realpath(await mkdtemp(join(tmpdir(),'dd-source-')));
 const git=(...args)=>execFileSync('git',['-c',`safe.directory=${project}`,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:project,encoding:'utf8'}).trim();
 try {
  git('init');await writeFile(join(project,'sample.js'),'export const value = 1;\n');await writeFile(join(project,'large.txt'),'x'.repeat(6001));await writeFile(join(project,'binary.txt'),Buffer.from([0xff,0xfe]));
  git('add','.');git('commit','-m','fixture');const base=git('rev-parse','HEAD');
  await writeFile(join(project,'sample.js'),'uncommitted change');
  assert.equal(await readSource({project,base,path:'sample.js'}),'export const value = 1;\n');
  for(const path of ['../sample.js','.env','keys.pem','missing.txt','large.txt','binary.txt','sample.js/child','sample.js:other'])await assert.rejects(readSource({project,base,path}));
  for(const bad of ['HEAD',base.toUpperCase(),base.slice(0,12)])await assert.rejects(readSource({project,base:bad,path:'sample.js'}));
  const blob=git('rev-parse',`${base}:sample.js`);await assert.rejects(readSource({project,base:blob,path:'sample.js'}));
  git('update-index','--add','--cacheinfo',`120000,${blob},link`);git('commit','-m','link');await assert.rejects(readSource({project,base:git('rev-parse','HEAD'),path:'sample.js'}),/Symlinks/);
 }finally{await rm(project,{recursive:true,force:true});}
});
test('deterministic syntax and assertions never execute candidate code',async()=>{
 const checks={syntax:'javascript',contains:['throw'],excludes:['forbidden']};
 assert.deepEqual(await validateCandidate({path:'a.js',checks},'throw new Error("must never run");'),{passed:true,failures:[]});
 assert.equal((await validateCandidate({path:'a.js',checks},'throw (')).passed,false);
 assert.equal((await validateCandidate({path:'a.json',checks:{syntax:'json',contains:[],excludes:[]}},'{"ok":true}')).passed,true);
 assert.equal((await validateCandidate({path:'a.json',checks:{syntax:'json',contains:[],excludes:[]}},'{bad}')).passed,false);
 assert.equal((await validateCandidate({path:'a.txt',checks:{syntax:'text',contains:['yes'],excludes:['no']}},'no')).failures.length,2);
 for(const checks of [{syntax:'shell',contains:[],excludes:[]},{syntax:'text',contains:[],excludes:[]},{syntax:'json',contains:[''],excludes:[]},{syntax:'json',contains:[],excludes:[],command:'echo'}])assert.throws(()=>assertChecks(checks));
});
test('content boundaries reject binary, malformed Unicode, oversized text and recognizable secrets',()=>{
 const keyHeader=['-----BEGIN','PRIVATE','KEY-----'].join(' ');
 for(const value of ['x'.repeat(6001),'\0','\ud800',keyHeader,'api_key = "abcdefghijk"','https://user:password@example.com','ghp_'+'a'.repeat(30)])assert.throws(()=>assertContent(value));
 assert.equal(assertContent('ordinary UTF-8 café\n'),'ordinary UTF-8 café\n');
});

test('JSON assertions compare own exact top-level scalar values rather than matching cosmetic text',async()=>{
 const checks={syntax:'json',contains:[],excludes:[],jsonEquals:[{key:'count',value:2},{key:'enabled',value:true},{key:'label',value:'ready'},{key:'empty',value:null}]};
 assert.equal((await validateCandidate({path:'result.json',checks},'{"count":2,"enabled":true,"label":"ready","empty":null}')).passed,true);
 for(const content of ['{"count":"2","enabled":true,"label":"ready","empty":null}','{"nested":{"count":2},"enabled":true,"label":"ready","empty":null}','null','[]'])assert.equal((await validateCandidate({path:'result.json',checks},content)).passed,false);
 assert.equal((await validateCandidate({path:'result.json',checks:{...checks,jsonEquals:[{key:'toString',value:null}]}},'{}')).passed,false);
 assert.equal((await validateCandidate({path:'result.json',checks:{...checks,jsonEquals:[{key:'__proto__',value:3}]}},'{"__proto__":3}')).passed,true);
 for(const extra of [{syntax:'text'},{jsonEquals:[{key:'x',value:{}}]},{jsonEquals:[{key:'x',value:NaN}]},{jsonEquals:[{key:'x'}]},{jsonEquals:Array(21).fill({key:'x',value:1})}])assert.throws(()=>assertChecks({...checks,...extra}));
 assert.equal(safePath('src/result.json'),'src/result.json');assert.throws(()=>safePath('../result.json'));
});
