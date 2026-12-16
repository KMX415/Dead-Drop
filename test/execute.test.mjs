import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {manageExecution} from '../execute.mjs';
async function fixture(t) {
 const directory=await mkdtemp(join(tmpdir(),'dd-execute-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 await writeFile(join(directory,'config.json'),JSON.stringify({repo:'owner/box'}));
 await writeFile(join(directory,'mailbox-worker.json'),JSON.stringify({repo:'owner/box',login:'owner',agentId:'owner/11111111-1111-4111-8111-111111111111'}));
 return {directory,env:{},runner:{},store:{repo:'owner/box',verify:()=>assert.fail('No live access')}};
}
test('execution rejects ambiguous args and restricted sessions before any runner action',async t=>{
 const options=await fixture(t);
 for(const args of [[],['shell'],['plan'],['once','--input','file'],['authorize','--input','file','--confirm','bad'],['plan','--input','a','--input','b']])await assert.rejects(manageExecution(args,options));
 await assert.rejects(manageExecution(['status'],{...options,env:{DEAD_DROP_TOOLS:''}}),/restricted/);
 await assert.rejects(manageExecution(['stop'],{...options,env:{AGENT_MAILBOX_REPO:'other/box'}}));
});
test('status and stop remain offline and expose only sanitized summaries',async t=>{
 const options=await fixture(t);options.runner={executionStatus:async()=>({status:'held',turns:2,source:'private',error:'SECRET',agentId:'private'}),stopExecution:async()=>({status:'stopped',stopped:true})};
 assert.deepEqual(await manageExecution(['status'],options),{status:'held',turns:2});
 assert.deepEqual(await manageExecution(['stop'],options),{status:'stopped',stopped:true});
});
test('authorize re-inspects exact digest and plan is the only unfiltered display',async t=>{
 const options=await fixture(t),input=join(options.directory,'input.json'),confirm='a'.repeat(64);await writeFile(input,'{"role":"builder"}');
 let starts=0;options.inspect=async()=>({confirm,notice:'review this proposal'});options.runner.startExecution=async(config,digest)=>{starts++;assert.equal(digest,confirm);return {status:'authorized',source:'private'};};
 assert.equal((await manageExecution(['plan','--input',input],options)).notice,'review this proposal');
 await assert.rejects(manageExecution(['authorize','--input',input,'--confirm','b'.repeat(64)],options),/Plan changed/);assert.equal(starts,0);
 assert.deepEqual(await manageExecution(['authorize','--input',input,'--confirm',confirm],options),{status:'authorized'});assert.equal(starts,1);
});
test('watch waits fifteen seconds between work and exits on hold or error without retry',async t=>{
 const options=await fixture(t),waits=[];let calls=0;options.sleep=async ms=>waits.push(ms);options.runner.executionStep=async()=>({status:['waiting','progress','held'][calls++]});
 assert.deepEqual(await manageExecution(['watch'],options),{status:'held'});assert.deepEqual(waits,[15000,15000]);
 options.runner.executionStep=async()=>{throw new Error('interrupted');};await assert.rejects(manageExecution(['watch'],options),/interrupted/);assert.equal(waits.length,2);
});
