import {execFile} from 'node:child_process';
import {win32} from 'node:path';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const request=String.raw`
$ErrorActionPreference = 'Stop'
$event = [Threading.EventWaitHandle]::OpenExisting(
  'Local\DeadDropBuilder-' + $env:DD_ALERT_KEY,
  [Security.AccessControl.EventWaitHandleRights]::Modify)
try {
  if ($event.Set()) { [Console]::Out.WriteLine('signalled') }
} finally {
  $event.Dispose()
}
`;

// Signal the current Windows session only. Never run another checkout's code
// or create a replacement panel. A successful Set does not prove visibility.
export async function focusDecision(id,{platform=process.platform,env=process.env,run=execute}={}) {
  if(platform!=='win32'||typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))return false;
  try {
    if(env.DEAD_DROP_TOOLS!==undefined)return false;
    const root=env.SystemRoot;
    if(typeof root!=='string'||!/^[a-z]:[\\/]/i.test(root)||
      /[<>:"|?*\x00-\x1f]|[. ](?:[\\/]|$)/.test(root.slice(2)))return false;
    const file=win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const result=await run(file,['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',request],{
      cwd:win32.dirname(file),env:{SystemRoot:root,WINDIR:root,DD_ALERT_KEY:id},
      windowsHide:true,shell:false,timeout:8000,killSignal:'SIGKILL',maxBuffer:8192,
    });
    return result?.stdout?.trim()==='signalled';
  } catch { return false; }
}
