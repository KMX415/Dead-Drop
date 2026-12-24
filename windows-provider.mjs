import {execFile} from 'node:child_process';
import {dirname,join} from 'node:path';
import {gatewayFingerprint} from './hermes-gateway.mjs';
import {cliPaths} from './native-provider.mjs';

// The scheduler constructs its own environment. Transfer only this provider's
// executable location or approved local gateway key, never an entire shell
// environment. DPAPI binds the envelope to this Windows user and launch.
const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$inputBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$entropy = [Text.Encoding]::ASCII.GetBytes($env:DD_LAUNCH_ID)
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if ($env:DD_LAUNCH_MODE -eq 'seal') {
  $outputBytes = [Security.Cryptography.ProtectedData]::Protect($inputBytes,$entropy,$scope)
} else {
  $outputBytes = [Security.Cryptography.ProtectedData]::Unprotect($inputBytes,$entropy,$scope)
}
[Console]::Out.Write([Convert]::ToBase64String($outputBytes))
`;

function transform(id,mode,input,timeout=10000) {
  const failure = new Error('Cannot protect or restore the Windows listener launch. Check the signed-in user and PowerShell.');
  if (process.platform !== 'win32' || typeof input !== 'string' || input.length > 16384 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(input)) throw failure;
  return new Promise((resolve,reject)=>{
    const ps = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const child = execFile(ps,['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',script],{
      windowsHide:true,timeout,maxBuffer:32768,
      env:{...process.env,DD_LAUNCH_ID:id,DD_LAUNCH_MODE:mode},
    },(err,out)=>err || !/^[A-Za-z0-9+/]+={0,2}$/.test(out) ? reject(failure) : resolve(out));
    child.stdin.on('error',()=>reject(failure));
    child.stdin.end(input);
  });
}

export async function sealProvider(config,env,id,binding) {
  const {provider} = config;
  const payload = {provider,binding};
  if (provider === 'hermes') {
    if (!config.hermesKeyHash || gatewayFingerprint(env)!==config.hermesKeyHash) {
      throw new Error('Check DEAD_DROP_HERMES_KEY against the approved local gateway before starting.');
    }
    payload.key = env.DEAD_DROP_HERMES_KEY;
  } else {
    const {command,script} = await cliPaths(provider,env);
    payload.path = script ?? command;
  }
  return transform(id,'seal',Buffer.from(JSON.stringify(payload)).toString('base64'));
}

export async function restoreProvider(sealed,env,id,binding,{recovery=false}={}) {
  // During sign-in or CPU contention a cold PowerShell can take longer
  // than the one-use launch handshake. Only extend local DPAPI startup.
  const raw = await transform(id,'open',sealed,recovery?45000:10000);
  const payload = JSON.parse(Buffer.from(raw,'base64').toString('utf8'));
  if (payload.binding !== binding) throw new Error('Unexpected Windows provider binding.');
  const {provider,key,path} = payload;
  if (provider === 'hermes') {
    if (env.DEAD_DROP_HERMES_KEY && env.DEAD_DROP_HERMES_KEY!==key) throw new Error('Different gateway key.');
    // Inherit process.env's case-insensitive Windows lookups. Keep the key
    // out of the process environment and out of unrelated child programs.
    return {provider,env:Object.create(env,{DEAD_DROP_HERMES_KEY:{value:key}})};
  }
  // Only provider lookup sees this directory. GitHub, PowerShell and the
  // model process keep their normal paths. Never substitute another CLI.
  const cliDirectory = dirname(path);
  const resolved = await cliPaths(provider,env,cliDirectory);
  if ((resolved.script ?? resolved.command)!==path) throw new Error('Provider path changed.');
  return {provider,env,cliDirectory};
}
