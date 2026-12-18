import {execFile} from 'node:child_process';
import {posix,win32} from 'node:path';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const message='Run node execute.mjs decision privately in the builder checkout.';

// Build the two fixed commands here. No task text, paths or other caller
// input can become notification content or interpreter source.
function commands(title,panel=false) {
  const hint=panel?'Open Dead Drop on the Windows taskbar to continue.':message;
  const windows=String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$icon = New-Object System.Windows.Forms.NotifyIcon
try {
  $icon.Icon = [System.Drawing.SystemIcons]::Information
  $script:shown = $false
  $icon.add_BalloonTipShown({ $script:shown = $true })
  $icon.Visible = $true
  [System.Windows.Forms.Application]::DoEvents()
  $icon.ShowBalloonTip(4000, '${title}', '${hint}', [System.Windows.Forms.ToolTipIcon]::Info)
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 50
  } while ($timer.ElapsedMilliseconds -lt 4000)
  if ($script:shown) { Write-Output 'shown' }
} finally {
  $icon.Dispose()
}
`;
  return {
    win32:['-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',windows],
    darwin:['-e',`display notification "${message}" with title "${title}"`],
    linux:['--app-name=Dead Drop',title,message],
  };
}
const alerts={
  clarification:commands('Dead Drop needs your answer'),
  receipt:commands('Dead Drop needs a receipt check'),
};
const panelAlerts={
  clarification:commands('Dead Drop needs your answer',true),
  receipt:commands('Dead Drop needs a receipt check',true),
};

// Only pass the desktop session and OS paths the native notifier needs.
// In particular, the provider and mailbox credentials stay in this process.
function session(platform,env) {
  const keys=platform==='win32' ? ['SystemRoot','WINDIR','TEMP','TMP'] :
    ['DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR','DISPLAY','WAYLAND_DISPLAY','XAUTHORITY','TMPDIR','LANG'];
  return Object.fromEntries(keys.filter(key=>typeof env[key]==='string').map(key=>[key,env[key]]));
}

// Windows can report a display event. Other adapters only confirm handoff.
// Neither tells us that the operator read the notice.
export async function sendDesktopAlert(kind,{platform=process.platform,env=process.env,run=execute,panel=false}={}) {
  if(kind!=='clarification' && kind!=='receipt')return false;
  try {
    let file;
    if(platform==='win32') {
      const root=env.SystemRoot;
      if(typeof root!=='string' || !/^[a-z]:[\\/]/i.test(root) || /(^|[\\/])\.{1,2}([\\/]|$)/.test(root))return false;
      file=win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
    } else if(platform==='darwin')file='/usr/bin/osascript';
    else if(platform==='linux')file='/usr/bin/notify-send';
    else return false;

    const result=await run(file,[...(panel?panelAlerts:alerts)[kind][platform]],{
      cwd:(platform==='win32'?win32:posix).dirname(file),
      env:session(platform,env),windowsHide:true,shell:false,
      timeout:8000,killSignal:'SIGKILL',maxBuffer:8192,
    });
    if(platform==='win32' && result?.stdout?.trim()!=='shown')return 'uncertain';
    return true;
  } catch (error) {
    // A command killed after handing the notice to the OS can still have
    // displayed it. Never classify a timed-out request as a definite failure.
    return error?.killed || error?.signal || error?.code==='ETIMEDOUT' ? 'uncertain' : false;
  }
}
