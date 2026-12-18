import test from 'node:test';
import assert from 'node:assert/strict';
import {sendDesktopAlert} from '../desktop-alert.mjs';

const privateText='private-worker-example';
const env={
  SystemRoot:'D:\\Windows',DISPLAY:':1',DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/session-bus',
  PATH:privateText,LD_PRELOAD:privateText,GH_TOKEN:privateText,DEAD_DROP_HERMES_KEY:privateText,
  AGENT_MAILBOX_REPO:privateText,PSModulePath:privateText,
};

// The real utilities must never run during tests.
for(const [platform,executable] of Object.entries({
  win32:'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  darwin:'/usr/bin/osascript',
  linux:'/usr/bin/notify-send',
})) {
  test(platform+' sends only fixed text via a bounded direct command',async()=>{
    const calls=[];
    const run=async(...args)=>{calls.push(args);return {stdout:platform==='win32'?'shown\r\n':privateText};};
    for(const kind of ['clarification','receipt']) {
      const options={platform,run,env,answer:privateText,question:privateText,title:privateText};
      assert.equal(await sendDesktopAlert(kind,options),true);
    }
    assert.equal(calls.length,2);
    assert.ok(!JSON.stringify(calls).includes(privateText));
    for(const [index,[file,args,opts]] of calls.entries()) {
      assert.equal(file,executable);
      assert.equal(opts.shell,false);
      assert.equal(opts.windowsHide,true);
      assert.ok(opts.timeout>0 && opts.timeout<=10000);
      assert.equal(opts.killSignal,'SIGKILL');
      assert.ok(opts.maxBuffer>0 && opts.maxBuffer<=16384);
      assert.match(args.join(' '),index===0?/Dead Drop needs your answer/:/Dead Drop needs a receipt check/);
      assert.match(args.join(' '),/Run node execute\.mjs decision privately in the builder checkout\./);
      if(platform==='win32'){
        assert.equal(opts.env.SystemRoot,env.SystemRoot);
        assert.ok(args.includes('-NoProfile') && args.includes('-NonInteractive'));
        assert.equal(args[args.indexOf('-WindowStyle')+1],'Hidden');
        assert.match(args.at(-1),/add_BalloonTipShown[\s\S]*ShowBalloonTip\([\s\S]*::DoEvents\(\)[\s\S]*if \(\$script:shown\)/);
        assert.match(args.at(-1),/finally\s*\{\s*\$icon\.Dispose\(\)/);
      } else if(platform==='linux'){
        assert.equal(opts.env.DBUS_SESSION_BUS_ADDRESS,env.DBUS_SESSION_BUS_ADDRESS);
        assert.equal(opts.env.DISPLAY,env.DISPLAY);
      }
    }
  });
}

test('a successful PowerShell exit without the display callback is uncertain',async()=>{
  for(const stdout of ['', 'unshown', 'shown\nextra', 'SHOWN', undefined]){
    const run=async()=>({stdout});
    assert.equal(await sendDesktopAlert('clarification',{platform:'win32',env,run}),'uncertain');
  }
});

test('unknown kinds, unsupported platforms and unsafe Windows paths launch nothing',async()=>{
  let calls=0;
  const run=async()=>{calls++;};
  for(const kind of ['constructor','__proto__',privateText,undefined,null,['receipt'],{toString:()=> 'receipt'}])
    assert.equal(await sendDesktopAlert(kind,{platform:'linux',env,run}),false);
  assert.equal(await sendDesktopAlert('receipt',{platform:'unknown',env,run}),false);
  for(const SystemRoot of [undefined,'','.','D:relative','D:\\Windows\\..\\Temp','\\\\share\\Windows'])
    assert.equal(await sendDesktopAlert('receipt',{platform:'win32',env:{SystemRoot},run}),false);
  assert.equal(calls,0);
});

test('missing programs and nonzero exits report false without exposing raw errors',async()=>{
  for(const failure of [{code:'ENOENT'},{code:1}]){
    let attempts=0;
    const run=async()=>{attempts++;throw Object.assign(new Error(privateText),failure);};
    assert.equal(await sendDesktopAlert('clarification',{platform:'linux',env,run}),false);
    assert.equal(attempts,1);
  }
});

test('interrupted desktop requests may have reached the OS',async()=>{
  for(const failure of [{killed:true},{signal:'SIGKILL'},{code:'ETIMEDOUT'}]) {
    const run=async()=>{throw Object.assign(new Error(privateText),failure);};
    assert.equal(await sendDesktopAlert('receipt',{platform:'win32',env,run}),'uncertain');
  }
});
