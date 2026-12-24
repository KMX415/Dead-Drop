import {execFile} from 'node:child_process';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {windowsLaunchOptions} from './windows-listener.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));

// A running instance occupies the task. Repetition checks process liveness
// only. No password, mailbox input or provider material in the task definition.
const script = String.raw`
$ErrorActionPreference='Stop'
$svc=New-Object -ComObject Schedule.Service
$svc.Connect()
$folder=$svc.GetFolder('\')
$id=$env:DD_LAUNCH_ID
$name='DeadDrop-Recover-'+$id
if ($env:DD_RECOVERY_OPERATION -eq 'remove') {
  try { $folder.DeleteTask($name,0) } catch {
    if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }
  }
  # Windows PowerShell may retain a failed COM call's exit code after catch.
  exit 0
}
$who=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$def=$svc.NewTask(0)
$def.RegistrationInfo.Description='Dead Drop listener recovery for the signed-in user, limited to the original authorization'
$def.Principal.UserId=$who
$def.Principal.LogonType=3
$def.Principal.RunLevel=0
$def.Settings.ExecutionTimeLimit='PT0S'
$def.Settings.MultipleInstances=2
$def.Settings.DisallowStartIfOnBatteries=$false
$def.Settings.StopIfGoingOnBatteries=$false
$def.Settings.DeleteExpiredTaskAfter='PT1M'
$trigger=$def.Triggers.Create(1)
$trigger.StartBoundary=[DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
$trigger.EndBoundary=$env:DD_RECOVERY_END
$trigger.Repetition.Interval='PT1M'
$action=$def.Actions.Create(0)
$action.Path=Join-Path $PSHOME 'powershell.exe'
$action.WorkingDirectory=$env:DD_LAUNCH_DIR
$command=@'
-NoProfile -NonInteractive -WindowStyle Hidden -Command & '{0}' '.\listener-recovery.mjs' '{1}'
'@
$action.Arguments=$command -f $env:DD_LAUNCH_NODE,$id
$task=$folder.RegisterTaskDefinition($name,$def,2,$who,$null,3)
try { $null=$task.Run($null) } catch { $folder.DeleteTask($name,0); throw }
`;

export async function recoveryTask(operation,id,until) {
  if (process.platform!=='win32' || !['create','remove'].includes(operation)) throw new Error('Windows task unavailable');
  const options=windowsLaunchOptions(id,process.execPath,root,process.env);
  options.env.DD_RECOVERY_OPERATION=operation;
  if (operation==='create') options.env.DD_RECOVERY_END=new Date(until).toISOString().replace(/\.\d{3}Z$/,'Z');
  const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  try {
    await promisify(execFile)(ps,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',script],options);
  } catch {
    throw new Error('Cannot '+operation+' DeadDrop-Recover-'+id+'. Check Windows Task Scheduler.');
  }
}
