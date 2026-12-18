import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {win32} from 'node:path';
import {focusDecision} from '../focus-decision.mjs';

const id='abc01234'.repeat(8);
const root='D:\\Windows';
const options={platform:'win32',env:{SystemRoot:root}};

test('focus only signals a named event by fixed, bounded PowerShell command',async()=>{
  const calls=[];
  const run=async(...args)=>{calls.push(args);return {stdout:'signalled\r\n'};};
  const secret='private-model-or-host-data';
  const env={SystemRoot:root,WINDIR:secret,PATH:secret,PSModulePath:secret,DD_ALERT_KEY:secret,
    GH_TOKEN:secret,AGENT_MAILBOX_REPO:secret,NODE_OPTIONS:secret};
  for(const key of [id,'0'.repeat(64)]){
    assert.equal(await focusDecision(key,{...options,env,run,cwd:secret,question:secret}),true);
    const [file,args,opts]=calls.at(-1);
    assert.equal(file,'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.equal(opts.cwd,win32.dirname(file));
    assert.equal(opts.shell,false);
    assert.equal(opts.windowsHide,true);
    assert.ok(opts.timeout>0&&opts.timeout<=10000);
    assert.equal(opts.killSignal,'SIGKILL');
    assert.ok(opts.maxBuffer>0&&opts.maxBuffer<=16384);
    assert.deepEqual(opts.env,{SystemRoot:root,WINDIR:root,DD_ALERT_KEY:key});
    assert.deepEqual(args.slice(0,-1),['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command']);
    assert.match(args.at(-1),/::OpenExisting\([\s\S]*'Local\\DeadDropBuilder-' \+ \$env:DD_ALERT_KEY/);
    assert.match(args.at(-1),/if \(\$event\.Set\(\)\)[\s\S]*finally\s*\{\s*\$event\.Dispose\(\)/);
    assert.doesNotMatch(args.at(-1),/::new|New-Object|Windows\.Forms|Start-Process/i);
    assert.ok(!args.join(' ').includes(key));
  }
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0][1],calls[1][1]);
  assert.ok(!JSON.stringify(calls).includes(secret));
});

test('focus rejects invalid keys, unsupported or restricted hosts and unsafe paths before launching',async()=>{
  let calls=0;
  const opts={...options,run:async()=>{calls++;}};
  for(const key of [undefined,null,0,[id],{toString:()=>id},id.slice(1),id+'a',id+'\n',
    id.toUpperCase(),'g'.repeat(64),'a'.repeat(60)+';pwd'])
    assert.equal(await focusDecision(key,opts),false);
  for(const platform of ['linux','darwin','win64'])
    assert.equal(await focusDecision(id,{...opts,platform}),false);
  for(const DEAD_DROP_TOOLS of ['','check_inbox'])
    assert.equal(await focusDecision(id,{...opts,env:{SystemRoot:root,DEAD_DROP_TOOLS}}),false);
  for(const SystemRoot of [undefined,'','.',[root],'X:relative','\\\\host\\Windows','C:/a/../x',
    'C:\\a\\.\\x','C:\\a\\.. \\x','C:\\a:stream','C:\\a\nb'])
    assert.equal(await focusDecision(id,{...opts,env:{SystemRoot}}),false);
  assert.equal(calls,0);
});

test('focus needs an explicit success and makes no automatic retry on error or timeout',async()=>{
  for(const stdout of [undefined,'','success','unsignalled','signalled\nextra'])
    assert.equal(await focusDecision(id,{...options,run:async()=>({stdout})}),false);
  for(const code of [1,'ENOENT','ETIMEDOUT']){
    let calls=0;
    const run=async()=>{calls++;throw Object.assign(new Error('private'),{code,stdout:'signalled'});};
    assert.equal(await focusDecision(id,{...options,run}),false);
    assert.equal(calls,1);
  }
});

// This receiver owns only a random synthetic event. No form or listener starts.
test('Windows focus reaches only the matching existing event',{skip:process.platform!=='win32'},async()=>{
  const key=randomBytes(32).toString('hex');
  const SystemRoot=process.env.SystemRoot;
  const file=win32.join(SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const receiver=String.raw`
$ErrorActionPreference = 'Stop'
$created = $false
$signal = [Threading.EventWaitHandle]::new($false,'AutoReset','Local\DeadDropBuilder-'+$env:DD_ALERT_KEY,[ref]$created)
try {
  if (!$created) { exit 1 }
  [Console]::Out.WriteLine('ready')
  [Console]::Out.Flush()
  if ($signal.WaitOne(20000)) { [Console]::Out.WriteLine('received') }
} finally {
  $signal.Dispose()
}
`;
  const waiting=promisify(execFile)(file,
    ['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',receiver],{
      cwd:win32.dirname(file),env:{SystemRoot,WINDIR:SystemRoot,DD_ALERT_KEY:key},
      windowsHide:true,shell:false,timeout:25000,maxBuffer:8192,
    });
  try {
    await Promise.race([new Promise(resolve=>waiting.child.stdout.once('data',resolve)),waiting]);
    const env={SystemRoot};
    assert.equal(await focusDecision(randomBytes(32).toString('hex'),{env}),false);
    assert.equal(await focusDecision(key,{env}),true);
    assert.deepEqual((await waiting).stdout.trim().split(/\r?\n/),['ready','received']);
    assert.equal(await focusDecision(key,{env}),false);
  } finally {
    if(waiting.child.exitCode===null)waiting.child.kill();
    await waiting.catch(()=>{});
  }
});
